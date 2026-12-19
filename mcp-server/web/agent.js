// AI-агент для веб-интерфейса: диалог с LLM + вызов инструментов
// (list_scenarios, run_scenario, query_database). Поддерживает нативный
// OpenAI-совместимый tool calling и fallback через JSON-протокол для
// эндпоинтов/моделей без поддержки tools.

import { readFileSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { listScenarios, runScenario } from '../src/scenarios.js';
import { normalizeReadOnly } from '../src/guard.js';
import { createGuardedPool, tablesForScopes, describeScopes } from './data-access.js';
import { ALL_PERMISSION_KEYS, ALL_DATA_SCOPE_KEYS } from './access-control.js';

const TOOL_PERMISSION_REQUIREMENTS = {
  list_scenarios: 'tools.list_scenarios',
  run_scenario: 'tools.run_scenario',
  query_database: 'tools.query_database',
};

function resolveAccess(access) {
  const permissionList = access?.permissions ? [...access.permissions] : ALL_PERMISSION_KEYS;
  const scopeList = access?.dataScopes ? [...access.dataScopes] : ALL_DATA_SCOPE_KEYS;
  const permissions = new Set(permissionList);
  const dataScopes = new Set(scopeList);
  return {
    permissions,
    dataScopes,
    allowedTables: tablesForScopes([...dataScopes]),
  };
}

function dataAccessNote(dataScopes) {
  const labels = describeScopes([...dataScopes]);
  if (!labels.length) {
    return '\n\n## ОГРАНИЧЕНИЯ ДОСТУПА К ДАННЫМ\n' +
      'Пользователю не назначены области доступа к данным, поэтому запросы к таблицам запрещены. ' +
      'Сообщи пользователю, что нужна роль доступа к данным от администратора.';
  }
  return '\n\n## ОГРАНИЧЕНИЯ ДОСТУПА К ДАННЫМ\n' +
    `Пользователю разрешены только следующие области данных: ${labels.join('; ')}. ` +
    'Не используй меры, измерения и таблицы из других моделей — запрос к ним будет отклонён проверкой доступа.';
}

const here = dirname(fileURLToPath(import.meta.url));
const PROMPT_FILE = join(here, '..', 'prompts', 'agent-system-prompt.md');

const FALLBACK_PROMPT = `Ты — AI-ассистент руководителя компании-застройщика.
Отвечай по-русски кратко и по делу. Не выдумывай цифры — используй только результаты инструментов.
Сегодняшняя дата: {{today}}.`;

let promptCache = { mtime: 0, text: '' };

function loadSystemPromptTemplate() {
  try {
    const mtime = statSync(PROMPT_FILE).mtimeMs;
    if (!promptCache.text || mtime !== promptCache.mtime) {
      promptCache = { mtime, text: readFileSync(PROMPT_FILE, 'utf8').trim() };
    }
    return promptCache.text;
  } catch {
    return FALLBACK_PROMPT;
  }
}

function buildSystemPrompt() {
  const today = new Date().toISOString().slice(0, 10);
  return loadSystemPromptTemplate().replace(/\{\{\s*today\s*\}\}/g, today);
}

function buildSemanticPromptSection(semanticBlock) {
  const text = typeof semanticBlock === 'string' ? semanticBlock.trim() : '';
  if (!text) return '';
  return '\n\n## СЕМАНТИЧЕСКОЕ ЯДРО (загружено один раз при создании сессии)\n' +
    `${text}\n\n` +
    'Используй это описание моделей данных, измерений, мер, синонимов и связей, чтобы понимать сущности, термины и связи между таблицами. ' +
    'Конкретные цифры, факты и результаты по-прежнему бери только из результатов инструментов — не выдумывай значения.';
}

const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'list_scenarios',
      description:
        'Возвращает доступные YAML-сценарии отчётов: id, название, описание, параметры ' +
        'и lockedParams — для каких параметров есть утверждённые планы (выполняются без LLM).',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'run_scenario',
      description:
        'Выполняет готовый сценарий отчёта: считает KPI, графики, таблицы и рекомендации, ' +
        'сохраняет HTML-отчёт. Используй для обзорных запросов, план/факт и рекомендаций. ' +
        'Для sales-review с year=2026 используется утверждённый план (быстро, без LLM).',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'id сценария, например "sales-review"' },
          params: {
            type: 'object',
            description: 'Параметры сценария, например {"year": 2026}',
            properties: {
              year: { type: 'integer', description: 'Год отчёта' },
            },
          },
        },
        required: ['id'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'query_database',
      description:
        'Отвечает на произвольный аналитический вопрос по базе: переводит вопрос на русском ' +
        'в SQL через семантическое ядро, выполняет read-only и возвращает таблицу. ' +
        'Используй для точечных вопросов о метриках, срезах, периодах и топ-N.',
      parameters: {
        type: 'object',
        properties: {
          question: {
            type: 'string',
            description:
              'Самодостаточный вопрос на русском: период, разрез, метрики, сортировка, единицы измерения',
          },
        },
        required: ['question'],
      },
    },
  },
];

class LlmHttpError extends Error {
  constructor(message, status, body = '') {
    super(message);
    this.name = 'LlmHttpError';
    this.status = status;
    this.body = body;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function combineSignals(...signals) {
  const list = signals.filter(Boolean);
  if (!list.length) return undefined;
  if (list.length === 1) return list[0];
  if (typeof AbortSignal.any === 'function') return AbortSignal.any(list);
  return list[0];
}

async function chatCompletion({ config, messages, tools, toolChoice, signal, timeoutMs }) {
  const runAttempt = async (temperature) => {
    const body = {
      model: config.model,
      temperature,
      seed: config.seed ?? 42,
      messages,
    };
    if (tools?.length) {
      body.tools = tools;
      if (toolChoice) body.tool_choice = toolChoice;
    }
    const res = await fetch(`${config.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.apiKey}`,
      },
      body: JSON.stringify(body),
      signal: combineSignals(signal, AbortSignal.timeout(timeoutMs)),
    });
    const text = await res.text();
    if (!res.ok) {
      if (res.status === 400 && /temperature/i.test(text) && temperature !== 1) {
        return runAttempt(1);
      }
      throw new LlmHttpError(
        `LLM API вернул ${res.status}: ${text.slice(0, 500)}`,
        res.status,
        text,
      );
    }
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      throw new LlmHttpError(`LLM API вернул не-JSON ответ: ${text.slice(0, 200)}`, res.status, text);
    }
    const message = data.choices?.[0]?.message;
    if (!message) {
      throw new LlmHttpError('LLM API вернул пустой ответ', res.status, text);
    }
    return message;
  };

  const startTemperature = config.temperature ?? 0;
  let lastError;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await runAttempt(startTemperature);
    } catch (e) {
      if (e.name === 'AbortError' || e.name === 'TimeoutError') throw e;
      if (e instanceof LlmHttpError && e.status && e.status < 500) throw e;
      lastError = e;
      if (attempt === 0) await sleep(800);
    }
  }
  throw lastError;
}

function toolsUnsupported(e) {
  if (!(e instanceof LlmHttpError)) return false;
  if (![400, 404, 422, 500].includes(e.status)) return false;
  return /tool|function|unsupported|not support|unknown|invalid/i.test(e.body || e.message);
}

function parseArgs(raw) {
  if (raw === undefined || raw === null || raw === '') return {};
  if (typeof raw === 'object') return raw;
  try {
    const parsed = JSON.parse(String(raw));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (e) {
    throw new Error(`Некорректные аргументы инструмента: ${e.message}`);
  }
}

function compactScenarioResult(result, reportUrl) {
  const results = {};
  for (const [key, value] of Object.entries(result.results ?? {})) {
    results[key] = {
      columns: value.columns,
      rowCount: value.rows?.length ?? 0,
      rows: (value.rows ?? []).slice(0, 15),
    };
  }
  return {
    scenario: result.scenario,
    params: result.params,
    generatedAt: result.generatedAt,
    kpis: result.kpis,
    recommendations: result.recommendations,
    reportUrl,
    results,
    queriesCount: Object.keys(result.queries ?? {}).length,
  };
}

function createToolExecutor({ runtime, pool, scenariosDir, reportsDir, registerExport }) {
  return async function executeTool(name, args, access) {
    const effectiveAccess = access || resolveAccess();
    if (name === 'list_scenarios') {
      const scenarios = listScenarios(scenariosDir);
      return { ui: { scenarios }, llm: { scenarios } };
    }

    if (name === 'run_scenario') {
      const id = typeof args?.id === 'string' ? args.id.trim() : '';
      if (!id) throw new Error('Не указан id сценария');
      const params = args?.params && typeof args.params === 'object' && !Array.isArray(args.params)
        ? args.params
        : undefined;
      const result = await runScenario({
        scenariosDir,
        reportsDir,
        id,
        params,
        pool: createGuardedPool(pool, effectiveAccess.allowedTables),
        resolveQuestion: runtime.ask,
        getSemantic: runtime.getSemantic,
      });
      const reportUrl = `/reports/${encodeURIComponent(basename(result.filePath))}`;
      const queries = {};
      for (const [key, q] of Object.entries(result.queries ?? {})) {
        queries[key] = {
          question: q.question,
          sql: q.sql,
          explanation: q.explanation,
          source: q.source,
          approvedAt: q.approvedAt,
          fromCache: q.fromCache,
          seconds: q.seconds,
          rowCount: q.rowCount,
        };
      }
      const resultsForUi = {};
      for (const [key, value] of Object.entries(result.results ?? {})) {
        const exportId = typeof registerExport === 'function'
          ? registerExport({
              columns: value.columns,
              rows: value.rows,
              sheetName: key,
              filename: `${result.scenario.id}-${key}`,
            })
          : null;
        resultsForUi[key] = {
          columns: value.columns,
          rows: value.rows,
          exportId,
        };
      }
      const ui = {
        scenario: result.scenario,
        params: result.params,
        generatedAt: result.generatedAt,
        kpis: result.kpis,
        recommendations: result.recommendations,
        results: resultsForUi,
        queries,
        reportUrl,
        htmlBytes: result.htmlBytes,
      };
      return { ui, llm: compactScenarioResult(result, reportUrl) };
    }

    if (name === 'query_database') {
      const question = typeof args?.question === 'string' ? args.question.trim() : '';
      if (!question) throw new Error('Не указан вопрос к базе');
      const generated = await runtime.ask(question);
      const sql = normalizeReadOnly(generated.sql);
      const { rows, fields } = await createGuardedPool(pool, effectiveAccess.allowedTables).query(sql);
      const columns = fields.map((f) => f.name);
      const limit = Math.max(1, Math.min(Number(runtime.config.maxRows) || 1000, 500));
      const truncated = rows.length > limit;
      const visible = rows.slice(0, limit);
      const base = {
        question,
        sql,
        explanation: generated.explanation,
        fromCache: generated.fromCache === true,
        seconds: generated.seconds,
        columns,
        rowCount: rows.length,
        exportedRows: visible.length,
        truncated,
      };
      const exportId = typeof registerExport === 'function'
        ? registerExport({
            columns,
            rows: visible,
            sheetName: 'Результат',
            filename: 'query-result',
          })
        : null;
      return {
        ui: {
          ...base,
          rows: visible.slice(0, 200),
          shownRows: Math.min(visible.length, 200),
          exportId,
        },
        llm: { ...base, rows: visible.slice(0, 25) },
      };
    }

    throw new Error(`Неизвестный инструмент: ${name}`);
  };
}

function extractJsonObject(text) {
  const raw = String(text ?? '').trim();
  const attempts = [
    () => JSON.parse(raw),
    () => {
      const m = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
      return m ? JSON.parse(m[1].trim()) : null;
    },
    () => {
      const start = raw.indexOf('{');
      const end = raw.lastIndexOf('}');
      if (start === -1 || end <= start) return null;
      return JSON.parse(raw.slice(start, end + 1));
    },
  ];
  for (const fn of attempts) {
    try {
      const parsed = fn();
      if (parsed && typeof parsed === 'object') return parsed;
    } catch {
      // следующий способ
    }
  }
  return null;
}

function fallbackInstruction(allowScenario, permissions) {
  const lines = [
    '',
    'ВАЖНО: нативный вызов инструментов недоступен. Отвечай СТРОГО одним JSON-объектом без markdown-обёртки:',
    '- если нужно вызвать инструмент: {"tool": "имя_инструмента", "args": {...}}',
    '- если готов финальный ответ: {"answer": "текст ответа"}',
    '',
    'Доступные инструменты:',
  ];
  if (permissions.has('tools.list_scenarios')) {
    lines.push('- list_scenarios {} — список сценариев;');
  }
  if (allowScenario && permissions.has('tools.run_scenario')) {
    lines.push('- run_scenario {"id": "sales-review", "params": {"year": 2026}} — выполнить сценарий и получить KPI, рекомендации, отчёт;');
  }
  if (permissions.has('tools.query_database')) {
    lines.push('- query_database {"question": "..."} — задать произвольный аналитический вопрос к базе.');
  }
  if (lines[lines.length - 1] === 'Доступные инструменты:') {
    lines.push('- инструменты недоступны.');
  }
  return lines.join('\n');
}

const SCENARIO_DISABLED_NOTE = `

ВАЖНО: инструмент run_scenario в этом запросе НЕДОСТУПЕН, потому что пользователь не нажал кнопку сценария
и явно не просил запускать сценарий/отчёт/обзор. Не вызывай run_scenario и не предлагай его.
Ответь на вопрос пользователя через query_database или текстом.`;

// Сценарий разрешён только по явной просьбе пользователя (кнопка в UI передаёт allowScenario=true).
const SCENARIO_REQUEST_RE = /(сценар|sales-review|отч[её]т|обзор|дашборд|рекомендаци)/i;
const SCENARIO_NEGATION_RE = /(не\s+(?:надо|нужно|запускай|вызывай|делай|формируй|показывай)|без)\s+[^.!?]{0,40}(сценар|отч[её]т|обзор|дашборд|рекомендаци)/i;

export function isExplicitScenarioRequest(text) {
  const value = String(text ?? '').trim();
  if (!value) return false;
  if (SCENARIO_NEGATION_RE.test(value)) return false;
  return SCENARIO_REQUEST_RE.test(value);
}

function normalizeHistory(messages) {
  const list = Array.isArray(messages) ? messages : [];
  const cleaned = [];
  for (const m of list.slice(-24)) {
    if (!m || (m.role !== 'user' && m.role !== 'assistant')) continue;
    const content = typeof m.content === 'string' ? m.content.trim() : '';
    if (!content) continue;
    cleaned.push({ role: m.role, content: content.slice(0, 12000) });
  }
  return cleaned;
}

export function createAgent({ runtime, pool, scenariosDir, reportsDir, registerExport }) {
  const config = runtime.config;
  const executeTool = createToolExecutor({ runtime, pool, scenariosDir, reportsDir, registerExport });
  const maxSteps = Math.max(1, Number(process.env.AGENT_MAX_STEPS) || 6);
  const timeoutMs = Math.max(10000, Number(process.env.AGENT_LLM_TIMEOUT_MS) || 120000);

  async function runToolAndEmit({ name, args, callId, emit, allowScenario, access }) {
    const requiredPermission = TOOL_PERMISSION_REQUIREMENTS[name];
    if (requiredPermission && !access.permissions.has(requiredPermission)) {
      return {
        ok: false,
        error: `Недостаточно полномочий для инструмента ${name}. Обратитесь к администратору.`,
      };
    }
    if (name === 'run_scenario' && !allowScenario) {
      return {
        ok: false,
        error: 'run_scenario недоступен: пользователь явно не просил запускать сценарий. Ответь через query_database или текстом.',
      };
    }
    emit({ type: 'tool_start', id: callId, name, input: args });
    try {
      const result = await executeTool(name, args, access);
      emit({ type: 'tool_result', id: callId, name, ok: true, payload: result.ui });
      return { ok: true, llm: result.llm };
    } catch (e) {
      emit({ type: 'tool_result', id: callId, name, ok: false, error: e.message });
      return { ok: false, error: e.message };
    }
  }

  async function runWithNativeTools({ history, emit, signal, allowScenario, extraSystemNote = '', basePrompt = buildSystemPrompt(), access }) {
    const availableTools = TOOLS.filter((tool) => {
      const name = tool.function?.name;
      const required = TOOL_PERMISSION_REQUIREMENTS[name];
      if (required && !access.permissions.has(required)) return false;
      if (name === 'run_scenario' && !allowScenario) return false;
      return true;
    });
    const systemContent = basePrompt +
      (allowScenario ? extraSystemNote : SCENARIO_DISABLED_NOTE);
    const llmMessages = [{ role: 'system', content: systemContent }, ...history];
    for (let step = 0; step < maxSteps; step++) {
      emit({ type: 'status', text: step === 0 ? 'Анализирую запрос…' : 'Обобщаю результаты…' });
      const message = await chatCompletion({
        config,
        messages: llmMessages,
        tools: availableTools,
        toolChoice: 'auto',
        signal,
        timeoutMs,
      });
      const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
      if (toolCalls.length) {
        const normalizedCalls = toolCalls.map((call, i) => ({
          ...call,
          id: call.id || `call_${step}_${i}`,
          type: call.type || 'function',
        }));
        const assistantMsg = {
          role: 'assistant',
          content: message.content ?? '',
          tool_calls: normalizedCalls,
        };
        if (message.reasoning_content) assistantMsg.reasoning_content = message.reasoning_content;
        llmMessages.push(assistantMsg);

        for (const call of normalizedCalls) {
          const name = call.function?.name;
          let args = {};
          let result;
          try {
            args = parseArgs(call.function?.arguments);
          } catch (e) {
            emit({ type: 'tool_start', id: call.id, name, input: {} });
            emit({ type: 'tool_result', id: call.id, name, ok: false, error: e.message });
            result = { ok: false, error: e.message };
          }
          if (!result) {
            result = await runToolAndEmit({ name, args, callId: call.id, emit, allowScenario, access });
          }
          const content = result.ok
            ? JSON.stringify(result.llm)
            : JSON.stringify({ error: result.error });
          llmMessages.push({ role: 'tool', tool_call_id: call.id, content });
        }
        continue;
      }

      const content = String(message.content ?? '').trim();
      if (!content) throw new Error('Модель вернула пустой ответ');
      return content;
    }
    throw new Error(`Агент не завершил ответ за ${maxSteps} шагов`);
  }

  async function runWithJsonFallback({ history, emit, signal, allowScenario, extraSystemNote = '', basePrompt = buildSystemPrompt(), access }) {
    const systemContent = basePrompt +
      (allowScenario ? extraSystemNote : SCENARIO_DISABLED_NOTE) +
      fallbackInstruction(allowScenario, access.permissions);
    const llmMessages = [
      { role: 'system', content: systemContent },
      ...history,
    ];
    for (let step = 0; step < maxSteps; step++) {
      emit({ type: 'status', text: step === 0 ? 'Анализирую запрос…' : 'Обобщаю результаты…' });
      const message = await chatCompletion({
        config,
        messages: llmMessages,
        signal,
        timeoutMs,
      });
      const raw = String(message.content ?? '').trim();
      const parsed = extractJsonObject(raw);
      if (parsed && typeof parsed.tool === 'string' && parsed.tool) {
        const name = parsed.tool;
        const args = parsed.args && typeof parsed.args === 'object' ? parsed.args : {};
        llmMessages.push({ role: 'assistant', content: raw });
        const result = await runToolAndEmit({
          name,
          args,
          callId: `json_${step}`,
          emit,
          allowScenario,
          access,
        });
        const content = result.ok
          ? JSON.stringify(result.llm)
          : JSON.stringify({ error: result.error });
        llmMessages.push({ role: 'user', content: `Результат инструмента ${name}:\n${content}` });
        continue;
      }
      if (parsed && typeof parsed.answer === 'string' && parsed.answer.trim()) {
        return parsed.answer.trim();
      }
      if (raw) return raw;
      throw new Error('Модель вернула пустой ответ');
    }
    throw new Error(`Агент не завершил ответ за ${maxSteps} шагов`);
  }

  return async function runAgent({ messages, emit = () => {}, signal, allowScenario = false, semanticBlock = '', access }) {
    if (!config.apiKey) {
      throw new Error('Не задан MOONSHOT_API_KEY. Укажите ключ в mcp-server/.env');
    }
    const effectiveAccess = resolveAccess(access);
    const history = normalizeHistory(messages);
    if (!history.length) throw new Error('Пустая история сообщений');
    if (history[history.length - 1].role !== 'user') {
      throw new Error('Последнее сообщение должно быть от пользователя');
    }
    const canUseAnalysisTools = ['tools.list_scenarios', 'tools.run_scenario', 'tools.query_database']
      .some((key) => effectiveAccess.permissions.has(key));
    if (!canUseAnalysisTools) {
      const content = 'Недостаточно полномочий для работы с данными: обратитесь к администратору, чтобы вам назначили роль инструмента.';
      emit({ type: 'assistant_message', content });
      return { content };
    }
    const canRunScenario = effectiveAccess.permissions.has('tools.run_scenario');
    const lastUserMessage = history[history.length - 1].content;
    const scenarioByRequest = canRunScenario && isExplicitScenarioRequest(lastUserMessage);
    const scenarioByButton = canRunScenario && allowScenario === true;
    const scenarioAllowed = scenarioByButton || scenarioByRequest;
    const extraSystemNote = scenarioByButton
      ? '\n\nПользователь нажал кнопку запуска сценария в интерфейсе — обязательно вызови run_scenario (id и параметры возьми из сообщения пользователя; если параметры не указаны, используй значения по умолчанию).'
      : '';
    const basePrompt = buildSystemPrompt() + buildSemanticPromptSection(semanticBlock) + dataAccessNote(effectiveAccess.dataScopes);
    try {
      let content;
      try {
        content = await runWithNativeTools({
          history,
          emit,
          signal,
          allowScenario: scenarioAllowed,
          extraSystemNote,
          basePrompt,
          access: effectiveAccess,
        });
      } catch (e) {
        if (toolsUnsupported(e)) {
          content = await runWithJsonFallback({
            history,
            emit,
            signal,
            allowScenario: scenarioAllowed,
            extraSystemNote,
            basePrompt,
            access: effectiveAccess,
          });
        } else {
          throw e;
        }
      }
      emit({ type: 'assistant_message', content });
      return { content };
    } catch (e) {
      if (e.name === 'AbortError') {
        throw e;
      }
      if (e.name === 'TimeoutError') {
        throw new Error(`Превышен таймаут ожидания ответа модели (${Math.round(timeoutMs / 1000)} с)`);
      }
      throw e;
    }
  };
}
