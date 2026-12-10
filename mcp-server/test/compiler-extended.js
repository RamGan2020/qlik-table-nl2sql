// Юнит-тест расширенных возможностей компилятора:
// - фильтры like/ilike, not_in, between, OR-группы (any), относительные периоды;
// - distinct, order_by nulls, функции expr;
// - v2: квалифицированные колонки в join.on;
// - синтетические схемы: left join, составной ключ, альтернативный безопасный путь,
//   неоднозначные параллельные связи, latest_snapshot с partition_by.
// Запуск: node test/compiler-extended.js

import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import pg from 'pg';

import { createSemanticLoader } from '../src/semantic.js';
import { compilePlan } from '../src/compiler.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const semantic = createSemanticLoader(
  join(root, 'src', 'models'),
  join(root, 'src', 'relationships.yaml'),
)();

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

function compiles(name, sem, plan, contains = []) {
  try {
    const sql = compilePlan(plan, sem);
    const again = compilePlan(plan, sem);
    check(`${name}: компилируется`, true);
    check(`${name}: детерминизм`, sql === again, `первый: ${sql}\n      второй: ${again}`);
    const low = sql.toLowerCase();
    const missing = contains.filter((s) => !low.includes(s.toLowerCase()));
    check(`${name}: содержит ${JSON.stringify(contains)}`, !missing.length, `нет: ${missing.join(', ')}\n      SQL: ${sql}`);
    return sql;
  } catch (e) {
    check(`${name}: компилируется`, false, e.message);
    return null;
  }
}

function refused(name, sem, plan, fragment) {
  try {
    compilePlan(plan, sem);
    check(`${name}: отказ`, false, 'ожидался отказ, план скомпилировался');
  } catch (e) {
    check(`${name}: отказ`, e.message.includes(fragment), `ожидалось "${fragment}", получено: ${e.message}`);
  }
}

async function executes(name, sql, minRows = 1) {
  try {
    const { rows } = await pool.query(sql);
    check(`${name}: выполняется на БД`, rows.length >= minRows, `строк: ${rows.length} < ${minRows}\n      SQL: ${sql}`);
    return rows;
  } catch (e) {
    check(`${name}: выполняется на БД`, false, `${e.message}\n      SQL: ${sql}`);
    return null;
  }
}

// ---------- реальная семантика: фильтры и оформление ----------

{
  const sql = compiles('like по каналу', semantic, {
    from: 'sales',
    select: [{ ref: 'channel', alias: 'channel' }, { ref: 'deals', alias: 'deals' }],
    where: [{ ref: 'channel', op: 'like', value: 'Сайт%' }],
  }, ['LIKE', "Сайт%"]);
  if (sql) await executes('like по каналу', sql);
}

{
  const sql = compiles('not_in + between', semantic, {
    from: 'sales',
    select: [{ ref: 'deals', alias: 'deals' }],
    where: [
      { ref: 'contract', op: 'not_in', value: ['ДДУ'] },
      { ref: 'sale_date', op: 'between', value: ['2026-01-01', '2027-01-01'] },
    ],
  }, ['NOT IN', 'BETWEEN']);
  if (sql) await executes('not_in + between', sql, 0);
}

{
  const sql = compiles('OR-группа по контракту', semantic, {
    from: 'sales',
    select: [{ ref: 'deals', alias: 'deals' }],
    where: [{
      any: [
        { ref: 'contract', op: '=', value: 'ДДУ' },
        { ref: 'contract', op: '=', value: 'Рассрочка' },
      ],
    }],
  }, [' OR ']);
  if (sql) await executes('OR-группа по контракту', sql);
}

{
  const sql = compiles('OR-группа через between (непрерывные годы)', semantic, {
    from: 'sales',
    select: [{ ref: 'deals', alias: 'deals' }],
    where: [{
      any: [
        { ref: 'sale_date', op: 'between', value: ['2024-01-01', '2025-01-01'] },
        { ref: 'sale_date', op: 'between', value: ['2026-01-01', '2027-01-01'] },
      ],
    }],
  }, [' OR ', 'BETWEEN']);
  if (sql) await executes('OR-группа через between', sql, 0);
}

{
  const sql = compiles('OR из AND (полуоткрытые диапазоны)', semantic, {
    from: 'sales',
    select: [{ ref: 'deals', alias: 'deals' }],
    where: [{
      any: [
        { all: [
          { ref: 'sale_date', op: '>=', value: '2024-01-01' },
          { ref: 'sale_date', op: '<', value: '2025-01-01' },
        ] },
        { all: [
          { ref: 'sale_date', op: '>=', value: '2026-01-01' },
          { ref: 'sale_date', op: '<', value: '2027-01-01' },
        ] },
      ],
    }],
  }, [' OR ', ' AND ']);
  if (sql) await executes('OR из AND', sql, 0);
}

{
  const sql = compiles('относительный период', semantic, {
    from: 'sales',
    select: [{ ref: 'deals', alias: 'deals' }],
    where: [
      { ref: 'sale_date', op: '>=', value: { period: 'start_of_year' } },
      { ref: 'sale_date', op: '<', value: { period: 'tomorrow' } },
    ],
  }, ['CURRENT_DATE']);
  if (sql) await executes('относительный период', sql, 0);
}

{
  const sql = compiles('именованный период last_90_days', semantic, {
    from: 'sales',
    select: [{ ref: 'deals', alias: 'deals' }],
    where: [{ ref: 'sale_date', op: '>=', value: { period: 'last_90_days' } }],
  }, ['CURRENT_DATE - 90']);
  if (sql) await executes('именованный период last_90_days', sql, 0);
}

{
  const sql = compiles('distinct по справочнику', semantic, {
    from: 'channels',
    select: [{ ref: 'name', alias: 'channel' }],
    distinct: true,
  }, ['SELECT DISTINCT']);
  if (sql) {
    const rows = await executes('distinct по справочнику', sql, 1);
    const names = (rows ?? []).map((r) => r.channel);
    check('distinct: строки уникальны', new Set(names).size === names.length, JSON.stringify(names));
  }
}

{
  const sql = compiles('order_by nulls last', semantic, {
    from: 'sales',
    select: [{ ref: 'channel', alias: 'channel' }, { ref: 'revenue', alias: 'revenue' }],
    order_by: [{ alias: 'revenue', dir: 'desc', nulls: 'last' }],
  }, ['NULLS LAST']);
  if (sql) await executes('order_by nulls last', sql);
}

{
  const sql = compiles('функции expr', semantic, {
    from: 'sales',
    select: [{
      expr: { fn: 'round', args: [{ fn: 'greatest', args: [{ ref: 'revenue' }, 0] }, 0] },
      alias: 'rev_positive',
    }],
  }, ['GREATEST', 'ROUND']);
  if (sql) await executes('функции expr', sql);
}

// ---------- v2: квалифицированный join.on ----------

{
  const plan = {
    with: [
      { name: 'objs', from: 'objects', select: [{ ref: 'name', alias: 'object' }] },
      { name: 'plan', from: 'sales_plan',
        select: [{ ref: 'object', alias: 'object' }, { ref: 'planned_revenue', alias: 'plan_rev' }],
        where: [{ ref: 'month', op: '>=', value: '2026-01-01' }, { ref: 'month', op: '<', value: '2027-01-01' }],
        group_by: ['object'] },
      { name: 'fact', from: 'sales',
        select: [{ ref: 'object', alias: 'object' }, { ref: 'revenue', alias: 'fact_rev' }],
        where: [{ ref: 'sale_date', op: '>=', value: '2026-01-01' }, { ref: 'sale_date', op: '<', value: '2027-01-01' }],
        group_by: ['object'] },
    ],
    join: [
      { cte: 'objs' },
      { cte: 'plan', type: 'left', on: [['objs.object', 'plan.object']] },
      { cte: 'fact', type: 'left', on: [['objs.object', 'fact.object']] },
    ],
    select: [
      { cte: 'objs', col: 'object', alias: 'object' },
      { cte: 'plan', col: 'plan_rev', alias: 'plan_rev' },
      { cte: 'fact', col: 'fact_rev', alias: 'fact_rev' },
    ],
  };
  const sql = compiles('v2 квалифицированный on', semantic, plan, [
    'objs.object = plan.object', 'objs.object = fact.object',
  ]);
  if (sql) await executes('v2 квалифицированный on', sql);
}

// ---------- валидация ----------

{
  const sql = compiles('group_by по алиасу', semantic, {
    from: 'construction_progress',
    select: [
      { ref: 'building_full', alias: 'building' },
      { ref: 'construction_costs', alias: 'cost' },
      { ref: 'planned_construction_costs', alias: 'plan_cost' },
    ],
    where: [{ ref: 'month', op: '>=', value: '2026-01-01' }, { ref: 'month', op: '<', value: '2027-01-01' }],
    group_by: ['building'],
  }, ['GROUP BY']);
  if (sql) await executes('group_by по алиасу', sql);
}

refused('group_by по алиасу не покрывает все измерения', semantic, {
  from: 'sales',
  select: [
    { ref: 'channel', alias: 'ch' },
    { ref: 'month', alias: 'm' },
    { ref: 'deals', alias: 'deals' },
  ],
  group_by: ['ch'],
}, 'не перечислены');

refused('group_by не покрывает измерения select', semantic, {
  from: 'sales',
  select: [
    { ref: 'channel', alias: 'channel' },
    { ref: 'month', alias: 'month' },
    { ref: 'deals', alias: 'deals' },
  ],
  group_by: ['channel'],
}, 'не перечислены');

refused('неизвестный период', semantic, {
  from: 'sales',
  select: [{ ref: 'deals', alias: 'deals' }],
  where: [{ ref: 'sale_date', op: '>=', value: { period: 'last_2_weeks' } }],
}, 'неизвестный период');

refused('like по числовому измерению', semantic, {
  from: 'sales',
  select: [{ ref: 'deals', alias: 'deals' }],
  where: [{ ref: 'sale_date', op: 'like', value: '2026%' }],
}, 'строковых');

refused('having без group_by', semantic, {
  with: [
    { name: 'a', from: 'sales', select: [{ ref: 'deals', alias: 'deals' }] },
    { name: 'b', from: 'channels', select: [{ ref: 'name', alias: 'name' }] },
  ],
  join: [{ cte: 'a' }, { cte: 'b', type: 'cross' }],
  select: [{ cte: 'a', col: 'deals', alias: 'deals' }],
  having: [{ ref: 'deals', op: '>', value: 0 }],
}, 'having без group_by');

// ---------- синтетические схемы ----------

const ordersModel = {
  name: 'orders',
  label: 'Заказы',
  physical: { table: 'orders', primary_key: 'order_id', alias: 'o' },
  dimensions: [
    { name: 'customer', label: 'Клиент', type: 'string', sql: 'customers.name', requires_join: ['customers'] },
  ],
  measures: [{ name: 'orders_count', label: 'Заказы', type: 'simple', sql: 'COUNT(*)' }],
};
const customersModel = {
  name: 'customers',
  label: 'Клиенты',
  physical: { table: 'customers', primary_key: 'customer_id', alias: 'c' },
  dimensions: [{ name: 'name', label: 'Имя', type: 'string' }],
  measures: [],
};

// left join по связи
{
  const sem = {
    models: [ordersModel, customersModel],
    relationships: [{
      from: 'orders.customer_id', to: 'customers.customer_id',
      type: 'many_to_one', join: 'left', label: 'Клиент заказа',
    }],
  };
  compiles('left join по связи', sem, {
    from: 'orders',
    select: [{ ref: 'customer', alias: 'customer' }, { ref: 'orders_count', alias: 'cnt' }],
  }, ['LEFT JOIN customers AS c ON o.customer_id = c.customer_id']);
}

// составной ключ
{
  const linesModel = {
    name: 'lines',
    label: 'Строки заказа',
    physical: { table: 'lines', primary_key: 'line_id', alias: 'l' },
    dimensions: [
      { name: 'order_status', label: 'Статус заказа', type: 'string', sql: 'orders.status', requires_join: ['orders'] },
    ],
    measures: [{ name: 'lines_count', label: 'Строки', type: 'simple', sql: 'COUNT(*)' }],
  };
  const orders2 = {
    name: 'orders',
    label: 'Заказы',
    physical: { table: 'orders', primary_key: 'order_id', alias: 'o' },
    dimensions: [
      { name: 'status', label: 'Статус', type: 'string' },
      { name: 'region', label: 'Регион', type: 'string' },
    ],
    measures: [],
  };
  const sem = {
    models: [linesModel, orders2],
    relationships: [{
      on: [
        ['lines.order_id', 'orders.order_id'],
        ['lines.region', 'orders.region'],
      ],
      type: 'many_to_one',
      label: 'Составной ключ',
    }],
  };
  compiles('составной ключ', sem, {
    from: 'lines',
    select: [{ ref: 'order_status', alias: 'status' }, { ref: 'lines_count', alias: 'cnt' }],
  }, ['ON l.order_id = o.order_id AND l.region = o.region']);
}

// альтернативный безопасный путь: короткий — fanout, длинный — безопасный
{
  const mk = (name, table, alias, dims = [], measures = []) => ({
    name, label: name, physical: { table, primary_key: `${table}_id`, alias }, dimensions: dims, measures,
  });
  const sem = {
    models: [
      mk('a', 'a', 'a', [
        { name: 'c_name', label: 'C', type: 'string', sql: 'c.name', requires_join: ['c'] },
        { name: 'd_x', label: 'D', type: 'string', sql: 'd.x', requires_join: ['d'] },
      ], [{ name: 'cnt', label: 'cnt', type: 'simple', sql: 'COUNT(*)' }]),
      mk('b', 'b', 'b'),
      mk('c', 'c', 'c', [{ name: 'name', label: 'name', type: 'string' }]),
      mk('d', 'd', 'd', [{ name: 'x', label: 'x', type: 'string' }]),
    ],
    relationships: [
      { from: 'a.b_id', to: 'b.b_id', type: 'many_to_one' },
      { from: 'b.c_id', to: 'c.c_id', type: 'many_to_one' },
      { from: 'a.d_id', to: 'd.d_id', type: 'one_to_many' }, // fanout
      { from: 'd.c_id', to: 'c.d_id', type: 'many_to_one' },
    ],
  };
  const sql = compiles('альтернативный безопасный путь', sem, {
    from: 'a',
    select: [{ ref: 'c_name', alias: 'c_name' }, { ref: 'cnt', alias: 'cnt' }],
  }, ['JOIN b AS b ON a.b_id = b.b_id', 'JOIN c AS c ON b.c_id = c.c_id']);
  if (sql) check('альтернативный путь: fanout-таблица d не подключена', !/\bJOIN d AS d\b/.test(sql), sql);
  refused('только fanout-путь', sem, {
    from: 'a',
    select: [{ ref: 'd_x', alias: 'd_x' }, { ref: 'cnt', alias: 'cnt' }],
  }, 'умножит строки');
}

// неоднозначные параллельные связи
{
  const sem = {
    models: [
      {
        name: 'a', label: 'a', physical: { table: 'a', primary_key: 'a_id', alias: 'a' },
        dimensions: [{ name: 'u_name', label: 'u', type: 'string', sql: 'u.name', requires_join: ['u'] }],
        measures: [{ name: 'cnt', label: 'cnt', type: 'simple', sql: 'COUNT(*)' }],
      },
      { name: 'u', label: 'u', physical: { table: 'u', primary_key: 'u_id', alias: 'u' }, dimensions: [{ name: 'name', label: 'name', type: 'string' }], measures: [] },
    ],
    relationships: [
      { from: 'a.creator_id', to: 'u.u_id', type: 'many_to_one', label: 'создатель' },
      { from: 'a.owner_id', to: 'u.u_id', type: 'many_to_one', label: 'владелец' },
    ],
  };
  refused('параллельные разные связи', sem, {
    from: 'a',
    select: [{ ref: 'u_name', alias: 'u_name' }, { ref: 'cnt', alias: 'cnt' }],
  }, 'несколько разных связей');
}

// latest_snapshot с partition_by
{
  const sem = {
    models: [{
      name: 'snap', label: 'snap', physical: { table: 'snap', primary_key: 'id', alias: 'sn' },
      dimensions: [
        { name: 'region', label: 'Регион', type: 'string' },
        { name: 'entity_id', label: 'Сущность', type: 'integer' },
        { name: 'month', label: 'Месяц', type: 'date' },
      ],
      measures: [{
        name: 'val', label: 'Значение', type: 'latest_snapshot',
        sql: 'snap.value', snapshot_key: 'snap.entity_id',
        partition_by: ['region'], order_by: 'snap.month DESC',
      }],
    }],
    relationships: [],
  };
  compiles('latest_snapshot partition_by', sem, {
    from: 'snap',
    select: [{ ref: 'region', alias: 'region' }, { ref: 'val', alias: 'val' }],
  }, [
    'DISTINCT ON (sn.region, sn.entity_id)',
    'ORDER BY sn.region ASC, sn.entity_id ASC, sn.month DESC',
  ]);
}

// несколько срезов с разными ключами — отказ
{
  const sem = {
    models: [{
      name: 'snap', label: 'snap', physical: { table: 'snap', primary_key: 'id', alias: 'sn' },
      dimensions: [{ name: 'entity_id', label: 'e', type: 'integer' }, { name: 'month', label: 'm', type: 'date' }],
      measures: [
        { name: 'v1', label: 'v1', type: 'latest_snapshot', sql: 'snap.v1', snapshot_key: 'snap.entity_id', order_by: 'snap.month DESC' },
        { name: 'v2', label: 'v2', type: 'latest_snapshot', sql: 'snap.v2', snapshot_key: 'snap.month', order_by: 'snap.month DESC' },
      ],
    }],
    relationships: [],
  };
  refused('срезы с разными snapshot_key', sem, {
    from: 'snap',
    select: [{ ref: 'v1', alias: 'v1' }, { ref: 'v2', alias: 'v2' }],
  }, 'разными snapshot_key');
}

// ---------- оконный агрегат во внешнем select без group_by ----------

{
  const plan = {
    with: [{
      name: 'agg',
      from: 'sales',
      select: [
        { ref: 'object', alias: 'object' },
        { ref: 'channel', alias: 'channel' },
        { ref: 'deals', alias: 'deals' },
      ],
      where: [
        { ref: 'sale_date', op: '>=', value: '2026-01-01' },
        { ref: 'sale_date', op: '<', value: '2027-01-01' },
      ],
      group_by: ['object', 'channel'],
    }],
    select: [
      { cte: 'agg', col: 'object', alias: 'object' },
      { cte: 'agg', col: 'channel', alias: 'channel' },
      { cte: 'agg', col: 'deals', alias: 'deals' },
      {
        expr: {
          op: '*',
          a: 100,
          b: {
            op: '/',
            a: { cte: 'agg', col: 'deals' },
            b: {
              fn: 'sum',
              args: [{ cte: 'agg', col: 'deals' }],
              over: { partition_by: [{ cte: 'agg', col: 'object' }] },
            },
          },
        },
        alias: 'channel_share_pct',
        round: 1,
      },
      {
        expr: {
          fn: 'rank',
          over: {
            partition_by: [{ cte: 'agg', col: 'object' }],
            order_by: [{ expr: { cte: 'agg', col: 'deals' }, dir: 'desc' }],
          },
        },
        alias: 'rank_in_object',
      },
    ],
    order_by: [{ alias: 'object', dir: 'asc' }, { alias: 'rank_in_object', dir: 'asc' }],
  };
  const sql = compiles('оконный агрегат без group_by', semantic, plan, [
    'SUM(agg.deals) OVER (PARTITION BY agg.object)',
    'RANK() OVER',
  ]);
  if (sql) {
    const outer = sql.slice(sql.indexOf('FROM agg'));
    check('оконный агрегат: внешний без GROUP BY', !/GROUP BY/.test(outer), sql);
    await executes('оконный агрегат без group_by', sql);
  }
}

// ---------- CTE с именем физической таблицы ----------

{
  const plan = {
    with: [
      { name: 'channels', from: 'channels', select: [{ ref: 'name', alias: 'channel' }] },
      { name: 'fact', from: 'sales',
        select: [{ ref: 'channel', alias: 'channel' }, { ref: 'revenue', alias: 'rev' }],
        where: [{ ref: 'sale_date', op: '>=', value: '2026-01-01' }, { ref: 'sale_date', op: '<', value: '2027-01-01' }],
        group_by: ['channel'] },
    ],
    join: [{ cte: 'channels' }, { cte: 'fact', type: 'left', on: [['channel', 'channel']] }],
    select: [
      { cte: 'channels', col: 'channel', alias: 'channel' },
      { cte: 'fact', col: 'rev', alias: 'rev' },
    ],
  };
  const sql = compiles('CTE с именем таблицы', semantic, plan, ['FROM public."channels"']);
  if (sql) await executes('CTE с именем таблицы', sql);
}

// ---------- v1 having ----------

{
  const sql = compiles('v1 having по мере', semantic, {
    from: 'sales',
    select: [{ ref: 'channel', alias: 'channel' }, { ref: 'revenue', alias: 'revenue' }],
    having: [{ ref: 'revenue', op: '>', value: 0 }],
  }, ['HAVING']);
  if (sql) await executes('v1 having по мере', sql);
}

// ---------- один подплан без join ----------

{
  const plan = {
    with: [{
      name: 'f',
      from: 'sales',
      select: [{ ref: 'deals', alias: 'deals' }],
      where: [{ ref: 'sale_date', op: '>=', value: '2026-01-01' }, { ref: 'sale_date', op: '<', value: '2027-01-01' }],
    }],
    select: [{ cte: 'f', col: 'deals', alias: 'deals' }],
  };
  const sql = compiles('один подплан без join', semantic, plan, ['WITH f AS']);
  if (sql) await executes('один подплан без join', sql);
}

// ---------- latest_snapshot в подплане ----------

{
  const plan = {
    with: [
      { name: 'snap', from: 'construction_progress', select: [
        { ref: 'building', alias: 'building' },
        { ref: 'readiness_pct', alias: 'readiness' },
      ] },
      { name: 'bld', from: 'buildings', select: [{ ref: 'name', alias: 'building' }] },
    ],
    join: [{ cte: 'snap' }, { cte: 'bld', type: 'left', on: [['building', 'building']] }],
    select: [
      { cte: 'snap', col: 'building', alias: 'building' },
      { cte: 'snap', col: 'readiness', alias: 'readiness' },
    ],
    order_by: [{ alias: 'building', dir: 'asc' }],
  };
  const sql = compiles('latest_snapshot в подплане', semantic, plan, ['DISTINCT ON (p.building_id)']);
  if (sql) await executes('latest_snapshot в подплане', sql);
}

// ---------- время продажи (listed_at) ----------

{
  const sql = compiles('среднее время продажи по объектам', semantic, {
    from: 'sales',
    select: [
      { ref: 'object', alias: 'object' },
      { ref: 'avg_days_to_sale', alias: 'avg_days' },
    ],
    where: [
      { ref: 'sale_date', op: '>=', value: '2026-01-01' },
      { ref: 'sale_date', op: '<', value: '2027-01-01' },
    ],
    order_by: [{ alias: 'object', dir: 'asc' }],
  }, ['AVG(s.sale_date - u.listed_at)']);
  if (sql) await executes('среднее время продажи по объектам', sql);
}

// ---------- деление: numeric, а не целочисленное ----------

{
  const plan = {
    from: 'sales',
    select: [{ expr: { op: '/', a: { ref: 'deals' }, b: 3 }, alias: 'rate', round: 2 }],
    where: [
      { ref: 'sale_date', op: '>=', value: '2026-01-01' },
      { ref: 'sale_date', op: '<', value: '2027-01-01' },
    ],
  };
  const sql = compiles('деление numeric', semantic, plan, []);
  if (sql) {
    check('деление: numeric-приведение', /numeric|decimal/i.test(sql), sql);
    const rows = await executes('деление numeric', sql);
    if (rows) check('деление: не целочисленное', !Number.isInteger(Number(rows[0].rate)), String(rows[0].rate));
  }
}

// ---------- rooms_label ----------

{
  const sql = compiles('тип квартиры текстом', semantic, {
    from: 'sales',
    select: [
      { ref: 'object', alias: 'object' },
      { ref: 'rooms_label', alias: 'rooms_label' },
      { ref: 'deals', alias: 'deals' },
    ],
    where: [
      { ref: 'sale_date', op: '>=', value: '2026-01-01' },
      { ref: 'sale_date', op: '<', value: '2027-01-01' },
    ],
    group_by: ['object', 'rooms_label'],
    order_by: [{ alias: 'object', dir: 'asc' }, { alias: 'rooms_label', dir: 'asc' }],
  }, ['CASE']);
  if (sql) {
    const rows = await executes('тип квартиры текстом', sql);
    if (rows) {
      check('rooms_label: текстовые значения',
        rows.every((r) => ['Студия', '1к', '2к', '3к'].includes(r.rooms_label)),
        JSON.stringify(rows.slice(0, 3)));
    }
  }
}

// ---------- арифметика периодов ----------

{
  const sql = compiles('смещение периода', semantic, {
    from: 'sales',
    select: [{ ref: 'deals', alias: 'deals' }],
    where: [
      { ref: 'sale_date', op: '>=', value: { period: 'start_of_year-1y' } },
      { ref: 'sale_date', op: '<', value: { period: 'today-90d' } },
    ],
  }, ['INTERVAL']);
  if (sql) await executes('смещение периода', sql, 0);
}

// ---------- агрегаты, HAVING и внешний group_by v2 ----------

{
  const plan = {
    with: [
      { name: 'plan', from: 'sales_plan',
        select: [{ ref: 'object', alias: 'object' }, { ref: 'planned_revenue', alias: 'plan_rev' }],
        where: [{ ref: 'month', op: '>=', value: '2026-01-01' }, { ref: 'month', op: '<', value: '2027-01-01' }],
        group_by: ['object'] },
      { name: 'fact', from: 'sales',
        select: [{ ref: 'object', alias: 'object' }, { ref: 'revenue', alias: 'fact_rev' }],
        where: [{ ref: 'sale_date', op: '>=', value: '2026-01-01' }, { ref: 'sale_date', op: '<', value: '2027-01-01' }],
        group_by: ['object'] },
    ],
    join: [{ cte: 'plan' }, { cte: 'fact', type: 'left', on: [['object', 'object']] }],
    select: [
      { cte: 'plan', col: 'object', alias: 'object' },
      { expr: { fn: 'sum', args: [{ cte: 'fact', col: 'fact_rev' }] }, alias: 'total_fact' },
      { expr: { fn: 'sum', args: [{ cte: 'plan', col: 'plan_rev' }] }, alias: 'total_plan' },
    ],
    group_by: ['object'],
    having: [{ ref: 'total_fact', op: '>', value: 0 }],
    order_by: [{ alias: 'total_fact', dir: 'desc' }],
  };
  const sql = compiles('v2 агрегаты + group_by + having', semantic, plan,
    ['GROUP BY plan.object', 'HAVING', 'SUM(fact.fact_rev)']);
  if (sql) await executes('v2 агрегаты + group_by + having', sql);
}

// ---------- перцентиль в expr ----------

{
  const sql = compiles('медиана площади', semantic, {
    from: 'units',
    select: [{ expr: { fn: 'percentile_cont', args: [0.5, { ref: 'area' }] }, alias: 'median_area', round: 1 }],
  }, ['PERCENTILE_CONT', 'WITHIN GROUP']);
  if (sql) await executes('медиана площади', sql);
}

// ---------- оконная функция ----------

{
  const sql = compiles('rank каналов по выручке', semantic, {
    from: 'sales',
    select: [
      { ref: 'channel', alias: 'channel' },
      { ref: 'revenue', alias: 'revenue' },
      { expr: { fn: 'rank', over: { order_by: [{ expr: { ref: 'revenue' }, dir: 'desc' }] } }, alias: 'rn' },
    ],
    where: [{ ref: 'sale_date', op: '>=', value: '2026-01-01' }, { ref: 'sale_date', op: '<', value: '2027-01-01' }],
  }, ['RANK() OVER', 'ORDER BY SUM']);
  if (sql) {
    const rows = await executes('rank каналов по выручке', sql);
    if (rows) check('rank: первый ранг = 1', Number(rows[0].rn) === 1, JSON.stringify(rows[0]));
  }
}

// ---------- UNION ----------

{
  const plan = {
    union: {
      op: 'union_all',
      branches: [
        { from: 'sales',
          select: [{ ref: 'channel', alias: 'channel' }, { ref: 'revenue', alias: 'revenue' }],
          where: [{ ref: 'sale_date', op: '>=', value: '2024-01-01' }, { ref: 'sale_date', op: '<', value: '2025-01-01' }],
          group_by: ['channel'] },
        { from: 'sales',
          select: [{ ref: 'channel', alias: 'channel' }, { ref: 'revenue', alias: 'revenue' }],
          where: [{ ref: 'sale_date', op: '>=', value: '2026-01-01' }, { ref: 'sale_date', op: '<', value: '2027-01-01' }],
          group_by: ['channel'] },
      ],
    },
    order_by: [{ alias: 'revenue', dir: 'desc' }],
    limit: 10,
  };
  const sql = compiles('union_all по годам', semantic, plan, ['UNION ALL']);
  if (sql) await executes('union_all по годам', sql);
}

{
  const plan = {
    union: {
      op: 'union_all',
      branches: [
        { from: 'sales',
          select: [{ expr: 2024, alias: 'year' }, { ref: 'channel', alias: 'channel' }, { ref: 'deals', alias: 'deals' }],
          where: [{ ref: 'sale_date', op: '>=', value: '2024-01-01' }, { ref: 'sale_date', op: '<', value: '2025-01-01' }],
          group_by: ['channel'] },
        { from: 'sales',
          select: [{ expr: 2026, alias: 'year' }, { ref: 'channel', alias: 'channel' }, { ref: 'deals', alias: 'deals' }],
          where: [{ ref: 'sale_date', op: '>=', value: '2026-01-01' }, { ref: 'sale_date', op: '<', value: '2027-01-01' }],
          group_by: ['channel'] },
      ],
    },
    order_by: [{ alias: 'year', dir: 'asc' }, { alias: 'deals', dir: 'desc' }],
  };
  const sql = compiles('union с константным годом', semantic, plan, ['UNION ALL', '2024 AS year']);
  if (sql) await executes('union с константным годом', sql);
}

refused('union: разные наборы колонок', semantic, {
  union: {
    branches: [
      { from: 'sales', select: [{ ref: 'channel', alias: 'channel' }] },
      { from: 'sales', select: [{ ref: 'contract', alias: 'contract' }] },
    ],
  },
}, 'не совпадают');

// ---------- роли / self-join ----------

{
  const employees = {
    name: 'employees',
    label: 'Сотрудники',
    physical: { table: 'employees', primary_key: 'employee_id', alias: 'e' },
    dimensions: [
      { name: 'name', label: 'Имя', type: 'string' },
      { name: 'manager_name', label: 'Руководитель', type: 'string', sql: 'employees.name', requires_join: ['employees@manager'] },
    ],
    measures: [{ name: 'cnt', label: 'Число', type: 'simple', sql: 'COUNT(*)' }],
  };
  const sem = {
    models: [employees],
    relationships: [{
      id: 'manager',
      from: 'employees.manager_id', to: 'employees.employee_id',
      type: 'many_to_one', label: 'Руководитель',
    }],
  };
  compiles('self-join по роли', sem, {
    from: 'employees',
    select: [
      { ref: 'name', alias: 'employee' },
      { ref: 'manager_name', alias: 'manager' },
      { ref: 'cnt', alias: 'cnt' },
    ],
  }, [
    'FROM employees AS e',
    'JOIN employees AS e_manager ON e.manager_id = e_manager.employee_id',
    'e_manager.name',
  ]);
}

{
  const orders = {
    name: 'orders',
    label: 'Заказы',
    physical: { table: 'orders', primary_key: 'order_id', alias: 'o' },
    dimensions: [
      { name: 'creator_name', label: 'Создатель', type: 'string', sql: 'users.name', requires_join: ['users@creator'] },
      { name: 'owner_name', label: 'Владелец', type: 'string', sql: 'users.name', requires_join: ['users@owner'] },
      { name: 'bad_name', label: 'Ошибка', type: 'string', sql: 'users.name', requires_join: ['users@nosuch'] },
    ],
    measures: [{ name: 'cnt', label: 'Число', type: 'simple', sql: 'COUNT(*)' }],
  };
  const users = {
    name: 'users',
    label: 'Пользователи',
    physical: { table: 'users', primary_key: 'user_id', alias: 'u' },
    dimensions: [{ name: 'name', label: 'Имя', type: 'string' }],
    measures: [],
  };
  const sem = {
    models: [orders, users],
    relationships: [
      { id: 'creator', from: 'orders.creator_id', to: 'users.user_id', type: 'many_to_one', label: 'Создатель' },
      { id: 'owner', from: 'orders.owner_id', to: 'users.user_id', type: 'many_to_one', label: 'Владелец' },
    ],
  };
  compiles('две роли одной таблицы', sem, {
    from: 'orders',
    select: [
      { ref: 'creator_name', alias: 'creator' },
      { ref: 'owner_name', alias: 'owner' },
      { ref: 'cnt', alias: 'cnt' },
    ],
  }, [
    'JOIN users AS u_creator ON o.creator_id = u_creator.user_id',
    'JOIN users AS u_owner ON o.owner_id = u_owner.user_id',
    'u_creator.name',
    'u_owner.name',
  ]);
  refused('роль без связи', sem, {
    from: 'orders',
    select: [{ ref: 'bad_name', alias: 'bad' }],
  }, 'нет связи с id');
}

await pool.end().catch(() => {});

console.log(`\n${passed} проверок пройдено${failures.length ? `, ${failures.length} упало` : ''}.`);
if (failures.length) {
  console.log(`ПРОВАЛЕНО: ${failures.join(', ')}`);
  process.exit(1);
}
