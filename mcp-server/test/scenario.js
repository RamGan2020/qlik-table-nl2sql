// Юнит-тест сценариев: YAML с вопросами на естественном языке, параметры,
// выполнение через подставной NL→SQL resolver, рекомендации и HTML-отчёт.
// Требует PostgreSQL (как compiler-тесты), LLM не нужен.
// Запуск: node test/scenario.js

import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import pg from 'pg';

import {
  listScenarios,
  loadScenarios,
  runScenario,
  generateScenarioPlans,
  saveApprovedPlans,
} from '../src/scenarios.js';
import { createSemanticLoader } from '../src/semantic.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const scenariosDir = join(root, 'scenarios');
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

// SQL для теста: в реальности его генерирует LLM+компилятор по question.
// Тест проверяет сценарный слой, не завися от качества LLM.
const SQL = {
  kpi: `WITH plan AS (
      SELECT sum(sp.plan_revenue) AS plan_rev FROM sales_plan sp
      WHERE sp.month >= DATE '2026-01-01' AND sp.month < DATE '2027-01-01'
    ), fact AS (
      SELECT sum(s.price) AS fact_rev, count(*) AS deals, avg(s.price) AS avg_check,
             avg(s.sale_date - u.listed_at) AS avg_days
      FROM sales s JOIN units u ON u.unit_id = s.unit_id
      WHERE s.sale_date >= DATE '2026-01-01' AND s.sale_date < DATE '2027-01-01'
    )
    SELECT round(coalesce(f.fact_rev,0)/1e6,1) AS revenue_mln,
           coalesce(f.deals,0) AS deals,
           round(coalesce(f.avg_check,0)/1e6,2) AS avg_check_mln,
           round(f.avg_days,1) AS avg_days,
           round(coalesce(p.plan_rev,0)/1e6,1) AS plan_mln,
           round(100*coalesce(f.fact_rev,0)/nullif(p.plan_rev,0),1) AS completion_pct
    FROM plan p CROSS JOIN fact f`,
  by_channel: `WITH plan AS (
      SELECT c.name AS channel, sum(sp.plan_revenue) AS plan_rev
      FROM sales_plan sp JOIN channels c ON c.channel_id = sp.channel_id
      WHERE sp.month >= DATE '2026-01-01' AND sp.month < DATE '2027-01-01'
      GROUP BY c.name
    ), fact AS (
      SELECT c.name AS channel, sum(s.price) AS revenue, count(*) AS deals,
             avg(s.sale_date - u.listed_at) AS avg_days,
             100.0*count(*) FILTER (WHERE s.mortgage)/nullif(count(*),0) AS mortgage_pct
      FROM sales s JOIN units u ON u.unit_id = s.unit_id
      JOIN channels c ON c.channel_id = s.channel_id
      WHERE s.sale_date >= DATE '2026-01-01' AND s.sale_date < DATE '2027-01-01'
      GROUP BY c.name
    )
    SELECT coalesce(f.channel,p.channel) AS channel,
           round(coalesce(f.revenue,0)/1e6,1) AS revenue_mln,
           coalesce(f.deals,0) AS deals,
           round(f.avg_days,1) AS avg_days,
           round(f.mortgage_pct,1) AS mortgage_pct,
           round(coalesce(p.plan_rev,0)/1e6,1) AS plan_mln,
           round(100*coalesce(f.revenue,0)/nullif(p.plan_rev,0),1) AS completion_pct
    FROM fact f FULL OUTER JOIN plan p ON p.channel = f.channel
    ORDER BY revenue_mln DESC`,
  monthly: `SELECT to_char(date_trunc('month', s.sale_date),'YYYY-MM') AS month,
                   round(sum(s.price)/1e6,1) AS revenue_mln, count(*) AS deals
            FROM sales s
            WHERE s.sale_date >= DATE '2026-01-01' AND s.sale_date < DATE '2027-01-01'
            GROUP BY 1 ORDER BY 1`,
  plan_fact: `WITH plan AS (
      SELECT o.name AS object, sum(sp.plan_revenue) AS plan_rev
      FROM sales_plan sp JOIN buildings b ON b.building_id = sp.building_id
      JOIN objects o ON o.object_id = b.object_id
      WHERE sp.month >= DATE '2026-01-01' AND sp.month < DATE '2027-01-01'
      GROUP BY o.name
    ), fact AS (
      SELECT o.name AS object, sum(s.price) AS fact_rev
      FROM sales s JOIN units u ON u.unit_id = s.unit_id
      JOIN buildings b ON b.building_id = u.building_id
      JOIN objects o ON o.object_id = b.object_id
      WHERE s.sale_date >= DATE '2026-01-01' AND s.sale_date < DATE '2027-01-01'
      GROUP BY o.name
    )
    SELECT coalesce(f.object,p.object) AS object,
           round(coalesce(p.plan_rev,0)/1e6,1) AS plan_mln,
           round(coalesce(f.fact_rev,0)/1e6,1) AS fact_mln,
           round(100*coalesce(f.fact_rev,0)/nullif(p.plan_rev,0),1) AS completion_pct
    FROM fact f FULL OUTER JOIN plan p ON p.object = f.object
    ORDER BY fact_mln DESC`,
  inventory: `WITH sold AS (
      SELECT o.name AS object, count(*) AS sold_90d
      FROM sales s JOIN units u ON u.unit_id = s.unit_id
      JOIN buildings b ON b.building_id = u.building_id
      JOIN objects o ON o.object_id = b.object_id
      WHERE s.sale_date >= current_date - 90 AND s.sale_date <= current_date
      GROUP BY o.name
    ), stock AS (
      SELECT o.name AS object, count(*) FILTER (WHERE u.status = 'available') AS available_units
      FROM units u JOIN buildings b ON b.building_id = u.building_id
      JOIN objects o ON o.object_id = b.object_id
      GROUP BY o.name
    )
    SELECT coalesce(st.object,sd.object) AS object,
           coalesce(st.available_units,0) AS available_units,
           coalesce(sd.sold_90d,0) AS sold_90d,
           round(coalesce(sd.sold_90d,0)::numeric/3,1) AS pace_per_month,
           round(coalesce(st.available_units,0)/nullif(coalesce(sd.sold_90d,0)::numeric/3,0),1) AS months_of_supply
    FROM stock st FULL OUTER JOIN sold sd ON sd.object = st.object
    ORDER BY months_of_supply DESC NULLS LAST`,
};

const stubResolver = async (question, query) => ({
  sql: SQL[query.id],
  plan: { stub: true },
  explanation: 'stub для теста',
  fromCache: false,
});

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
async function rejects(name, fn, fragment) {
  try {
    await fn();
    check(name, false, 'ожидался отказ');
  } catch (e) {
    check(name, e.message.includes(fragment), `ожидалось "${fragment}", получено: ${e.message}`);
  }
}

const dir = mkdtempSync(join(tmpdir(), 'nl2sql-scenario-'));
const mainDir = mkdtempSync(join(tmpdir(), 'nl2sql-scenario-main-'));
const planDir = mkdtempSync(join(tmpdir(), 'nl2sql-scenario-plan-'));
const badDir = mkdtempSync(join(tmpdir(), 'nl2sql-scenario-bad-'));
copyFileSync(join(scenariosDir, 'sales-review.yaml'), join(mainDir, 'sales-review.yaml'));

try {
  const list = listScenarios(mainDir);
  check('listScenarios: sales-review есть', list.some((s) => s.id === 'sales-review'), JSON.stringify(list));
  check('listScenarios: без lock lockedParams пуст',
    !list.find((s) => s.id === 'sales-review').lockedParams.length,
    JSON.stringify(list.find((s) => s.id === 'sales-review').lockedParams));

  const result = await runScenario({
    scenariosDir: mainDir,
    reportsDir: dir,
    id: 'sales-review',
    params: { year: 2026 },
    pool,
    resolveQuestion: stubResolver,
  });

  check('runScenario: 5 запросов выполнены', Object.keys(result.results).length === 5, Object.keys(result.results).join(','));
  check('runScenario: вопросы сохранены',
    Object.values(result.queries).every((q) => typeof q.question === 'string' && q.question.length > 10),
    JSON.stringify(Object.values(result.queries).map((q) => q.question)));
  check('runScenario: источник LLM', Object.values(result.queries).every((q) => q.source === 'llm'),
    JSON.stringify(Object.values(result.queries).map((q) => q.source)));
  check('runScenario: колонки из контракта',
    result.queries.by_channel.columns.join(',') === 'channel,revenue_mln,deals,avg_days,mortgage_pct,plan_mln,completion_pct',
    JSON.stringify(result.queries.by_channel.columns));
  check('runScenario: KPI 6 штук', result.kpis.length === 6, JSON.stringify(result.kpis));
  check('runScenario: выручка в KPI не пустая', result.kpis[0].value !== '—', JSON.stringify(result.kpis[0]));
  check('runScenario: есть рекомендации', result.recommendations.length > 0, JSON.stringify(result.recommendations));
  check('runScenario: рекомендация по плану',
    result.recommendations.some((g) => g.id === 'plan_gap' && g.items.some((i) => i.text.includes('Сайт застройщика'))),
    JSON.stringify(result.recommendations));
  check('runScenario: HTML-файл создан', existsSync(result.filePath) && result.htmlBytes > 5000,
    `path=${result.filePath} bytes=${result.htmlBytes}`);

  const html = readFileSync(result.filePath, 'utf8');
  check('HTML: doctype', html.startsWith('<!doctype html>'), html.slice(0, 80));
  check('HTML: заголовок сценария', html.includes('Обзор продаж и рекомендации'));
  check('HTML: SVG-графики', html.includes('<svg'));
  check('HTML: таблицы', html.includes('<table>'));
  check('HTML: рекомендации', html.includes('class="recommendations"') && html.includes('rec-title'));
  check('HTML: вопросы и SQL', html.includes('Вопросы сценария и SQL'));
  check('HTML: вопрос сценария', html.includes('За 2026 год одной строкой'));
  check('HTML: источник SQL', html.includes('SQL сгенерирован LLM по вопросу'));
  check('HTML: IR-план', html.includes('IR-план'));

  await rejects('неизвестный сценарий', () => runScenario({
    scenariosDir: mainDir, reportsDir: dir, id: 'no-such', params: {}, pool, resolveQuestion: stubResolver,
  }), 'Неизвестный сценарий');

  await rejects('год вне диапазона', () => runScenario({
    scenariosDir: mainDir, reportsDir: dir, id: 'sales-review', params: { year: 1990 }, pool, resolveQuestion: stubResolver,
  }), 'меньше минимума');

  const badColumnsResolver = async (question, query) => {
    if (query.id === 'kpi') {
      return {
        sql: SQL.kpi.replace('AS revenue_mln', 'AS revenue'),
        plan: { stub: true },
        explanation: 'stub с неверным алиасом',
        fromCache: false,
      };
    }
    return stubResolver(question, query);
  };
  await rejects('columns: несовпадение алиасов', () => runScenario({
    scenariosDir: mainDir, reportsDir: dir, id: 'sales-review', params: { year: 2026 },
    pool, resolveQuestion: badColumnsResolver,
  }), 'результат не соответствует columns');

  // Валидация YAML: SQL в сценарии запрещён, нужен question.
  writeFileSync(join(badDir, 'bad.yaml'), [
    'id: bad',
    'title: "Плохой сценарий"',
    'queries:',
    '  - id: q',
    '    sql: "SELECT 1 AS x"',
  ].join('\n'));
  await rejects('валидация: SQL вместо question запрещён', async () => loadScenarios(badDir), 'задайте "question"');

  // Валидация YAML: неизвестный query в графике.
  writeFileSync(join(badDir, 'bad.yaml'), [
    'id: bad',
    'title: "Плохой сценарий"',
    'queries:',
    '  - id: q',
    '    question: "Сколько сделок?"',
    'charts:',
    '  - title: "График"',
    '    query: missing',
    '    x: x',
    '    y: x',
  ].join('\n'));
  await rejects('валидация: неизвестный query в графике', async () => loadScenarios(badDir), 'неизвестный query');

  // Валидация YAML: columns с неверным алиасом.
  writeFileSync(join(badDir, 'bad.yaml'), [
    'id: bad',
    'title: "Плохой сценарий"',
    'queries:',
    '  - id: q',
    '    question: "Сколько сделок?"',
    '    columns:',
    '      "Deals Count": "число сделок"',
  ].join('\n'));
  await rejects('валидация: columns snake_case', async () => loadScenarios(badDir), 'snake_case');

  // columns можно задать и массивом имён.
  writeFileSync(join(badDir, 'bad.yaml'), [
    'id: bad',
    'title: "Плохой сценарий"',
    'queries:',
    '  - id: q',
    '    question: "Сколько сделок?"',
    '    columns:',
    '      - deals',
  ].join('\n'));
  check('валидация: columns массивом', loadScenarios(badDir).length === 1);

  // --- Утверждённые планы (lock-файл) ---
  writeFileSync(join(planDir, 'approved.yaml'), [
    'id: approved',
    'title: "Утверждённый план"',
    'params:',
    '  year:',
    '    type: integer',
    '    default: 2026',
    '    min: 2020',
    '    max: 2035',
    'queries:',
    '  - id: q',
    '    question: "Число сделок за {{year}} год"',
    '    columns:',
    '      deals: "число сделок"',
  ].join('\n'));

  const planResolver = async () => ({
    sql: 'SELECT 1 AS deals',
    plan: {
      from: 'sales',
      select: [{ ref: 'deals', alias: 'deals' }],
      where: [
        { ref: 'sale_date', op: '>=', value: '2026-01-01' },
        { ref: 'sale_date', op: '<', value: '2027-01-01' },
      ],
    },
    explanation: 'план для теста',
    fromCache: false,
  });

  const generated = await generateScenarioPlans({
    scenariosDir: planDir,
    id: 'approved',
    params: { year: 2026 },
    resolveQuestion: planResolver,
    getSemantic,
  });
  check('approved: план сгенерирован', Object.keys(generated.plans).length === 1, JSON.stringify(generated.plans));
  check('approved: отпечатки вопроса и семантики',
    Boolean(generated.questions.q) && Boolean(generated.semanticHash),
    JSON.stringify({ questions: generated.questions, semanticHash: generated.semanticHash }));

  const lockFile = saveApprovedPlans(planDir, 'approved', { year: 2026 }, generated.plans, {
    questions: generated.questions,
    semanticHash: generated.semanticHash,
  });
  check('approved: lock-файл создан', existsSync(lockFile), lockFile);

  const lockedList = listScenarios(planDir).find((s) => s.id === 'approved');
  check('approved: listScenarios показывает параметры lock',
    JSON.stringify(lockedList.lockedParams) === JSON.stringify([{ year: 2026 }]),
    JSON.stringify(lockedList.lockedParams));

  const noLlm = async () => { throw new Error('LLM не должен вызываться при утверждённом плане'); };
  const approvedRun = await runScenario({
    scenariosDir: planDir,
    reportsDir: dir,
    id: 'approved',
    params: { year: 2026 },
    pool,
    resolveQuestion: noLlm,
    getSemantic,
  });
  check('approved: выполнен без LLM',
    approvedRun.queries.q.source === 'approved-plan' && Number(approvedRun.results.q.rows[0].deals) > 0,
    JSON.stringify(approvedRun.queries.q));
  check('approved: есть дата утверждения', Boolean(approvedRun.queries.q.approvedAt), approvedRun.queries.q.approvedAt);
  check('approved: HTML помечен как lock',
    readFileSync(approvedRun.filePath, 'utf8').includes('утверждённый план из lock-файла'),
    approvedRun.filePath);

  // Дрейф вопроса: lock больше не подходит, запуск без LLM должен явно упасть.
  writeFileSync(join(planDir, 'approved.yaml'),
    readFileSync(join(planDir, 'approved.yaml'), 'utf8').replace('Число сделок', 'Количество сделок'));
  await rejects('approved: вопрос изменился после утверждения', () => runScenario({
    scenariosDir: planDir, reportsDir: dir, id: 'approved', params: { year: 2026 },
    pool, resolveQuestion: noLlm, getSemantic,
  }), 'вопрос или ожидаемые колонки изменились');

  check('сценарии: загрузка без ошибок', loadScenarios(scenariosDir).length >= 1);
} finally {
  await pool.end().catch(() => {});
  for (const d of [dir, mainDir, planDir, badDir]) rmSync(d, { recursive: true, force: true });
}

console.log(`\n${passed} проверок пройдено${failures.length ? `, ${failures.length} упало` : ''}.`);
if (failures.length) process.exitCode = 1;
