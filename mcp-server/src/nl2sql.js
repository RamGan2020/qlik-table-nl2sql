// Переиспользуемый NL→SQL сервис: вопрос -> промпт + семантика + examples -> LLM ->
// план (IR) -> компилятор -> guard. Используется и MCP-инструментом nl_to_sql,
// и сценариями/CLI, чтобы не дублировать конвейер.

import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { traceStep } from './trace.js';
import { callNlToSql, getSystemPromptTemplate } from './llm.js';
import { parsePlan } from './ir.js';
import { compilePlan, COMPILER_VERSION } from './compiler.js';
import { normalizeReadOnly } from './guard.js';
import { createSemanticLoader, renderSemanticBlock } from './semantic.js';
import { createExamplesLoader, renderExamplesBlock } from './examples.js';
import { createCache } from './cache.js';
import { loadSchemaText } from './schema.js';

const srcDir = dirname(fileURLToPath(import.meta.url));

export class NlToSqlError extends Error {
  constructor(message, kind = 'generation') {
    super(message);
    this.name = 'NlToSqlError';
    this.kind = kind; // config | unanswerable | plan | generation | scenario
  }
}

const envNum = (v, d) => (v === undefined || v === '' || !Number.isFinite(Number(v)) ? d : Number(v));

export function loadConfig(env = process.env) {
  return {
    databaseUrl: env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5433/qlik_table',
    apiKey: env.MOONSHOT_API_KEY ?? '',
    baseUrl: (env.MOONSHOT_BASE_URL ?? 'https://api.moonshot.ai/v1').replace(/\/+$/, ''),
    model: env.MOONSHOT_MODEL ?? 'kimi-k3',
    temperature: envNum(env.MOONSHOT_TEMPERATURE, 0),
    seed: envNum(env.MOONSHOT_SEED, 42),
    maxRows: envNum(env.MAX_ROWS, 1000),
    examplesTopK: envNum(env.NL2SQL_EXAMPLES_TOP_K, 8),
    examplesEnabled: env.NL2SQL_EXAMPLES !== '0',
  };
}

export function resolveCachePath(env = process.env) {
  const value = env.NL2SQL_CACHE;
  if (value === '0' || value === 'false') return '';
  if (!value || value === '1' || value === 'true') return join(srcDir, '../nl2sql-cache.json');
  return value;
}

export function createNlToSqlService({
  config,
  cache,
  getSemantic,
  getExamples,
  getSchemaText,
  examplesTopK = 8,
}) {
  return async function ask(question) {
    if (!config.apiKey) {
      throw new NlToSqlError('Не задан MOONSHOT_API_KEY. Укажите ключ в переменной окружения или в .env.', 'config');
    }
    const t0 = Date.now();
    traceStep('NL_TO_SQL: ВХОД', `question: ${question}\nmodel: ${config.model} · temperature: ${config.temperature}`);

    try {
      const schemaText = getSchemaText();
      const semantic = getSemantic();
      const semanticBlock = renderSemanticBlock(semantic);
      traceStep('СЕМАНТИЧЕСКИЙ БЛОК (подмешивается в системный промпт)', semanticBlock);

      const examplesBlock = config.examplesEnabled === false
        ? ''
        : renderExamplesBlock(getExamples(), question, examplesTopK);
      traceStep('ПРИМЕРЫ few-shot (prompts/few-shot.json, top-k)', examplesBlock || '(выключены: NL2SQL_EXAMPLES=0)');

      const cacheKey = cache.key([
        question, schemaText, semanticBlock, examplesBlock,
        getSystemPromptTemplate(), config.model, config.baseUrl, COMPILER_VERSION,
      ]);

      let fromCache = false;
      let result = cache.get(cacheKey);
      if (result) {
        fromCache = true;
        traceStep('КЭШ: попадание', `ключ: ${cacheKey}\nSQL, план и пояснение взяты из кэша, LLM не вызывался`);
      } else {
        const materialize = (rawPlan, explanation) => {
          const plan = parsePlan(rawPlan);
          // компилятор не должен портить объект плана: наружу отдаём исходный IR,
          // а компилируем его клон (полезно для lock-файлов и повторного parsePlan)
          const sql = compilePlan(structuredClone(plan), semantic);
          return { sql, plan, explanation };
        };
        // сеть/формат ответа: один чистый повтор вызова до перехода к ошибке
        const callLlm = async (correction = null) => {
          const args = {
            apiKey: config.apiKey,
            baseUrl: config.baseUrl,
            model: config.model,
            temperature: config.temperature,
            seed: config.seed,
            schemaText,
            semanticBlock,
            examplesBlock,
            question,
            correction,
          };
          try {
            return await callNlToSql(args);
          } catch (e1) {
            traceStep('LLM: первый ответ не получен, повтор', e1.message);
            return await callNlToSql(args);
          }
        };

        const raw = await callLlm();
        if (raw.unanswerable) {
          traceStep('ПЛАН: вопрос не поддержан', raw.unanswerable);
          throw new NlToSqlError(`Вопрос не поддержан плановым интерфейсом: ${raw.unanswerable}`, 'unanswerable');
        }
        try {
          result = materialize(raw.plan, raw.explanation);
          traceStep('ПЛАН: скомпилирован', JSON.stringify(result.plan, null, 2));
        } catch (e) {
          traceStep('ПЛАН: отклонён валидацией/компилятором', e.message);
          const fixed = await callLlm({ problems: [e.message], previousPlan: raw.plan });
          if (fixed.unanswerable) {
            traceStep('ПЛАН: вопрос не поддержан', fixed.unanswerable);
            throw new NlToSqlError(`Вопрос не поддержан плановым интерфейсом: ${fixed.unanswerable}`, 'unanswerable');
          }
          try {
            result = materialize(fixed.plan, fixed.explanation);
            traceStep('ПЛАН: исправлен повтором', JSON.stringify(result.plan, null, 2));
          } catch (e2) {
            traceStep('ПЛАН: повтор не помог', e2.message);
            throw new NlToSqlError(`План не скомпилировался: ${e2.message}`, 'plan');
          }
        }
      }

      normalizeReadOnly(result.sql); // компилятор порождает SELECT, guard — последний рубеж
      traceStep('GUARD (read-only)', 'ok — одиночный SELECT/WITH, без изменения данных');
      if (!fromCache) {
        cache.set(cacheKey, { sql: result.sql, plan: result.plan, explanation: result.explanation });
        traceStep('КЭШ: сохранено', `ключ: ${cacheKey}\nпоследующие одинаковые вопросы получат этот же SQL без вызова LLM`);
      }
      traceStep('NL_TO_SQL: ИТОГ', `${JSON.stringify({ sql: result.sql, plan: result.plan, explanation: result.explanation }, null, 2)}\n\nвсего ${Date.now() - t0} мс`);
      return {
        sql: result.sql,
        plan: result.plan,
        explanation: result.explanation,
        fromCache,
        seconds: Math.round((Date.now() - t0) / 100) / 10,
      };
    } catch (e) {
      if (e instanceof NlToSqlError) throw e;
      traceStep('NL_TO_SQL: ОШИБКА', e.message);
      throw new NlToSqlError(e.message, 'generation');
    }
  };
}

/**
 * Собирает готовый рантайм NL→SQL: конфиг, семантику, примеры, кэш и ask().
 * Вызывающий должен сам загрузить .env и вызвать refreshSchema() перед первым ask().
 */
export function buildNlToSqlRuntime({ pool, env = process.env }) {
  const config = loadConfig(env);
  const getSemantic = createSemanticLoader(
    join(srcDir, 'models'),
    join(srcDir, 'relationships.yaml'),
  );
  const getExamples = createExamplesLoader(join(srcDir, '../prompts/few-shot.json'));
  const cache = createCache(resolveCachePath(env));

  let schemaText = '';
  async function refreshSchema() {
    schemaText = await loadSchemaText(pool);
  }

  const ask = createNlToSqlService({
    config,
    cache,
    getSemantic,
    getExamples,
    getSchemaText: () => schemaText,
    examplesTopK: config.examplesTopK,
  });

  return {
    config,
    cache,
    ask,
    refreshSchema,
    getSchemaText: () => schemaText,
    getSemantic,
  };
}
