// Сценарии: загрузка YAML, валидация, выполнение запросов и сборка HTML-отчёта.
// Сценарий описывает вопросы на естественном языке. SQL генерируется NL→SQL
// конвейером либо берётся из утверждённого IR-плана (lock-файл), без LLM.

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import YAML from 'yaml';

import { normalizeReadOnly } from './guard.js';
import { parsePlan } from './ir.js';
import { compilePlan, COMPILER_VERSION } from './compiler.js';
import { formatValue, renderReport } from './report.js';

const ID_RE = /^[a-z][a-z0-9_-]*$/;
const PARAM_TYPES = new Set(['integer', 'number', 'string', 'boolean', 'date']);

function fail(file, message) {
  throw new Error(`Сценарий ${file}: ${message}`);
}

function assertString(file, value, field) {
  if (typeof value !== 'string' || !value.trim()) fail(file, `поле "${field}" должно быть непустой строкой`);
}

function normalizeColumns(file, queryId, cols) {
  const out = [];
  const seen = new Set();
  const add = (name, description) => {
    if (typeof name !== 'string' || !/^[a-z][a-z0-9_]*$/.test(name)) {
      fail(file, `queries.${queryId}.columns: имя "${name}" должно быть латиницей в snake_case`);
    }
    if (seen.has(name)) fail(file, `queries.${queryId}.columns: дублирующееся имя "${name}"`);
    seen.add(name);
    if (description !== undefined && (typeof description !== 'string' || !description.trim())) {
      fail(file, `queries.${queryId}.columns.${name}: описание должно быть непустой строкой`);
    }
    out.push({ name, description: (description ?? '').trim() });
  };

  if (Array.isArray(cols)) {
    if (!cols.length) fail(file, `queries.${queryId}.columns должен быть непустым`);
    for (const name of cols) add(name, undefined);
    return out;
  }
  if (cols && typeof cols === 'object') {
    const entries = Object.entries(cols);
    if (!entries.length) fail(file, `queries.${queryId}.columns должен быть непустым`);
    for (const [name, description] of entries) add(name, description);
    return out;
  }
  fail(file, `queries.${queryId}.columns: ожидается массив имён или объект "алиас: смысл"`);
}

function columnNames(columns) {
  return (columns ?? []).map((c) => c.name);
}

function columnContract(question, columns) {
  const cols = columns ?? [];
  if (!cols.length) return question;
  return `${question}\n\nКолонки результата (алиасы строго такие, в этом порядке):\n` +
    cols.map((c) => (c.description ? `${c.name} — ${c.description}` : c.name)).join('\n');
}

function hashText(value) {
  return createHash('sha256').update(String(value)).digest('hex');
}

function hashJson(value) {
  return hashText(JSON.stringify(value));
}

function validateScenario(raw, file) {
  if (!raw || typeof raw !== 'object') fail(file, 'ожидается YAML-объект');
  assertString(file, raw.id, 'id');
  if (!ID_RE.test(raw.id)) fail(file, `id "${raw.id}" должен быть в формате [a-z0-9_-], начинаться с буквы`);
  assertString(file, raw.title, 'title');
  if (!Array.isArray(raw.queries) || !raw.queries.length) fail(file, 'нужен непустой список queries');

  const queryIds = new Set();
  const queries = [];
  for (const q of raw.queries) {
    if (!q || typeof q !== 'object') fail(file, 'query должен быть объектом');
    assertString(file, q.id, 'queries[].id');
    if (queryIds.has(q.id)) fail(file, `дублирующийся query id "${q.id}"`);
    queryIds.add(q.id);
    if (q.sql !== undefined) {
      fail(file, `queries.${q.id}: SQL в сценарии не используется — задайте "question" на естественном языке, SQL сгенерирует сервер`);
    }
    assertString(file, q.question, `queries.${q.id}.question`);

    const columns = q.columns === undefined
      ? undefined
      : normalizeColumns(file, q.id, q.columns);

    if (q.plan !== undefined) {
      try {
        const plan = parsePlan(q.plan);
        if (columns) {
          const aliases = plan.select.map((s) => s.alias);
          const missing = columnNames(columns).filter((c) => !aliases.includes(c));
          if (missing.length) {
            fail(file, `queries.${q.id}.plan: нет колонок ${missing.join(', ')} (в плане: ${aliases.join(', ')})`);
          }
        }
      } catch (e) {
        fail(file, `queries.${q.id}.plan некорректен: ${e.message}`);
      }
    }

    queries.push({ ...q, columns });
  }

  const params = raw.params ?? {};
  if (typeof params !== 'object' || Array.isArray(params)) fail(file, 'params должен быть объектом');
  for (const [name, spec] of Object.entries(params)) {
    if (!ID_RE.test(name)) fail(file, `имя параметра "${name}" должно быть [a-z0-9_-]`);
    if (!spec || typeof spec !== 'object') fail(file, `params.${name} должен быть объектом`);
    if (!PARAM_TYPES.has(spec.type)) fail(file, `params.${name}.type: допустимы ${[...PARAM_TYPES].join(', ')}`);
    if (spec.required !== false && spec.default === undefined) {
      fail(file, `params.${name}: нужен default или required: false`);
    }
  }

  const checkQueryRef = (where, id) => {
    if (!queryIds.has(id)) fail(file, `${where}: неизвестный query "${id}"`);
  };

  for (const [i, k] of (raw.kpis ?? []).entries()) {
    assertString(file, k?.label, `kpis[${i}].label`);
    assertString(file, k?.query, `kpis[${i}].query`);
    assertString(file, k?.field, `kpis[${i}].field`);
    checkQueryRef(`kpis[${i}]`, k.query);
  }

  for (const [i, c] of (raw.charts ?? []).entries()) {
    assertString(file, c?.title, `charts[${i}].title`);
    assertString(file, c?.query, `charts[${i}].query`);
    assertString(file, c?.x, `charts[${i}].x`);
    assertString(file, c?.y, `charts[${i}].y`);
    if (c.type && c.type !== 'bar' && c.type !== 'line') fail(file, `charts[${i}].type: bar или line`);
    checkQueryRef(`charts[${i}]`, c.query);
  }

  for (const [i, t] of (raw.tables ?? []).entries()) {
    assertString(file, t?.title, `tables[${i}].title`);
    assertString(file, t?.query, `tables[${i}].query`);
    checkQueryRef(`tables[${i}]`, t.query);
  }

  for (const [i, r] of (raw.recommendations ?? []).entries()) {
    assertString(file, r?.title, `recommendations[${i}].title`);
    assertString(file, r?.query, `recommendations[${i}].query`);
    checkQueryRef(`recommendations[${i}]`, r.query);
    if (r.severity && !['high', 'medium', 'info'].includes(r.severity)) {
      fail(file, `recommendations[${i}].severity: high, medium или info`);
    }
    if (r.limit !== undefined && (!Number.isInteger(r.limit) || r.limit < 1)) {
      fail(file, `recommendations[${i}].limit: целое >= 1`);
    }
    const w = r.where;
    if (!w || typeof w !== 'object' || !w.field || !w.op) {
      fail(file, `recommendations[${i}].where: нужны field и op`);
    }
    if (!['<', '<=', '>', '>=', '=', '!='].includes(w.op)) {
      fail(file, `recommendations[${i}].where.op: <, <=, >, >=, =, !=`);
    }
    if (w.value === undefined) fail(file, `recommendations[${i}].where.value не задан`);
    assertString(file, r.text, `recommendations[${i}].text`);
  }

  return {
    ...raw,
    params,
    queries,
    kpis: raw.kpis ?? [],
    charts: raw.charts ?? [],
    tables: raw.tables ?? [],
    recommendations: raw.recommendations ?? [],
    maxRecommendations: Number.isInteger(raw.maxRecommendations) && raw.maxRecommendations > 0
      ? raw.maxRecommendations
      : 5,
    __file: file,
  };
}

export function loadScenarios(dir) {
  if (!existsSync(dir)) throw new Error(`Папка сценариев не найдена: ${dir}`);
  const files = readdirSync(dir)
    .filter((f) => /\.ya?ml$/i.test(f) && !/\.lock\.ya?ml$/i.test(f))
    .sort();
  const scenarios = [];
  const ids = new Set();
  for (const f of files) {
    const file = join(dir, f);
    let raw;
    try {
      raw = YAML.parse(readFileSync(file, 'utf8'));
    } catch (e) {
      fail(f, `YAML не парсится: ${e.message}`);
    }
    const scenario = validateScenario(raw, f);
    if (ids.has(scenario.id)) fail(f, `id "${scenario.id}" уже занят`);
    ids.add(scenario.id);
    scenarios.push(scenario);
  }
  return scenarios.sort((a, b) => a.title.localeCompare(b.title, 'ru'));
}

export function listScenarios(dir) {
  return loadScenarios(dir).map((s) => {
    const lock = loadScenarioLock(dir, s.id);
    return {
      id: s.id,
      title: s.title,
      description: s.description ?? '',
      params: Object.fromEntries(Object.entries(s.params).map(([name, spec]) => [
        name,
        { type: spec.type, default: spec.default, min: spec.min, max: spec.max, required: spec.required !== false },
      ])),
      lockedParams: (lock?.sets ?? []).map((set) => set.params),
    };
  });
}

function lockPath(dir, id) {
  return join(dir, `${id}.lock.yaml`);
}

export function loadScenarioLock(dir, id) {
  const file = lockPath(dir, id);
  if (!existsSync(file)) return null;
  try {
    const data = YAML.parse(readFileSync(file, 'utf8'));
    if (!data || typeof data !== 'object' || !Array.isArray(data.sets)) {
      throw new Error('ожидается объект с массивом sets');
    }
    return { ...data, __file: file };
  } catch (e) {
    throw new Error(`Lock-файл ${file} невалиден: ${e.message}`);
  }
}

function paramsKey(params) {
  return JSON.stringify(Object.keys(params ?? {}).sort().map((k) => [k, params[k]]));
}

function findPlanSet(lock, params) {
  if (!lock) return null;
  const key = paramsKey(params);
  return (lock.sets ?? []).find((set) => paramsKey(set.params) === key) ?? null;
}

export function saveApprovedPlans(dir, id, params, plans, meta = {}) {
  const file = lockPath(dir, id);
  const doc = loadScenarioLock(dir, id) ?? { scenario: id, sets: [] };
  const set = {
    params,
    approvedAt: new Date().toISOString(),
    compilerVersion: COMPILER_VERSION,
    semanticHash: meta.semanticHash ?? null,
    questions: meta.questions ?? {},
    plans,
  };
  const key = paramsKey(params);
  const idx = doc.sets.findIndex((s) => paramsKey(s.params) === key);
  if (idx === -1) doc.sets.push(set);
  else doc.sets[idx] = set;
  delete doc.__file;
  writeFileSync(file, YAML.stringify(doc), 'utf8');
  return file;
}

function checkParamValue(name, spec, value) {
  if (spec.type === 'integer') {
    if (!Number.isInteger(value)) throw new Error(`Параметр "${name}" должен быть целым числом`);
    if (spec.min !== undefined && value < spec.min) throw new Error(`Параметр "${name}" меньше минимума ${spec.min}`);
    if (spec.max !== undefined && value > spec.max) throw new Error(`Параметр "${name}" больше максимума ${spec.max}`);
    return value;
  }
  if (spec.type === 'number') {
    if (!Number.isFinite(value)) throw new Error(`Параметр "${name}" должен быть числом`);
    return value;
  }
  if (spec.type === 'boolean') {
    if (typeof value !== 'boolean') throw new Error(`Параметр "${name}" должен быть boolean`);
    return value;
  }
  if (typeof value !== 'string') throw new Error(`Параметр "${name}" должен быть строкой`);
  if (spec.type === 'date') {
    const d = new Date(`${value}T00:00:00Z`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== value) {
      throw new Error(`Параметр "${name}" должен быть датой YYYY-MM-DD`);
    }
  }
  return value;
}

export function resolveParams(scenario, input = {}) {
  const params = {};
  const known = new Set(Object.keys(scenario.params));
  for (const key of Object.keys(input ?? {})) {
    if (!known.has(key)) throw new Error(`Неизвестный параметр сценария: "${key}"`);
  }
  for (const [name, spec] of Object.entries(scenario.params)) {
    const raw = Object.prototype.hasOwnProperty.call(input ?? {}, name) ? input[name] : spec.default;
    if (raw === undefined) {
      if (spec.required === false) continue;
      throw new Error(`Не задан параметр "${name}"`);
    }
    params[name] = checkParamValue(name, spec, raw);
  }
  return params;
}

export function applyQuestionParams(question, scenario, params) {
  const out = String(question).replace(/\{\{\s*([a-z][a-z0-9_-]*)\s*\}\}/g, (_, name) => {
    if (!Object.prototype.hasOwnProperty.call(params, name)) {
      throw new Error(`В вопросе используется незаданный параметр "{{${name}}}"`);
    }
    return String(params[name]);
  });
  if (/\{\{/.test(out)) throw new Error('В вопросе остался незаполненный плейсхолдер {{...}}');
  return out;
}

function ensureField(result, field, context) {
  if (!result.columns.includes(field)) {
    throw new Error(`${context}: в результате нет колонки "${field}" (есть: ${result.columns.join(', ')})`);
  }
}

function matches(row, where) {
  const value = row[where.field];
  if (value === null || value === undefined) return false;
  const want = where.value;
  const a = Number(value);
  const b = Number(want);
  const numeric = Number.isFinite(a) && Number.isFinite(b);
  switch (where.op) {
    case '<': return numeric ? a < b : String(value) < String(want);
    case '<=': return numeric ? a <= b : String(value) <= String(want);
    case '>': return numeric ? a > b : String(value) > String(want);
    case '>=': return numeric ? a >= b : String(value) >= String(want);
    case '=': return numeric ? a === b : String(value) === String(want);
    case '!=': return numeric ? a !== b : String(value) !== String(want);
    default: return false;
  }
}

function formatTemplate(template, row) {
  return String(template).replace(/\{\{\s*([a-z][a-z0-9_]*)\s*\}\}/g, (_, field) => formatValue(row[field]));
}

export function evaluateRecommendations(scenario, results) {
  const groups = [];
  let total = 0;
  for (const rule of scenario.recommendations) {
    const result = results[rule.query];
    if (!result) continue;
    if (!result.columns.includes(rule.where.field)) {
      throw new Error(`Рекомендация "${rule.id}": в "${rule.query}" нет поля "${rule.where.field}"`);
    }
    const rows = result.rows.filter((row) => matches(row, rule.where)).slice(0, rule.limit ?? 5);
    if (!rows.length) continue;
    const items = rows.map((row) => ({ text: formatTemplate(rule.text, row) }));
    const take = Math.min(items.length, Math.max(0, scenario.maxRecommendations - total));
    if (!take) break;
    groups.push({
      id: rule.id,
      title: rule.title,
      severity: rule.severity ?? 'medium',
      items: items.slice(0, take),
    });
    total += take;
    if (total >= scenario.maxRecommendations) break;
  }
  return groups;
}

function fileStamp() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

function paramSuffix(params) {
  const parts = Object.values(params).map((v) => String(v).replace(/[^a-zA-Z0-9_-]/g, ''));
  return parts.length ? `-${parts.join('-')}` : '';
}

function applyExpectedColumns(result, columns, context) {
  const expected = columnNames(columns);
  if (!expected.length) return result;
  const actual = result.columns;
  const missing = expected.filter((c) => !actual.includes(c));
  const extra = actual.filter((c) => !expected.includes(c));
  if (missing.length || extra.length) {
    const parts = [];
    if (missing.length) parts.push(`нет колонок: ${missing.join(', ')}`);
    if (extra.length) parts.push(`лишние колонки: ${extra.join(', ')}`);
    throw new Error(
      `${context}: результат не соответствует columns (${parts.join('; ')}). ` +
      `Ожидалось: ${expected.join(', ')}. Получено: ${actual.join(', ')}`,
    );
  }
  if (expected.some((c, i) => actual[i] !== c)) {
    result.rows = result.rows.map((row) => {
      const out = {};
      for (const c of expected) out[c] = row[c];
      return out;
    });
    result.columns = expected;
  }
  return result;
}

export async function generateScenarioPlans({
  scenariosDir,
  id,
  params: input,
  resolveQuestion,
  getSemantic,
}) {
  const scenarios = loadScenarios(scenariosDir);
  const scenario = scenarios.find((s) => s.id === id);
  if (!scenario) {
    throw new Error(`Неизвестный сценарий "${id}" (доступны: ${scenarios.map((s) => s.id).join(', ')})`);
  }
  if (typeof resolveQuestion !== 'function') {
    throw new Error('Для генерации планов нужен NL→SQL resolver (LLM)');
  }
  if (typeof getSemantic !== 'function') {
    throw new Error('Для утверждения планов нужно семантическое ядро (getSemantic)');
  }
  const params = resolveParams(scenario, input ?? {});
  const semantic = getSemantic();
  const semanticHash = hashJson(semantic);
  const plans = {};
  const questions = {};
  const items = [];
  for (const q of scenario.queries) {
    const question = applyQuestionParams(q.question, scenario, params);
    const resolverQuestion = columnContract(question, q.columns);
    let resolved;
    try {
      resolved = await resolveQuestion(resolverQuestion, q);
    } catch (e) {
      throw new Error(`Запрос "${q.id}" (${question}): ${e.message}`);
    }
    if (!resolved?.plan) throw new Error(`Запрос "${q.id}" (${question}): NL→SQL не вернул план`);
    let plan;
    try {
      plan = parsePlan(resolved.plan);
    } catch (e) {
      throw new Error(`Запрос "${q.id}" (${question}): план некорректен: ${e.message}`);
    }
    if (q.columns) {
      const aliases = plan.select.map((s) => s.alias);
      const missing = columnNames(q.columns).filter((c) => !aliases.includes(c));
      if (missing.length) {
        throw new Error(`Запрос "${q.id}": в плане нет колонок ${missing.join(', ')} (есть: ${aliases.join(', ')})`);
      }
    }
    let sql;
    try {
      sql = compilePlan(plan, semantic);
    } catch (e) {
      throw new Error(`Запрос "${q.id}" (${question}): план не компилируется: ${e.message}`);
    }
    plans[q.id] = plan;
    questions[q.id] = hashText(resolverQuestion);
    items.push({
      id: q.id,
      question,
      plan,
      sql,
      explanation: resolved.explanation,
      fromCache: resolved.fromCache === true,
      seconds: resolved.seconds,
    });
  }
  return {
    scenario: { id: scenario.id, title: scenario.title, description: scenario.description ?? '' },
    params,
    semanticHash,
    questions,
    plans,
    items,
  };
}

export async function runScenario({ scenariosDir, reportsDir, id, params: input, pool, resolveQuestion, getSemantic }) {
  const scenarios = loadScenarios(scenariosDir);
  const scenario = scenarios.find((s) => s.id === id);
  if (!scenario) {
    throw new Error(`Неизвестный сценарий "${id}" (доступны: ${scenarios.map((s) => s.id).join(', ')})`);
  }
  const params = resolveParams(scenario, input ?? {});
  const lock = loadScenarioLock(scenariosDir, id);
  const planSet = findPlanSet(lock, params);
  const semantic = typeof getSemantic === 'function' ? getSemantic() : null;
  const semanticHash = semantic ? hashJson(semantic) : null;

  const results = {};
  const queries = {};
  for (const q of scenario.queries) {
    const question = applyQuestionParams(q.question, scenario, params);
    const resolverQuestion = columnContract(question, q.columns);
    const questionHash = hashText(resolverQuestion);
    let resolved;
    const approvedPlan = q.plan ?? planSet?.plans?.[q.id];

    if (approvedPlan) {
      if (!semantic) {
        throw new Error(`Запрос "${q.id}": утверждённый план требует семантического ядра (getSemantic)`);
      }
      if (!q.plan) {
        // lock-файл: проверяем, что план не устарел относительно вопроса, семантики и компилятора
        if (planSet.compilerVersion !== COMPILER_VERSION) {
          throw new Error(
            `Запрос "${q.id}": утверждённый план собран компилятором ${planSet.compilerVersion ?? 'неизвестно'}, ` +
            `текущий ${COMPILER_VERSION}. Переутвердите: node scripts/run-scenario.js ${id} --approve-plan`,
          );
        }
        if (semanticHash && planSet.semanticHash !== semanticHash) {
          throw new Error(
            `Запрос "${q.id}": семантическое ядро изменилось после утверждения плана. ` +
            `Переутвердите: node scripts/run-scenario.js ${id} --approve-plan`,
          );
        }
        if (planSet.questions?.[q.id] !== questionHash) {
          throw new Error(
            `Запрос "${q.id}": вопрос или ожидаемые колонки изменились после утверждения плана. ` +
            `Переутвердите: node scripts/run-scenario.js ${id} --approve-plan`,
          );
        }
      }
      try {
        const plan = parsePlan(approvedPlan);
        const sql = normalizeReadOnly(compilePlan(plan, semantic));
        resolved = {
          sql,
          plan,
          explanation: q.plan ? 'План утверждён в сценарии' : 'Утверждённый план из lock-файла (без LLM)',
          fromCache: false,
          seconds: 0,
          source: q.plan ? 'inline-plan' : 'approved-plan',
          approvedAt: q.plan ? (q.planApprovedAt ?? null) : (planSet?.approvedAt ?? null),
        };
      } catch (e) {
        throw new Error(`Запрос "${q.id}" (${question}): утверждённый план не компилируется: ${e.message}`);
      }
    } else {
      if (typeof resolveQuestion !== 'function') {
        throw new Error(`Запрос "${q.id}" (${question}): нет утверждённого плана и не передан NL→SQL resolver (LLM)`);
      }
      try {
        resolved = await resolveQuestion(resolverQuestion, q);
      } catch (e) {
        throw new Error(`Запрос "${q.id}" (${question}): ${e.message}`);
      }
      if (!resolved?.sql) throw new Error(`Запрос "${q.id}" (${question}): NL→SQL не вернул SQL`);
      resolved.source = 'llm';
      resolved.approvedAt = null;
    }

    const sql = normalizeReadOnly(resolved.sql);
    let rows;
    let fields;
    try {
      ({ rows, fields } = await pool.query(sql));
    } catch (e) {
      throw new Error(`Запрос "${q.id}" (${question}): SQL не выполнился: ${e.message}`);
    }
    const result = applyExpectedColumns(
      { columns: fields.map((f) => f.name), rows },
      q.columns,
      `Запрос "${q.id}"`,
    );
    results[q.id] = result;
    queries[q.id] = {
      question,
      sql,
      plan: resolved.plan,
      explanation: resolved.explanation,
      fromCache: resolved.fromCache === true,
      seconds: resolved.seconds,
      source: resolved.source,
      approvedAt: resolved.approvedAt ?? null,
      columns: q.columns ? columnNames(q.columns) : result.columns,
      rowCount: result.rows.length,
    };
  }

  for (const [i, c] of scenario.charts.entries()) {
    ensureField(results[c.query], c.x, `charts[${i}] "${c.title}" · ось X`);
    ensureField(results[c.query], c.y, `charts[${i}] "${c.title}" · ось Y`);
  }
  for (const [i, t] of scenario.tables.entries()) {
    if (!results[t.query]) throw new Error(`tables[${i}]: нет результата "${t.query}"`);
  }

  const kpis = scenario.kpis.map((k) => {
    const row = results[k.query]?.rows?.[0] ?? {};
    return { label: k.label, value: formatValue(row[k.field]) };
  });
  const recommendations = evaluateRecommendations(scenario, results);
  const generatedAt = new Date().toISOString();

  const html = renderReport({
    scenario,
    params,
    generatedAt,
    results,
    kpis,
    recommendations,
    queries,
  });

  mkdirSync(reportsDir, { recursive: true });
  const fileName = `${scenario.id}${paramSuffix(params)}-${fileStamp()}.html`;
  const filePath = join(reportsDir, fileName);
  writeFileSync(filePath, html, 'utf8');

  return {
    scenario: { id: scenario.id, title: scenario.title, description: scenario.description ?? '' },
    params,
    generatedAt,
    filePath,
    htmlBytes: Buffer.byteLength(html),
    kpis,
    recommendations,
    results,
    queries,
  };
}
