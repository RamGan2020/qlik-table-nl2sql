// Сценарный eval: прогоняет утверждённые планы (lock-файл) и сверяет цифры
// с эталоном eval/scenarios/<id>.json. LLM не вызывается — проверяется именно
// воспроизводимость отчёта. Требует PostgreSQL и утверждённый lock-файл.
// Запуск: node test/scenario-eval.js

import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import pg from 'pg';

import { loadScenarioLock, runScenario } from '../src/scenarios.js';
import { createSemanticLoader } from '../src/semantic.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const scenariosDir = join(root, 'scenarios');
const evalFile = join(root, 'eval/scenarios/sales-review-2026.json');
const expected = JSON.parse(readFileSync(evalFile, 'utf8'));

const getSemantic = createSemanticLoader(
  join(root, 'src/models'),
  join(root, 'src/relationships.yaml'),
);

const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5433/qlik_table',
  max: 2,
  options: '-c default_transaction_read_only=on -c statement_timeout=15000',
});
pool.on('error', () => {});

let passed = 0;
const failures = [];
function check(name, cond, detail = '') {
  if (cond) {
    passed++;
    console.log(`PASS  ${name}`);
  } else {
    failures.push(name);
    console.log(`FAIL  ${name}${detail ? `\n      ${detail}` : ''}`);
  }
}

function matches(actual, want) {
  if (typeof want === 'number') {
    const a = Number(actual);
    return Number.isFinite(a) && Math.abs(a - want) <= (expected.tolerance ?? 0);
  }
  return String(actual) === String(want);
}

const reportsDir = mkdtempSync(join(tmpdir(), 'nl2sql-scenario-eval-'));
try {
  const lock = loadScenarioLock(scenariosDir, expected.scenario);
  check('lock-файл существует', Boolean(lock), `нет scenarios/${expected.scenario}.lock.yaml`);
  if (!lock) throw new Error('Сначала утвердите план: node scripts/run-scenario.js sales-review --approve-plan');

  const noLlm = async () => { throw new Error('LLM не должен вызываться в eval утверждённых планов'); };
  const result = await runScenario({
    scenariosDir,
    reportsDir,
    id: expected.scenario,
    params: expected.params,
    pool,
    resolveQuestion: noLlm,
    getSemantic,
  });

  for (const [qid, spec] of Object.entries(expected.queries)) {
    const actual = result.results[qid];
    check(`${qid}: результат есть`, Boolean(actual), qid);
    if (!actual) continue;
    check(`${qid}: строк ${spec.rowCount}`, actual.rows.length === spec.rowCount,
      `получено ${actual.rows.length}`);
    for (const [pos, rowSpec] of [['first', spec.first], ['last', spec.last]]) {
      if (!rowSpec) continue;
      const row = pos === 'first' ? actual.rows[0] : actual.rows[actual.rows.length - 1];
      for (const [field, want] of Object.entries(rowSpec)) {
        check(`${qid}.${pos}.${field} = ${want}`, matches(row?.[field], want),
          `получено ${row?.[field]}`);
      }
    }
  }

  check('все запросы из утверждённых планов',
    Object.values(result.queries).every((q) => q.source === 'approved-plan'),
    JSON.stringify(Object.fromEntries(Object.entries(result.queries).map(([k, q]) => [k, q.source]))));

  for (const [ruleId, anchors] of Object.entries(expected.recommendations ?? {})) {
    const group = result.recommendations.find((g) => g.id === ruleId);
    check(`рекомендация ${ruleId} есть`, Boolean(group), JSON.stringify(result.recommendations));
    if (!group) continue;
    const text = group.items.map((i) => i.text).join(' | ');
    for (const anchor of anchors) {
      check(`рекомендация ${ruleId}: "${anchor}"`, text.includes(anchor), text);
    }
  }

  check('HTML создан', existsSync(result.filePath) && result.htmlBytes > 5000,
    `${result.filePath} (${result.htmlBytes} байт)`);
  check('HTML: источник — lock',
    readFileSync(result.filePath, 'utf8').includes('утверждённый план из lock-файла'),
    result.filePath);
} finally {
  await pool.end().catch(() => {});
  rmSync(reportsDir, { recursive: true, force: true });
}

console.log(`\n${passed} проверок пройдено${failures.length ? `, ${failures.length} упало` : ''}.`);
if (failures.length) process.exitCode = 1;
