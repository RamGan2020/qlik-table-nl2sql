// MCP-сервер: вопрос на естественном языке -> план (IR) -> детерминированный
// SQL (PostgreSQL) через компилятор на polyglot; read-only выполнение.
// Транспорт: stdio. Конфигурация: переменные окружения (см. .env.example).

import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import dotenv from 'dotenv';
import pg from 'pg';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

import { normalizeReadOnly } from './guard.js';
import { initTrace } from './trace.js';
import { listScenarios, runScenario } from './scenarios.js';
import { buildNlToSqlRuntime, loadConfig, NlToSqlError } from './nl2sql.js';

// .env грузим ДО любых потребителей окружения: trace и кэш читают переменные
// уже на этапе инициализации модуля.
dotenv.config({ path: join(dirname(fileURLToPath(import.meta.url)), '../.env'), quiet: true });
dotenv.config({ quiet: true }); // fallback: .env из cwd, не переопределяет уже заданные переменные

initTrace();

const scenariosDir = join(dirname(fileURLToPath(import.meta.url)), '../scenarios');
const reportsDir = join(dirname(fileURLToPath(import.meta.url)), '../reports');

const initialConfig = loadConfig();
const pool = new pg.Pool({
  connectionString: initialConfig.databaseUrl,
  max: 3,
  // read-only и таймаут на уровне каждого нового подключения (guard.js — первый слой)
  options: '-c default_transaction_read_only=on -c statement_timeout=15000',
});
pool.on('error', () => {}); // не падать на обрывах соединений

const runtime = buildNlToSqlRuntime({ pool });
await runtime.refreshSchema();
const config = runtime.config;

const server = new McpServer({ name: 'qlik-table-nl2sql', version: '1.0.0' });

const err = (msg) => ({ content: [{ type: 'text', text: msg }], isError: true });
const ok = (payload) => ({
  content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
  structuredContent: payload,
});

// ---------- Инструмент 1: текст -> SQL ----------

server.registerTool(
  'nl_to_sql',
  {
    title: 'Текст -> SQL',
    description:
      'Принимает вопрос на русском языке и возвращает готовый SQL-запрос (PostgreSQL) ' +
      'по базе финансовой отчётности застройщика. SQL строится детерминированно: ' +
      'модель генерирует план (IR), компилятор превращает его в SQL. ' +
      'Запрос не выполняется — только генерируется.',
    inputSchema: {
      question: z
        .string()
        .describe('Вопрос на естественном языке, например: "Продажи по каналам за 2026 год"'),
    },
  },
  async ({ question }) => {
    try {
      const result = await runtime.ask(question);
      return ok({ sql: result.sql, plan: result.plan, explanation: result.explanation });
    } catch (e) {
      if (e instanceof NlToSqlError) {
        if (e.kind === 'generation') return err(`Ошибка генерации SQL: ${e.message}`);
        return err(e.message);
      }
      return err(`Ошибка генерации SQL: ${e.message}`);
    }
  },
);

// ---------- Инструмент 2: read-only выполнение ----------

server.registerTool(
  'execute_sql',
  {
    title: 'Выполнить SQL (read-only)',
    description:
      'Выполняет SELECT-запрос в PostgreSQL и возвращает колонки и строки результатов. ' +
      'Только чтение: INSERT/UPDATE/DELETE/DDL отклоняются.',
    inputSchema: {
      sql: z.string().describe('SQL-запрос: одиночный SELECT (допускается WITH)'),
    },
  },
  async ({ sql }) => {
    let query;
    try {
      query = normalizeReadOnly(sql);
    } catch (e) {
      return err(`Запрос отклонён: ${e.message}`);
    }
    try {
      const { rows, fields } = await pool.query(query);
      const truncated = rows.length > config.maxRows;
      return ok({
        columns: fields.map((f) => f.name),
        rows: rows.slice(0, config.maxRows),
        rowCount: rows.length,
        truncated,
      });
    } catch (e) {
      return err(`Ошибка выполнения: ${e.message}`);
    }
  },
);

// ---------- Инструмент 3: обновить кэш схемы ----------

server.registerTool(
  'refresh_schema',
  {
    title: 'Обновить схему БД',
    description:
      'Перечитывает структуру таблиц из information_schema. Вызывать после изменений DDL, ' +
      'чтобы nl_to_sql видел актуальную схему.',
    inputSchema: {},
  },
  async () => {
    await runtime.refreshSchema();
    return ok({ schema: runtime.getSchemaText() });
  },
);

// ---------- Инструмент 4: список сценариев ----------

server.registerTool(
  'list_scenarios',
  {
    title: 'Список сценариев отчётов',
    description:
      'Возвращает доступные YAML-сценарии: id, название, описание, параметры и lockedParams — ' +
      'для каких наборов параметров есть утверждённые планы (исполняются без LLM). ' +
      'Используйте id в run_scenario.',
    inputSchema: {},
  },
  async () => {
    try {
      return ok({ scenarios: listScenarios(scenariosDir) });
    } catch (e) {
      return err(`Не удалось загрузить сценарии: ${e.message}`);
    }
  },
);

// ---------- Инструмент 5: выполнить сценарий и собрать HTML ----------

server.registerTool(
  'run_scenario',
  {
    title: 'Выполнить сценарий и собрать HTML',
    description:
      'Выполняет YAML-сценарий (вопросы на естественном языке), считает KPI и рекомендации, ' +
      'сохраняет автономную HTML-страницу с графиками и таблицами в папку reports ' +
      'и возвращает путь к файлу, KPI, рекомендации и данные запросов. ' +
      'Если для параметров есть утверждённый план в lock-файле, SQL собирается без LLM; ' +
      'иначе используется NL→SQL конвейер.',
    inputSchema: {
      id: z.string().describe('id сценария, например sales-review'),
      params: z
        .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
        .optional()
        .describe('Параметры сценария, например {"year": 2026}'),
    },
  },
  async ({ id, params }) => {
    try {
      const result = await runScenario({
        scenariosDir,
        reportsDir,
        id,
        params,
        pool,
        resolveQuestion: runtime.ask,
        getSemantic: runtime.getSemantic,
      });
      return ok(result);
    } catch (e) {
      return err(`Сценарий не выполнен: ${e.message}`);
    }
  },
);

await server.connect(new StdioServerTransport());
