// CLI для запуска YAML-сценария из терминала.
// Пример:
//   node scripts/run-scenario.js sales-review --year 2026
//   node scripts/run-scenario.js sales-review --params '{"year":2026}' --json
// Требует PostgreSQL и .env с DATABASE_URL (или дефолтный localhost:5433).

import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import dotenv from 'dotenv';
import pg from 'pg';

import { loadScenarios, listScenarios, runScenario, generateScenarioPlans, saveApprovedPlans } from '../src/scenarios.js';
import { buildNlToSqlRuntime, loadConfig } from '../src/nl2sql.js';

const here = dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: join(here, '../.env'), quiet: true });
dotenv.config({ quiet: true });

const scenariosDir = join(here, '../scenarios');

function usage() {
  console.log(`Использование:
  node scripts/run-scenario.js <id> [--param value ...] [--params '<json>'] [--reports-dir <dir>] [--json]
  node scripts/run-scenario.js <id> [--param value ...] --dry-run
  node scripts/run-scenario.js <id> [--param value ...] --approve-plan

Режимы:
  (по умолчанию)   выполнить сценарий и сформировать HTML
  --dry-run        сгенерировать планы и показать SQL, ничего не выполнять
  --approve-plan   сгенерировать планы и сохранить их в scenarios/<id>.lock.yaml

Примеры:
  node scripts/run-scenario.js --list
  node scripts/run-scenario.js sales-review --year 2026
  node scripts/run-scenario.js sales-review --year 2026 --dry-run
  node scripts/run-scenario.js sales-review --year 2026 --approve-plan
  node scripts/run-scenario.js sales-review --year 2026 --json --reports-dir ./reports`);
}

function coerce(name, raw, scenario) {
  if (typeof raw !== 'string') return raw;
  const spec = scenario.params[name];
  if (!spec) return raw; // resolveParams даст понятную ошибку о неизвестном параметре
  if (spec.type === 'integer' || spec.type === 'number') return Number(raw);
  if (spec.type === 'boolean') return raw === 'true' || raw === '1';
  return raw;
}

const argv = process.argv.slice(2);
if (!argv.length || argv.includes('--help') || argv.includes('-h')) {
  usage();
  process.exit(argv.length ? 0 : 1);
}

const scenarios = loadScenarios(scenariosDir);
if (argv[0] === '--list') {
  for (const s of listScenarios(scenariosDir)) {
    const params = Object.entries(s.params)
      .map(([name, spec]) => `${name} (${spec.type}${spec.default !== undefined ? `, по умолчанию ${spec.default}` : ''})`)
      .join(', ');
    const locked = s.lockedParams.length
      ? ` · утверждено для ${s.lockedParams.map((p) => JSON.stringify(p)).join(', ')}`
      : '';
    console.log(`${s.id}\t${s.title}${params ? `\t[${params}]` : ''}${locked}`);
  }
  process.exit(0);
}

const id = argv[0];
const scenario = scenarios.find((s) => s.id === id);
if (!scenario) {
  console.error(`Неизвестный сценарий "${id}". Доступны: ${scenarios.map((s) => s.id).join(', ')}`);
  process.exit(1);
}

const flagParams = {};
let jsonParams = {};
let reportsDir = join(here, '../reports');
let asJson = false;
let dryRun = false;
let approvePlan = false;

for (let i = 1; i < argv.length; i++) {
  const arg = argv[i];
  if (arg === '--json') {
    asJson = true;
    continue;
  }
  if (arg === '--dry-run') {
    dryRun = true;
    continue;
  }
  if (arg === '--approve-plan') {
    approvePlan = true;
    continue;
  }
  if (arg === '--reports-dir') {
    reportsDir = argv[++i];
    if (!reportsDir) {
      console.error('--reports-dir требует путь');
      process.exit(1);
    }
    continue;
  }
  if (arg === '--params') {
    const raw = argv[++i];
    if (!raw) {
      console.error("--params требует JSON, например '{\"year\":2026}'");
      process.exit(1);
    }
    try {
      jsonParams = JSON.parse(raw);
    } catch (e) {
      console.error(`--params: некорректный JSON: ${e.message}`);
      process.exit(1);
    }
    continue;
  }
  const m = /^--([a-z][a-z0-9_-]*)(?:=(.*))?$/i.exec(arg);
  if (!m) {
    console.error(`Неизвестный аргумент "${arg}". См. --help.`);
    process.exit(1);
  }
  const name = m[1];
  let value = m[2];
  if (value === undefined) {
    value = argv[++i];
    if (value === undefined) {
      console.error(`Для --${name} нужно значение`);
      process.exit(1);
    }
  }
  flagParams[name] = coerce(name, value, scenario);
}

const params = { ...jsonParams, ...flagParams };
if (dryRun && approvePlan) {
  console.error('Выберите один режим: --dry-run или --approve-plan');
  process.exit(1);
}
const cfg = loadConfig();
const pool = new pg.Pool({
  connectionString: cfg.databaseUrl,
  max: 2,
  options: '-c default_transaction_read_only=on -c statement_timeout=15000',
});
pool.on('error', () => {});

try {
  const runtime = buildNlToSqlRuntime({ pool });
  await runtime.refreshSchema();

  if (dryRun || approvePlan) {
    const generated = await generateScenarioPlans({
      scenariosDir,
      id,
      params,
      resolveQuestion: runtime.ask,
      getSemantic: runtime.getSemantic,
    });

    if (approvePlan) {
      // Утверждаем только те планы, которые реально выполняются на текущей БД.
      for (const item of generated.items) {
        try {
          await pool.query(`SELECT * FROM (${item.sql}) AS scenario_check LIMIT 1`);
        } catch (e) {
          throw new Error(`План "${item.id}" не выполняется: ${e.message}`);
        }
      }
      const file = saveApprovedPlans(scenariosDir, id, params, generated.plans, {
        questions: generated.questions,
        semanticHash: generated.semanticHash,
      });
      if (asJson) {
        console.log(JSON.stringify({ ...generated, lockFile: file }, null, 2));
      } else {
        console.log(`Сценарий: ${generated.scenario.title} (${generated.scenario.id})`);
        console.log(`Параметры: ${JSON.stringify(generated.params)}`);
        console.log(`Утверждено планов: ${Object.keys(generated.plans).length}`);
        console.log(`Lock-файл: ${file}`);
        console.log('Следующий запуск с этими параметрами будет использовать утверждённые планы без LLM.');
      }
    } else if (asJson) {
      console.log(JSON.stringify(generated, null, 2));
    } else {
      console.log(`Сценарий: ${generated.scenario.title} (${generated.scenario.id})`);
      console.log(`Параметры: ${JSON.stringify(generated.params)}`);
      for (const item of generated.items) {
        console.log('');
        console.log(`[${item.id}] ${item.question}`);
        console.log(`SQL: ${item.sql}`);
      }
    }
  } else {
    const result = await runScenario({
      scenariosDir,
      reportsDir,
      id,
      params,
      pool,
      resolveQuestion: runtime.ask,
      getSemantic: runtime.getSemantic,
    });

    if (asJson) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`Сценарий: ${result.scenario.title} (${result.scenario.id})`);
      console.log(`Параметры: ${JSON.stringify(result.params)}`);
      console.log(`HTML: ${result.filePath} (${result.htmlBytes} байт)`);
      console.log(`Ссылка: file:///${result.filePath.replace(/\\/g, '/')}`);
      console.log('');
      console.log('KPI:');
      for (const k of result.kpis) console.log(`  ${k.label}: ${k.value}`);
      if (result.recommendations.length) {
        console.log('');
        console.log('Рекомендации:');
        for (const g of result.recommendations) {
          console.log(`  [${g.severity}] ${g.title}`);
          for (const item of g.items) console.log(`    - ${item.text}`);
        }
      } else {
        console.log('');
        console.log('Рекомендации: критических отклонений не найдено.');
      }
    }
  }
} catch (e) {
  console.error(`Сценарий не выполнен: ${e.message}`);
  process.exitCode = 1;
} finally {
  await pool.end().catch(() => {});
}
