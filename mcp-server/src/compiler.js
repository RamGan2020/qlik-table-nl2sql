// Детерминированный компилятор: IR (план) -> SQL (PostgreSQL) через polyglot.
//
// Гарантии:
// - SQL строится только из сущностей семантического слоя (меры/измерения/связи)
//   и структуры плана; неизвестное — честный отказ, свободный SQL недопустим.
// - Детерминизм: один план -> один и тот же SQL. Алиасы таблиц фиксированы,
//   джойны — кратчайшие пути по графу relationships.yaml (BFS с отсортированной
//   адъяцентностью), порядок конструкций — порядок плана.
// - Фрагменты YAML квалифицированы именами таблиц; в SQL они подставляются
//   AST-проходом polyglot (renameTables), голые колонки не неоднозначны.
// - Вывод проходит parse + generate (PostgreSQL-диалект): сбой синтаксиса —
//   исключение, некорректный SQL наружу не уходит.
//
// Два вида планов (ir.js): v1 — одна модель-факт; v2 — подпланы (with) -> CTE,
// внешний запрос соединяет их (join) и оперирует колонками CTE и expr.

import { parse, generate, Dialect, ast } from '@polyglot-sql/sdk';

const PG = Dialect.PostgreSQL;
// Версия компилятора входит в ключ кэша nl_to_sql: после правок compiler.js
// старые «вопрос -> SQL» записи не должны возвращаться.
export const COMPILER_VERSION = '2026-12-10.1';
const fragCache = new Map(); // фрагмент -> переписанный с алиасами (сбрасывается при смене карты алиасов)

// Активная карта алиасов: физическая таблица -> алиас. Источник — сами модели:
// предпочтительный алиас объявляется в YAML (physical.alias); без него алиас
// выводится детерминированно из имени таблицы. Компилятор не знает ни одной
// таблицы поимённо. Карта пересчитывается на входе compilePlan; результат
// детерминирован (явные алиасы + сортировка), поэтому один план -> один SQL
// независимо от того, какие ещё запросы компилировались в этом процессе.
let ACTIVE_ALIASES = {};
let ROLE_ALIASES = new Map(); // "table|role" -> алиас
let USED_ALIASES = new Set();

function resetRoleAliases() {
  ROLE_ALIASES = new Map();
  USED_ALIASES = new Set(Object.values(ACTIVE_ALIASES));
}

/** Алиас для конкретной роли таблицы: u_creator, u_owner, ... */
function roleAlias(table, role) {
  const key = `${table}|${role}`;
  if (ROLE_ALIASES.has(key)) return ROLE_ALIASES.get(key);
  const base = ACTIVE_ALIASES[table] ?? table;
  const suffix = String(role).toLowerCase().replace(/[^a-z0-9]/g, '') || 'role';
  let alias = `${base}_${suffix}`;
  let i = 2;
  while (USED_ALIASES.has(alias)) alias = `${base}_${suffix}${i++}`;
  USED_ALIASES.add(alias);
  ROLE_ALIASES.set(key, alias);
  return alias;
}

/** requires_join: ["units", "users@creator"] -> [{table, role}]. */
function parseRequires(list) {
  return (list ?? []).map((entry) => {
    const s = String(entry);
    const at = s.indexOf('@');
    if (at === -1) return { table: s, role: null };
    const table = s.slice(0, at);
    const role = s.slice(at + 1);
    if (!table || !role) throw new Error(`requires_join "${s}": ожидается "таблица" или "таблица@id"`);
    return { table, role };
  });
}

const requireKey = (r) => (r.role ? `${r.table}@${r.role}` : r.table);

function computeAliases(semantic) {
  const tables = new Set();
  const out = {};
  const used = new Set();
  for (const m of semantic?.models ?? []) {
    const t = m.physical?.table;
    if (!t) continue;
    tables.add(t);
    const a = m.physical?.alias;
    if (a && !out[t]) {
      out[t] = a;
      used.add(a);
    }
  }
  for (const r of semantic?.relationships ?? []) {
    const sides = Array.isArray(r.on) && r.on.length
      ? r.on.flatMap((p) => p)
      : [r.from, r.to];
    for (const side of sides) {
      const t = String(side ?? '').split('.')[0];
      if (t) tables.add(t);
    }
  }
  for (const t of [...tables].sort()) {
    if (out[t]) continue;
    let base = t.toLowerCase().replace(/[^a-z0-9]/g, '') || 't';
    // SQL-идентификатор не может начинаться с цифры
    if (!/^[a-z]/.test(base)) base = `t${base}`;
    let alias = '';
    for (let len = 1; len <= base.length; len++) {
      const candidate = base.slice(0, len);
      if (!used.has(candidate)) {
        alias = candidate;
        break;
      }
    }
    if (!alias) {
      let i = 2;
      while (used.has(`${base[0]}${i}`)) i++;
      alias = `${base[0]}${i}`;
    }
    out[t] = alias;
    used.add(alias);
  }
  return out;
}

function setActiveAliases(map) {
  if (JSON.stringify(map) !== JSON.stringify(ACTIVE_ALIASES)) {
    fragCache.clear(); // кэш фрагментов держит алиасы — смена карты его инвалидирует
    ACTIVE_ALIASES = map;
  }
}

/** SQL-фрагмент с именами таблиц -> тот же фрагмент с алиасами (с учётом ролей). */
function rewriteFragment(sql, requires = []) {
  const map = { ...ACTIVE_ALIASES };
  const byTable = new Map();
  for (const r of requires) {
    if (!r.role) continue;
    if (byTable.has(r.table) && byTable.get(r.table) !== r.role) {
      throw new Error(`фрагмент требует несколько ролей таблицы "${r.table}" — одним SQL-выражением это не выразить`);
    }
    byTable.set(r.table, r.role);
  }
  for (const [table, role] of byTable) map[table] = roleAlias(table, role);

  const key = `${sql}\u0000${JSON.stringify(map)}`;
  if (fragCache.has(key)) return fragCache.get(key);
  const r = parse(`SELECT ${sql}`, PG);
  if (!r.success) throw new Error(`фрагмент не парсится: "${sql}" (${r.error})`);
  const renamed = ast.renameTables(r.ast[0], map);
  const g = generate([renamed], PG);
  if (!g.success || !g.sql?.[0]) throw new Error(`фрагмент не компилируется: "${sql}" (${g.error})`);
  const out = g.sql[0].replace(/^SELECT\s+/i, '');
  fragCache.set(key, out);
  return out;
}

/** "sales.unit_id" -> "s.unit_id" */
function qualifyRef(tableCol) {
  const [t, c] = String(tableCol).split('.');
  return `${ACTIVE_ALIASES[t] ?? t}.${c}`;
}

/** AST-проверка и канонический рендер. Бросает Error при синтаксической ошибке. */
function finalize(text) {
  const parsed = parse(text, PG);
  if (!parsed.success) {
    throw new Error(`скомпилированный SQL не прошёл синтаксическую проверку: ${parsed.error}`);
  }
  const gen = generate(parsed.ast, PG);
  if (!gen.success || !gen.sql?.[0]) {
    throw new Error(`не удалось отрендерить SQL: ${gen.error ?? 'unknown'}`);
  }
  return gen.sql[0];
}

// ---------- разрешение сущностей ----------

function resolveRef(model, ref) {
  const dim = model.dimensions?.find((d) => d.name === ref);
  if (dim) {
    const table = model.physical.table;
    const requiresJoin = parseRequires(dim.requires_join);
    return {
      kind: 'dimension',
      name: ref,
      expr: rewriteFragment(dim.sql ?? `${table}.${ref}`, requiresJoin),
      requiresJoin,
      type: dim.type ?? 'string',
      domain: dim.domain,
    };
  }
  const me = (model.measures ?? []).find((m) => m.name === ref);
  if (me) {
    const formula = me.type === 'ratio' ? `(${me.numerator_sql}) / (${me.denominator_sql})` : me.sql;
    // order_by вида "table.col DESC": переписываем идентификатор отдельно,
    // иначе парсер прочтёт DESC как алиас колонки
    const orderM = me.order_by ? String(me.order_by).match(/^(.+?)\s+(ASC|DESC)$/i) : null;
    const requiresJoin = parseRequires(me.requires_join);
    return {
      kind: 'measure',
      name: ref,
      expr: rewriteFragment(formula, requiresJoin),
      requiresJoin,
      measureType: me.type ?? 'simple',
      snapshotKey: me.snapshot_key ? rewriteFragment(me.snapshot_key, requiresJoin) : null,
      partitionBy: Array.isArray(me.partition_by) ? me.partition_by : [],
      snapshotOrder: me.order_by
        ? `${rewriteFragment(orderM ? orderM[1] : me.order_by, requiresJoin)} ${(orderM?.[2] ?? 'DESC').toUpperCase()}`
        : null,
    };
  }
  const names = [
    ...(model.dimensions ?? []).map((d) => d.name),
    ...(model.measures ?? []).map((m) => m.name),
  ];
  throw new Error(`в модели "${model.name}" нет измерения или меры "${ref}" (доступны: ${names.join(', ') || '—'})`);
}

// ---------- выражения (IR v2) ----------

function isExpr(v) {
  return (
    typeof v === 'object' && v !== null && !Array.isArray(v) &&
    ('ref' in v || 'cte' in v || 'op' in v || 'fn' in v)
  );
}

const AGGREGATE_FNS = new Set([
  'sum', 'avg', 'min', 'max', 'count', 'count_distinct', 'percentile_cont', 'percentile_disc',
]);

/** Содержит ли выражение агрегат, требующий GROUP BY (оконные функции — нет). */
function exprHasAggregate(e) {
  if (typeof e !== 'object' || e === null) return false;
  if ('op' in e) return exprHasAggregate(e.a) || exprHasAggregate(e.b);
  if ('fn' in e) {
    // SUM(...) OVER (...) не схлопывает строки и не требует GROUP BY;
    // обычные агрегаты внутри аргументов/ORDER BY по-прежнему учитываем.
    if (AGGREGATE_FNS.has(e.fn) && !e.over) return true;
    if ((e.args ?? []).some(exprHasAggregate)) return true;
    if ((e.over?.order_by ?? []).some((o) => exprHasAggregate(o.expr))) return true;
  }
  return false;
}

/** То же, но ref разрешаются по модели: ссылка на меру делает выражение агрегатным. */
function exprHasAggregateInModel(e, model) {
  if (typeof e !== 'object' || e === null) return false;
  if ('ref' in e) return resolveRef(model, e.ref).kind === 'measure';
  if ('op' in e) return exprHasAggregateInModel(e.a, model) || exprHasAggregateInModel(e.b, model);
  if ('fn' in e) {
    if (AGGREGATE_FNS.has(e.fn)) return true;
    if ((e.args ?? []).some((a) => exprHasAggregateInModel(a, model))) return true;
    if ((e.over?.order_by ?? []).some((o) => exprHasAggregateInModel(o.expr, model))) return true;
  }
  return false;
}

/** Ссылается ли выражение на колонки/меры (константа — нет, её не надо группировать). */
function exprHasColumn(e) {
  if (typeof e !== 'object' || e === null) return false;
  if ('ref' in e || 'cte' in e) return true;
  if ('op' in e) return exprHasColumn(e.a) || exprHasColumn(e.b);
  if ('fn' in e) {
    if ((e.args ?? []).some(exprHasColumn)) return true;
    if ((e.over?.partition_by ?? []).some((x) => x && ('ref' in x || 'cte' in x))) return true;
    if ((e.over?.order_by ?? []).some((o) => exprHasColumn(o.expr))) return true;
  }
  return false;
}

/** Содержит ли выражение оконную функцию (OVER). */
function exprHasWindow(e) {
  if (typeof e !== 'object' || e === null) return false;
  if ('op' in e) return exprHasWindow(e.a) || exprHasWindow(e.b);
  if ('fn' in e) {
    if (e.over) return true;
    if ((e.args ?? []).some(exprHasWindow)) return true;
  }
  return false;
}

function renderWindowRef(x, ctx) {
  if (x && typeof x === 'object' && 'cte' in x) {
    if (!ctx.cteCols) throw new Error(`"{cte: ${x.cte}, col: ${x.col}}" допустим только во внешнем запросе с подпланами`);
    if (!ctx.cteCols.has(x.cte)) throw new Error(`неизвестный подплан "${x.cte}" (доступны: ${[...ctx.cteCols.keys()].join(', ')})`);
    if (!ctx.cteCols.get(x.cte).has(x.col)) {
      throw new Error(`в подплане "${x.cte}" нет колонки "${x.col}" (доступны: ${[...ctx.cteCols.get(x.cte)].join(', ')})`);
    }
    return `${x.cte}.${x.col}`;
  }
  if (x && typeof x === 'object' && 'ref' in x) {
    if (!ctx.model) throw new Error(`"{ref: ${x.ref}}" недопустим вне подплана`);
    return resolveRef(ctx.model, x.ref).expr;
  }
  throw new Error(`невалидная колонка окна: ${JSON.stringify(x)}`);
}

function renderWindow(e, args, ctx) {
  const parts = [];
  if (e.over.partition_by?.length) {
    parts.push(`PARTITION BY ${e.over.partition_by.map((x) => renderWindowRef(x, ctx)).join(', ')}`);
  }
  if (e.over.order_by?.length) {
    parts.push(`ORDER BY ${e.over.order_by.map((o) => (
      `${renderExpr(o.expr, ctx)} ${(o.dir ?? 'asc').toUpperCase()}${o.nulls ? ` NULLS ${o.nulls.toUpperCase()}` : ''}`
    )).join(', ')}`);
  }
  return `OVER (${parts.join(' ')})`;
}

/**
 * Рендер expr: число | {ref} (модель) | {cte,col} | {op,a,b} | {fn:coalesce}.
 * ctx: {model} — внутри подплана; {cteCols} — во внешнем запросе;
 * {model, refAlias} — фильтры поверх latest_snapshot: ref подставляется алиасом колонки.
 */
function renderExpr(e, ctx) {
  if (typeof e === 'number') {
    if (!Number.isFinite(e)) throw new Error('числовой литерал должен быть конечным числом');
    return String(e);
  }
  if (typeof e !== 'object' || e === null) throw new Error(`невалидное выражение: ${JSON.stringify(e)}`);
  if ('ref' in e) {
    if (ctx.refAlias?.has(e.ref)) return ctx.refAlias.get(e.ref);
    if (!ctx.model) throw new Error(`"{ref: ${e.ref}}" недопустим вне подплана`);
    return resolveRef(ctx.model, e.ref).expr;
  }
  if ('cte' in e) {
    if (!ctx.cteCols) throw new Error(`"{cte: ${e.cte}}" допустим только во внешнем запросе с подпланами`);
    if (!ctx.cteCols.has(e.cte)) throw new Error(`неизвестный подплан "${e.cte}" (доступны: ${[...ctx.cteCols.keys()].join(', ')})`);
    if (!ctx.cteCols.get(e.cte).has(e.col)) {
      throw new Error(`в подплане "${e.cte}" нет колонки "${e.col}" (доступны: ${[...ctx.cteCols.get(e.cte)].join(', ')})`);
    }
    return `${e.cte}.${e.col}`;
  }
  if ('op' in e) {
    const a = renderExpr(e.a, ctx);
    const b = renderExpr(e.b, ctx);
    // знаменатель защищаем от деления на ноль: x/NULL -> NULL вместо ошибки.
    // Числитель приводим к numeric: иначе bigint/bigint в PostgreSQL делится
    // нацело (20/3 = 6), и метрики вроде темпа или конверсии занижаются.
    if (e.op === '/') return `(${a})::numeric / NULLIF((${b}), 0)`;
    return `(${a}) ${e.op} (${b})`;
  }
  if ('fn' in e) {
    const args = (e.args ?? []).map((a) => renderExpr(a, ctx));
    const need = (min, max = min) => {
      if (args.length < min || args.length > max) {
        throw new Error(`функция "${e.fn}": ожидается ${min === max ? min : `${min}–${max}`} аргумент(ов), получено ${args.length}`);
      }
    };
    const isWindowFn = e.fn === 'row_number' || e.fn === 'rank' || e.fn === 'dense_rank';
    if (isWindowFn && !e.over) throw new Error(`функция "${e.fn}" требует over`);
    if (e.over && !isWindowFn && !AGGREGATE_FNS.has(e.fn) && e.fn !== 'coalesce' && e.fn !== 'round' && e.fn !== 'abs' && e.fn !== 'greatest' && e.fn !== 'least') {
      throw new Error(`over не поддержан для функции "${e.fn}"`);
    }

    let base;
    switch (e.fn) {
      case 'coalesce': need(2, 6); base = `COALESCE(${args.join(', ')})`; break;
      case 'nullif': need(2); base = `NULLIF(${args[0]}, ${args[1]})`; break;
      case 'greatest': need(2, 6); base = `GREATEST(${args.join(', ')})`; break;
      case 'least': need(2, 6); base = `LEAST(${args.join(', ')})`; break;
      case 'abs': need(1); base = `ABS(${args[0]})`; break;
      case 'round': need(1, 2); base = args.length > 1
        ? `ROUND((${args[0]})::numeric, ${args[1]})`
        : `ROUND((${args[0]})::numeric)`; break;
      case 'power': need(2); base = `POWER(${args[0]}, ${args[1]})`; break;
      case 'sqrt': need(1); base = `SQRT(${args[0]})`; break;
      case 'ceil': need(1); base = `CEIL(${args[0]})`; break;
      case 'floor': need(1); base = `FLOOR(${args[0]})`; break;
      case 'sum': need(1); base = `SUM(${args[0]})`; break;
      case 'avg': need(1); base = `AVG(${args[0]})`; break;
      case 'min': need(1); base = `MIN(${args[0]})`; break;
      case 'max': need(1); base = `MAX(${args[0]})`; break;
      case 'count': need(0, 1); base = args.length ? `COUNT(${args[0]})` : 'COUNT(*)'; break;
      case 'count_distinct': need(1); base = `COUNT(DISTINCT ${args[0]})`; break;
      case 'percentile_cont': need(2); base = `(PERCENTILE_CONT(${args[0]}) WITHIN GROUP (ORDER BY ${args[1]}))::numeric`; break;
      case 'percentile_disc': need(2); base = `(PERCENTILE_DISC(${args[0]}) WITHIN GROUP (ORDER BY ${args[1]}))::numeric`; break;
      case 'row_number': need(0); base = 'ROW_NUMBER()'; break;
      case 'rank': need(0); base = 'RANK()'; break;
      case 'dense_rank': need(0); base = 'DENSE_RANK()'; break;
      default: throw new Error(`неподдержанная функция "${e.fn}"`);
    }
    return e.over ? `${base} ${renderWindow(e, args, ctx)}` : base;
  }
  throw new Error(`невалидное выражение: ${JSON.stringify(e)}`);
}

// ---------- литералы ----------

function renderLiteral(value, type) {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('числовой литерал должен быть конечным числом');
    return String(value);
  }
  if (typeof value !== 'string') throw new Error(`неподдержанный литерал: ${JSON.stringify(value)}`);
  if (type === 'date') {
    const d = new Date(`${value}T00:00:00Z`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== value) {
      throw new Error(`значение "${value}" не похоже на дату в формате YYYY-MM-DD`);
    }
    return `DATE '${value}'`;
  }
  return `'${value.replace(/'/g, "''")}'`;
}

function checkValueType(value, type, ref) {
  const expectNum = type === 'integer' || type === 'decimal' || type === 'number';
  if (expectNum && typeof value !== 'number') {
    throw new Error(`"${ref}": ожидается число (тип измерения ${type}), получено ${JSON.stringify(value)}`);
  }
  if (type === 'boolean' && typeof value !== 'boolean') {
    throw new Error(`"${ref}": ожидается boolean, получено ${JSON.stringify(value)}`);
  }
  if ((type === 'string' || type === 'date') && typeof value !== 'string') {
    throw new Error(`"${ref}": ожидается строка, получено ${JSON.stringify(value)}`);
  }
}

function checkDomain(value, entity) {
  if (!entity.domain) return;
  if (!entity.domain.map((d) => String(d)).includes(String(value))) {
    throw new Error(
      `значение ${JSON.stringify(value)} вне домена измерения "${entity.name}" ` +
      `(${entity.domain.map((d) => JSON.stringify(d)).join(', ')})`,
    );
  }
}

// Относительные периоды: value = {"period": "<токен>"}.
// Токен: базовый период + необязательное смещение, например "today-90d",
// "start_of_year-1y", "end_of_month+1m".
// Допустимы у измерений типа date; у колонок CTE тип неизвестен — проверка на БД.
const BASE_PERIODS = {
  today: 'CURRENT_DATE',
  yesterday: '(CURRENT_DATE - 1)',
  tomorrow: '(CURRENT_DATE + 1)',
  start_of_week: "date_trunc('week', CURRENT_DATE)::date",
  start_of_month: "date_trunc('month', CURRENT_DATE)::date",
  start_of_quarter: "date_trunc('quarter', CURRENT_DATE)::date",
  start_of_year: "date_trunc('year', CURRENT_DATE)::date",
  end_of_month: "(date_trunc('month', CURRENT_DATE) + INTERVAL '1 month')::date",
  end_of_quarter: "(date_trunc('quarter', CURRENT_DATE) + INTERVAL '3 months')::date",
  end_of_year: "(date_trunc('year', CURRENT_DATE) + INTERVAL '1 year')::date",
  last_7_days: '(CURRENT_DATE - 7)',
  last_30_days: '(CURRENT_DATE - 30)',
  last_90_days: '(CURRENT_DATE - 90)',
  last_365_days: '(CURRENT_DATE - 365)',
};

const PERIOD_UNITS = { d: 'days', w: 'weeks', m: 'months', y: 'years' };

function isPeriod(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v) && 'period' in v;
}

function renderPeriod(v) {
  const keys = Object.keys(v);
  const token = String(v.period);
  if (keys.length !== 1) {
    throw new Error(`период задаётся одним ключом {"period": "..."} , получено ${JSON.stringify(v)}`);
  }
  const m = token.match(/^([a-z][a-z0-9_]*?)(?:([+-])(\d+)([dwmy]))?$/);
  if (!m || !Object.prototype.hasOwnProperty.call(BASE_PERIODS, m[1])) {
    throw new Error(
      `неизвестный период ${JSON.stringify(token)} (доступны: ${Object.keys(BASE_PERIODS).join(', ')}; ` +
      `можно смещать: today-90d, start_of_year-1y, end_of_month+1m)`,
    );
  }
  const [, base, sign, num, unit] = m;
  let sql = BASE_PERIODS[base];
  if (sign) {
    sql = `(${sql} ${sign} INTERVAL '${num} ${PERIOD_UNITS[unit]}')::date`;
  }
  return sql;
}

function renderList(value, entity, refName, op) {
  if (!Array.isArray(value) || !value.length) {
    throw new Error(`фильтр "${refName}" ${op}: value должен быть непустым массивом`);
  }
  return value.map((v) => {
    if (isExpr(v) || isPeriod(v)) {
      throw new Error(`фильтр "${refName}" ${op}: выражения и периоды внутри списка не поддержаны`);
    }
    if (entity) {
      checkValueType(v, entity.type, refName);
      checkDomain(v, entity);
    }
    return renderLiteral(v, entity?.type);
  });
}

function renderBetween(value, entity, refName) {
  if (!Array.isArray(value) || value.length !== 2) {
    throw new Error(`фильтр "${refName}" between: value должен быть массивом из двух значений`);
  }
  return value.map((v) => {
    if (isExpr(v)) throw new Error(`фильтр "${refName}" between: выражения не поддержаны`);
    if (isPeriod(v)) {
      if (entity && entity.type !== 'date') {
        throw new Error(`фильтр "${refName}": период допустим только для измерений типа date`);
      }
      return renderPeriod(v);
    }
    if (entity) {
      checkValueType(v, entity.type, refName);
      checkDomain(v, entity);
    }
    return renderLiteral(v, entity?.type);
  });
}

/**
 * Универсальный рендер одного условия.
 * left — выражение слева; entity — измерение/мера (null для колонки CTE);
 * ctx.renderExpr — рендер value-выражений.
 */
function renderCondition(f, left, entity, ctx) {
  const refName = f.ref ?? '(any)';
  const nullary = f.op === 'is_null' || f.op === 'is_not_null';
  if (!nullary && f.value === undefined) {
    throw new Error(`фильтр "${refName}" ${f.op}: не задано value`);
  }
  if (nullary) return `${left} IS ${f.op === 'is_null' ? 'NULL' : 'NOT NULL'}`;

  const op = f.op;
  const kind = entity?.kind;

  if (op === 'like' || op === 'ilike') {
    if (entity && entity.type !== 'string') {
      throw new Error(`фильтр "${refName}" ${op}: допустим только для строковых измерений`);
    }
    if (typeof f.value !== 'string') {
      throw new Error(`фильтр "${refName}" ${op}: value должен быть строкой`);
    }
    return `${left} ${op.toUpperCase()} ${renderLiteral(f.value)}`;
  }

  if (op === 'in' || op === 'not_in') {
    if (kind === 'measure') {
      throw new Error(`фильтр по мере "${refName}": op "${op}" не поддерживается для мер`);
    }
    const list = renderList(f.value, entity, refName, op);
    return `${left} ${op === 'not_in' ? 'NOT IN' : 'IN'} (${list.join(', ')})`;
  }

  if (op === 'between') {
    if (kind === 'measure') {
      throw new Error(`фильтр по мере "${refName}": op "between" не поддерживается для мер`);
    }
    const [a, b] = renderBetween(f.value, entity, refName);
    return `${left} BETWEEN ${a} AND ${b}`;
  }

  if (isExpr(f.value)) {
    return `${left} ${op} ${ctx.renderExpr(f.value)}`;
  }

  if (isPeriod(f.value)) {
    if (entity && entity.type !== 'date') {
      throw new Error(`фильтр "${refName}": период допустим только для измерений типа date`);
    }
    return `${left} ${op} ${renderPeriod(f.value)}`;
  }

  if (kind === 'measure') {
    if (typeof f.value !== 'number') {
      throw new Error(`фильтр по мере "${refName}": value должен быть числом, получено ${JSON.stringify(f.value)}`);
    }
    return `${left} ${op} ${renderLiteral(f.value)}`;
  }

  if (entity) {
    checkValueType(f.value, entity.type, refName);
    checkDomain(f.value, entity);
  }
  return `${left} ${op} ${renderLiteral(f.value, entity?.type)}`;
}

function renderGroup(f, renderSub) {
  const key = f.any !== undefined ? 'any' : 'all';
  const items = f[key];
  if (!Array.isArray(items) || items.length < 2) {
    throw new Error(`группа ${key}: нужен массив минимум из двух условий`);
  }
  const joiner = key === 'any' ? ' OR ' : ' AND ';
  return `(${items.map((sub) => renderSub(sub)).join(joiner)})`;
}

const isGroup = (f) => f.any !== undefined || f.all !== undefined;

/** Фильтр в контексте модели: value — литерал | expr | период | группа any/all. */
function renderModelCondition(f, entity, model, resolved) {
  const ctx = { renderExpr: (v) => renderExpr(v, { model }) };
  if (isGroup(f)) {
    return renderGroup(f, (sub) => {
      if (isGroup(sub)) return renderModelCondition(sub, null, model, resolved);
      if (!resolved.has(sub.ref)) resolved.set(sub.ref, resolveRef(model, sub.ref));
      const subEntity = resolved.get(sub.ref);
      if (subEntity.kind === 'measure') {
        throw new Error(`OR/AND-группа по мере "${sub.ref}" не поддержана: группы объединяют только условия по измерениям`);
      }
      return renderCondition(sub, subEntity.expr, subEntity, ctx);
    });
  }
  return renderCondition(f, entity.expr, entity, ctx);
}

// ---------- джойны: BFS по реестру связей ----------

/** Пары колонок связи: from/to или on: [[a,b], ...] (составной ключ). */
function relPairs(r) {
  if (Array.isArray(r.on) && r.on.length) {
    return r.on.map((p) => {
      if (!Array.isArray(p) || p.length !== 2) {
        throw new Error(`связь: on-пара должна быть [колонка, колонка], получено ${JSON.stringify(p)}`);
      }
      return [String(p[0]), String(p[1])];
    });
  }
  if (r.from && r.to) return [[String(r.from), String(r.to)]];
  throw new Error('связь: нужны from/to или on');
}

function buildAdjacency(relationships) {
  const adj = new Map(); // table -> [{table, pairs, manyTable, joinType, label}]
  const addEdge = (a, b, pairs, manyTable, joinType, label) => {
    if (!adj.has(a)) adj.set(a, []);
    adj.get(a).push({ table: b, pairs, manyTable, joinType, label });
  };
  for (const r of relationships ?? []) {
    if (r.role === 'calendar') continue; // календарные рёбра — не путь обхода
    const pairs = relPairs(r);
    const fromTable = pairs[0][0].split('.')[0];
    const toTable = pairs[0][1].split('.')[0];
    for (const [a, b] of pairs) {
      if (a.split('.')[0] !== fromTable || b.split('.')[0] !== toTable) {
        throw new Error(
          `связь${r.label ? ` "${r.label}"` : ''} смешивает таблицы: ожидалось ${fromTable} -> ${toTable}, получено ${a} -> ${b}`,
        );
      }
    }
    // сторона "многих": джойн ОТ "одного" К "многим" умножит строки запроса
    // (fanout — агрегаты задвоятся). Тип не задан — проверять нечем.
    const manyTable = r.type === 'many_to_one' ? fromTable : r.type === 'one_to_many' ? toTable : null;
    const joinType = r.join === 'left' ? 'left' : 'inner';
    addEdge(fromTable, toTable, pairs, manyTable, joinType, r.label);
    // равенство симметрично; обратное направление — всегда inner (иначе это fanout)
    addEdge(toTable, fromTable, pairs.map(([a, b]) => [b, a]), manyTable, 'inner', r.label);
  }
  for (const list of adj.values()) list.sort((a, b) => a.table.localeCompare(b.table));
  return adj;
}

function fanoutError(table, from, edge) {
  return new Error(
    `JOIN к "${table}" (${from} -> ${table}${edge.label ? `, "${edge.label}"` : ''}) умножит строки запроса: ` +
    `это переход "от одного ко многим" (fanout), агрегаты задвоятся. ` +
    `Сделайте "${table}" моделью-фактом запроса или уберите её из требуемых джойнов.`,
  );
}

/**
 * Список джойнов: кратчайшие БЕЗОПАСНЫЕ пути от факта к каждой требуемой таблице.
 * Fanout-рёбра не проходятся вовсе — если путь через них короче, ищется обходной.
 * Промежуточные таблицы пути включаются автоматически, лишних джойнов нет.
 * Параллельные разные связи между одной парой таблиц — честный отказ (выбор неоднозначен).
 */
function resolveJoins(fact, required, relationships) {
  const adj = buildAdjacency(relationships);

  // роли: связь с id выбирается адресно (requires_join: "users@creator")
  const roleEdges = new Map();
  for (const r of relationships ?? []) {
    if (r.role === 'calendar' || !r.id) continue;
    const pairs = relPairs(r);
    const fromTable = pairs[0][0].split('.')[0];
    const toTable = pairs[0][1].split('.')[0];
    if (roleEdges.has(String(r.id))) throw new Error(`дублирующийся id связи "${r.id}"`);
    roleEdges.set(String(r.id), {
      id: String(r.id),
      fromTable,
      toTable,
      pairs,
      manyTable: r.type === 'many_to_one' ? fromTable : r.type === 'one_to_many' ? toTable : null,
      joinType: r.join === 'left' ? 'left' : 'inner',
      label: r.label,
    });
  }

  const reqs = required.map((x) => (typeof x === 'string' ? { table: x, role: null } : x));
  const targets = reqs
    .filter((r) => r.table !== fact || r.role) // роль на самой таблице-факте — это self-join
    .sort((a, b) => requireKey(a).localeCompare(requireKey(b)));
  if (!targets.length) return [];

  const prev = new Map(); // table -> {parent, edge}
  const visited = new Set([fact]);
  let frontier = [fact];
  while (frontier.length) {
    const next = [];
    for (const cur of frontier) {
      for (const e of adj.get(cur) ?? []) {
        if (e.manyTable && e.manyTable === e.table) continue; // fanout — не проходим
        if (visited.has(e.table)) continue;
        visited.add(e.table);
        prev.set(e.table, { parent: cur, edge: e });
        next.push(e.table);
      }
    }
    frontier = next;
  }

  const unreachable = (table) => {
    for (const cur of visited) {
      for (const e of adj.get(cur) ?? []) {
        if (e.table === table && e.manyTable && e.manyTable === e.table) {
          return fanoutError(table, cur, e);
        }
      }
    }
    return new Error(`таблица "${table}" недостижима из "${fact}" по реестру связей — план нельзя скомпилировать`);
  };

  const buildPath = (table) => {
    if (table === fact) return [];
    if (!prev.has(table)) throw unreachable(table);
    const path = [];
    let cur = table;
    while (cur !== fact) {
      const p = prev.get(cur);
      path.unshift({ table: cur, parent: p.parent, ...p.edge, role: null });
      cur = p.parent;
    }
    return path;
  };

  const joins = [];
  const joinedByKey = new Map();
  const pushJoin = (j) => {
    const key = requireKey({ table: j.table, role: j.role ?? null });
    const sig = JSON.stringify(j.pairs);
    if (joinedByKey.has(key)) {
      if (joinedByKey.get(key) !== sig) {
        throw new Error(`"${key}" требуется по разным связям — одной моделью это не выразить, сделайте вьюху`);
      }
      return;
    }
    joinedByKey.set(key, sig);
    joins.push(j);
  };

  for (const t of targets) {
    if (!t.role) {
      for (const j of buildPath(t.table)) {
        // между одной парой таблиц несколько разных связей (роли) — выбрать нельзя
        const candidates = (adj.get(j.parent) ?? [])
          .filter((e) => e.table === j.table && !(e.manyTable && e.manyTable === e.table));
        if (new Set(candidates.map((e) => JSON.stringify(e.pairs))).size > 1) {
          throw new Error(
            `между "${j.parent}" и "${j.table}" несколько разных связей — компилятор не может выбрать однозначно. ` +
            `Укажите роль в requires_join ("${j.table}@id"), опишите одну связь или сделайте вьюху.`,
          );
        }
        pushJoin(j);
      }
      continue;
    }

    const re = roleEdges.get(String(t.role));
    if (!re) {
      throw new Error(`requires_join "${t.table}@${t.role}": нет связи с id "${t.role}" в relationships.yaml`);
    }
    let pairs;
    let anchor;
    let joinType = re.joinType;
    if (t.table === re.toTable) {
      pairs = re.pairs;
      anchor = re.fromTable;
    } else if (t.table === re.fromTable) {
      pairs = re.pairs.map(([a, b]) => [b, a]);
      anchor = re.toTable;
      joinType = 'inner';
      if (re.manyTable === t.table) throw fanoutError(t.table, anchor, re);
    } else {
      throw new Error(
        `requires_join "${t.table}@${t.role}": связь "${t.role}" ведёт ${re.fromTable} -> ${re.toTable}`,
      );
    }
    for (const j of buildPath(anchor)) pushJoin(j);
    pushJoin({ table: t.table, parent: anchor, pairs, joinType, role: t.role, label: re.label });
  }

  return joins;
}

// ---------- сборка модельного запроса (v1 и тело подплана) ----------

function findModel(semantic, name) {
  const models = semantic?.models ?? [];
  const model = models.find((m) => m.name === name);
  if (!model) {
    throw new Error(`неизвестная модель "${name}" (доступны: ${models.map((m) => m.name).join(', ') || '—'})`);
  }
  return model;
}

function wrapMeasure(expr, scale, round) {
  if (scale !== undefined && round !== undefined) return `ROUND((${expr}) / ${scale}, ${round})`;
  if (scale !== undefined) return `(${expr}) / ${scale}`;
  if (round !== undefined) return `ROUND(${expr}, ${round})`;
  return expr;
}

/**
 * Собирает SELECT над одной моделью (v1-запрос целиком либо тело подплана).
 * Возвращает {text, aliases} — текст без финального AST-прохода и множество
 * алиасов колонок. orderExprs/limit — только для v1.
 */
function assembleModelQuery({ model, selectItems, where, groupBy, orderExprs = [], limit, distinct = false }, semantic, { allowSnapshot, shadowed = new Set() }) {
  const fact = model.physical.table;
  // CTE с именем физической таблицы перекрывает её внутри других CTE:
  // в таких случаях ссылаемся на таблицу явно через схему public.
  const rel = (t) => (shadowed.has(t) ? `public."${String(t).replace(/"/g, '""')}"` : t);
  const seenAliases = new Set();
  const aliases = new Set();

  const items = selectItems.map((s) => {
    if (seenAliases.has(s.alias)) throw new Error(`дублирующийся алиас колонки "${s.alias}"`);
    seenAliases.add(s.alias);
    aliases.add(s.alias);
    let entity;
    if (s.cte || s.col) {
      throw new Error(`select "${s.alias}": cte+col допустимы только во внешнем запросе с подпланами (with)`);
    }
    if (s.expr !== undefined) {
      entity = { kind: 'expr', name: s.alias, expr: renderExpr(s.expr, { model }), requiresJoin: [] };
    } else {
      entity = resolveRef(model, s.ref);
      if ((s.scale !== undefined || s.round !== undefined) && entity.kind === 'dimension') {
        throw new Error(`scale/round допустимы только для мер и выражений (select "${s.ref}")`);
      }
    }
    return { ...s, entity };
  });

  const resolved = new Map();
  const whereList = []; // [{f, entity}] — рендер позже: обычный или поверх среза
  const havingList = [];
  for (const f of where ?? []) {
    if (isGroup(f)) { whereList.push({ f, entity: null }); continue; } // группа — всегда WHERE
    if (!resolved.has(f.ref)) resolved.set(f.ref, resolveRef(model, f.ref));
    const entity = resolved.get(f.ref);
    // фильтр по агрегирующей мере — HAVING; по измерению и latest_snapshot — WHERE
    const toHaving = entity.kind === 'measure' && entity.measureType !== 'latest_snapshot';
    (toHaving ? havingList : whereList).push({ f, entity });
  }
  const havings = havingList.map(({ f, entity }) => renderModelCondition(f, entity, model, resolved));

  const dimItems = items.filter((i) => i.entity.kind === 'dimension');
  const measureItems = items.filter((i) => i.entity.kind === 'measure');
  const exprItems = items.filter((i) => i.entity.kind === 'expr');
  const hasAggExpr = exprItems.some((i) => exprHasAggregateInModel(i.expr, model));
  const nonAggExprItems = exprItems.filter((i) => (
    !exprHasAggregateInModel(i.expr, model) && !exprHasWindow(i.expr) && exprHasColumn(i.expr)
  ));

  const snapshotItems = measureItems.filter((i) => i.entity.measureType === 'latest_snapshot');
  if (snapshotItems.length && !allowSnapshot) {
    throw new Error('latest_snapshot-меры в подпланах не поддержаны — вынеси их в основной запрос');
  }
  let effectiveGroupBy = groupBy;
  if (snapshotItems.length) {
    if (snapshotItems.length !== measureItems.length) {
      throw new Error('latest_snapshot-меры нельзя смешивать с агрегирующими мерами в одном запросе');
    }
    if (havings.length) {
      throw new Error('latest_snapshot-меры не работают с фильтрами по агрегирующим мерам');
    }
    if (distinct) {
      throw new Error('distinct не сочетается с latest_snapshot: срез уже уникален по ключу');
    }
    // Срез уже даёт одну строку на ключ: group_by по измерениям избыточен.
    // Модель часто добавляет его автоматически — не роняем план, а игнорируем.
    if (groupBy?.length) {
      for (const ref of groupBy) {
        const item = items.find((i) => i.ref === ref) ?? items.find((i) => i.alias === ref);
        if (!item) throw new Error(`group_by "${ref}": нет такого ref или алиаса в select`);
        if (item.entity.kind !== 'dimension') throw new Error(`group_by "${ref}": группировка только по измерениям`);
      }
      effectiveGroupBy = [];
    }
    const keys = new Set(snapshotItems.map((i) => String(i.entity.snapshotKey)));
    if (keys.size > 1) {
      throw new Error('latest_snapshot-меры с разными snapshot_key нельзя смешивать в одном запросе');
    }
    const partKey = JSON.stringify(snapshotItems[0].entity.partitionBy ?? []);
    if (snapshotItems.some((i) => JSON.stringify(i.entity.partitionBy ?? []) !== partKey)) {
      throw new Error('latest_snapshot-меры с разным partition_by нельзя смешивать в одном запросе');
    }
  }
  const snapshotExpr = snapshotItems[0]?.entity.snapshotKey ?? null;
  const snapshotPartitions = (snapshotItems[0]?.entity.partitionBy ?? []).map((ref) => {
    const ent = resolveRef(model, ref);
    if (ent.kind !== 'dimension') throw new Error(`partition_by "${ref}": допустимы только измерения`);
    if (!resolved.has(ref)) resolved.set(ref, ent);
    return ent;
  });

  let groupExprs = [];
  if (effectiveGroupBy?.length) {
    groupExprs = effectiveGroupBy.map((ref) => {
      // group_by принимает и ref, и алиас колонки select: модель часто пишет
      // {"ref":"building_full","alias":"building"} + group_by ["building"]
      const item = items.find((i) => i.ref === ref) ?? items.find((i) => i.alias === ref);
      if (!item) throw new Error(`group_by "${ref}": нет такого ref или алиаса в select (группировать можно только по элементам select)`);
      if (item.entity.kind !== 'dimension') throw new Error(`group_by "${ref}": группировка только по измерениям`);
      return item.entity.expr;
    });
  } else if ((measureItems.length || hasAggExpr) && dimItems.length && !snapshotItems.length) {
    groupExprs = dimItems.map((i) => i.entity.expr); // авто-группировка по всем измерениям select
  }

  // Неагрегированное выражение нельзя «сгруппировать» по алиасу: group_by
  // ссылается на ref, а у expr его нет. При агрегатах это дало бы неверный SQL.
  if (nonAggExprItems.length && (measureItems.length || hasAggExpr) && !snapshotItems.length) {
    throw new Error(
      `select "${nonAggExprItems[0].alias}": неагрегированное выражение нельзя смешивать с агрегатами — ` +
      `заверни его в агрегат или убери из select`,
    );
  }

  // Явный group_by обязан покрывать все измерения select, иначе SQL некорректен:
  // СУБД упадёт уже при выполнении, а не при компиляции.
  if (effectiveGroupBy?.length) {
    const missing = dimItems
      .filter((i) => !effectiveGroupBy.includes(i.ref) && !effectiveGroupBy.includes(i.alias))
      .map((i) => i.ref ?? i.alias);
    if (missing.length) {
      throw new Error(
        `group_by: не перечислены измерения из select: ${missing.join(', ')} — ` +
        `при агрегатах такой SQL некорректен`,
      );
    }
  }

  // latest_snapshot + WHERE: фильтр должен применяться К ВЫБРАННОМУ срезу,
  // а не выбирать последний месяц среди подходящих — оборачиваем в подзапрос
  let wheres = [];
  let aliasWrap = null;
  if (snapshotExpr && whereList.length) {
    const refAlias = new Map(items.filter((i) => i.ref).map((i) => [i.ref, i.alias]));
    aliasWrap = whereList.map(({ f, entity }) => renderAliasedCondition(f, entity, model, refAlias, resolved));
  } else {
    wheres = whereList.map(({ f, entity }) => (isGroup(f)
      ? renderModelCondition(f, null, model, resolved)
      : renderModelCondition(f, entity, model, resolved)));
  }

  // джойны
  const required = new Map(); // requireKey -> {table, role}
  const addRequired = (list) => {
    for (const r of list ?? []) required.set(requireKey(r), r);
  };
  for (const i of items) addRequired(i.entity.requiresJoin);
  for (const e of resolved.values()) addRequired(e.requiresJoin);
  for (const e of snapshotPartitions) addRequired(e.requiresJoin);
  const joins = resolveJoins(fact, [...required.values()], semantic.relationships);

  const selectList = items.map((i) => {
    let expr = i.entity.expr;
    if (i.entity.kind !== 'dimension') expr = wrapMeasure(expr, i.scale, i.round);
    return `${expr} AS ${i.alias}`;
  });

  const distinctOn = snapshotExpr
    ? `DISTINCT ON (${[...snapshotPartitions.map((e) => e.expr), snapshotExpr].join(', ')}) `
    : distinct ? 'DISTINCT ' : '';
  const parts = [`SELECT ${distinctOn}${selectList.join(', ')}`, `FROM ${rel(fact)} AS ${ACTIVE_ALIASES[fact]}`];
  for (const j of joins) {
    const keyword = j.joinType === 'left' ? 'LEFT JOIN' : 'JOIN';
    const targetAlias = j.role ? roleAlias(j.table, j.role) : ACTIVE_ALIASES[j.table];
    // левая сторона — родительская таблица (обычный алиас), правая — цель
    // (для роли — её собственный алиас, чтобы self-join не пересёкся с фактом)
    const on = j.pairs
      .map(([a, b]) => `${qualifyRef(a)} = ${targetAlias}.${String(b).split('.')[1]}`)
      .join(' AND ');
    parts.push(`${keyword} ${rel(j.table)} AS ${targetAlias} ON ${on}`);
  }
  if (wheres.length) parts.push(`WHERE ${wheres.join(' AND ')}`);
  if (groupExprs.length) parts.push(`GROUP BY ${groupExprs.join(', ')}`);
  if (havings.length) parts.push(`HAVING ${havings.join(' AND ')}`);

  const orderParts = [];
  if (snapshotExpr) {
    for (const e of snapshotPartitions) orderParts.push(`${e.expr} ASC`);
    orderParts.push(`${snapshotExpr} ASC`, snapshotItems[0].entity.snapshotOrder ?? `${snapshotExpr} DESC`);
  }
  orderParts.push(...orderExprs);
  if (orderParts.length) parts.push(`ORDER BY ${orderParts.join(', ')}`);
  if (limit !== undefined) parts.push(`LIMIT ${limit}`);

  const text = parts.join(' ');
  return {
    text: aliasWrap ? `SELECT * FROM (${text}) AS _snap WHERE ${aliasWrap.join(' AND ')}` : text,
    aliases,
  };
}

/** Условие поверх среза latest_snapshot: колонки подставляются алиасами select. */
function renderAliasedCondition(f, entity, model, refAlias, resolved) {
  const ctx = { renderExpr: (v) => renderExpr(v, { model, refAlias }) };
  if (isGroup(f)) {
    return renderGroup(f, (sub) => {
      if (isGroup(sub)) return renderAliasedCondition(sub, null, model, refAlias, resolved);
      if (!resolved.has(sub.ref)) resolved.set(sub.ref, resolveRef(model, sub.ref));
      const subEntity = resolved.get(sub.ref);
      if (subEntity.kind === 'measure') {
        throw new Error(`OR/AND-группа по мере "${sub.ref}" не поддержана: группы объединяют только условия по измерениям`);
      }
      const left = refAlias.get(sub.ref);
      if (!left) {
        throw new Error(
          `фильтр по "${sub.ref}": в запросе с latest_snapshot фильтр применяется к выбранному срезу — ` +
          `выведи "${sub.ref}" в select, чтобы можно было отфильтровать`,
        );
      }
      return renderCondition(sub, left, subEntity, ctx);
    });
  }
  const left = refAlias.get(f.ref);
  if (!left) {
    throw new Error(
      `фильтр по "${f.ref}": в запросе с latest_snapshot фильтр применяется к выбранному срезу — ` +
      `выведи "${f.ref}" в select, чтобы можно было отфильтровать`,
    );
  }
  return renderCondition(f, left, entity, ctx);
}

/** Фильтр HAVING внешнего запроса v2: ref — алиас агрегата из select. */
function renderAliasFilter(f, selectMeta, cteCols) {
  if (isGroup(f)) return renderGroup(f, (sub) => renderAliasFilter(sub, selectMeta, cteCols));
  const meta = selectMeta.get(f.ref);
  if (!meta) throw new Error(`having "${f.ref}": нет колонки с таким алиасом в select`);
  return renderCondition(f, meta.sql, null, {
    renderExpr: (v) => renderExpr(v, { cteCols }),
  });
}

/** Фильтр внешнего запроса v2: ref — "подплан.колонка"; группы any/all вкладываются. */
function renderCteFilter(f, cteCols) {
  if (isGroup(f)) return renderGroup(f, (sub) => renderCteFilter(sub, cteCols));
  const [cte, col, ...rest] = String(f.ref).split('.');
  if (rest.length || !cte || !col) {
    throw new Error(`фильтр "${f.ref}": во внешнем запросе ref задаётся как "подплан.колонка"`);
  }
  if (!cteCols.has(cte)) throw new Error(`фильтр "${f.ref}": неизвестный подплан "${cte}"`);
  if (!cteCols.get(cte).has(col)) throw new Error(`фильтр "${f.ref}": в подплане "${cte}" нет колонки "${col}"`);
  return renderCondition(f, `${cte}.${col}`, null, {
    renderExpr: (v) => renderExpr(v, { cteCols }),
  });
}

// ---------- точка входа ----------
/**
 * plan — валидированный parsePlan-ом объект.
 * semantic — { models, relationships } из семантического загрузчика.
 * Возвращает детерминированный SQL (PostgreSQL). Бросает Error с причиной отказа.
 */
export function compilePlan(plan, semantic) {
  setActiveAliases(computeAliases(semantic));
  resetRoleAliases();
  if (plan.union) return compileUnionPlan(plan, semantic);
  if (plan.with?.length) return compileWithPlan(plan, semantic);
  const model = findModel(semantic, plan.from);

  const orderExprs = (plan.order_by ?? []).map((o) => {
    if (!plan.select.some((s) => s.alias === o.alias)) throw new Error(`order_by "${o.alias}": нет колонки с таким алиасом в select`);
    return `${o.alias} ${(o.dir ?? 'asc').toUpperCase()}${o.nulls ? ` NULLS ${o.nulls.toUpperCase()}` : ''}`;
  });

  // в v1 having — это те же условия, что where: фильтры по мерам уходят в HAVING,
  // по измерениям — в WHERE (см. assembleModelQuery)
  const where = [...(plan.where ?? []), ...(plan.having ?? [])];

  const { text } = assembleModelQuery(
    {
      model, selectItems: plan.select, where, groupBy: plan.group_by,
      orderExprs, limit: plan.limit, distinct: plan.distinct === true,
    },
    semantic,
    { allowSnapshot: true },
  );
  return finalize(text);
}

const UNION_OPS = {
  union: 'UNION',
  union_all: 'UNION ALL',
  intersect: 'INTERSECT',
  intersect_all: 'INTERSECT ALL',
  except: 'EXCEPT',
  except_all: 'EXCEPT ALL',
};

/** UNION/INTERSECT/EXCEPT: ветки — запросы по одной модели с одинаковым набором колонок. */
function compileUnionPlan(plan, semantic) {
  const op = UNION_OPS[plan.union.op ?? 'union'];
  const parts = [];
  let signature = null;

  for (const [idx, branch] of plan.union.branches.entries()) {
    const model = findModel(semantic, branch.from);
    const { text, aliases } = assembleModelQuery(
      { model, selectItems: branch.select, where: branch.where, groupBy: branch.group_by },
      semantic,
      { allowSnapshot: true },
    );
    const names = [...aliases];
    if (!signature) {
      signature = names;
    } else if (names.length !== signature.length || names.some((n, i) => n !== signature[i])) {
      throw new Error(
        `union: набор и порядок колонок ветки ${idx + 1} не совпадают с первой (${signature.join(', ')}) — ` +
        `получено ${names.join(', ')}`,
      );
    }
    parts.push(`(${text})`);
  }

  const orderExprs = (plan.order_by ?? []).map((o) => {
    if (!signature.includes(o.alias)) throw new Error(`order_by "${o.alias}": нет колонки с таким алиасом в union`);
    return `${o.alias} ${(o.dir ?? 'asc').toUpperCase()}${o.nulls ? ` NULLS ${o.nulls.toUpperCase()}` : ''}`;
  });

  let sql = parts.join(` ${op} `);
  if (orderExprs.length) sql += ` ORDER BY ${orderExprs.join(', ')}`;
  if (plan.limit !== undefined) sql += ` LIMIT ${plan.limit}`;
  return finalize(sql);
}

// ---------- IR v2: подпланы -> CTE, внешний запрос ----------

function compileWithPlan(plan, semantic) {
  // подпланы
  const cteCols = new Map(); // name -> Set<alias>
  const inners = [];
  const shadowed = new Set(plan.with.map((sp) => sp.name)); // имена CTE перекрывают таблицы
  for (const sp of plan.with) {
    if (cteCols.has(sp.name)) throw new Error(`дублирующееся имя подплана "${sp.name}"`);
    const model = findModel(semantic, sp.from);
    const { text, aliases } = assembleModelQuery(
      { model, selectItems: sp.select, where: sp.where, groupBy: sp.group_by },
      semantic,
      { allowSnapshot: true, shadowed },
    );
    cteCols.set(sp.name, aliases);
    inners.push(`${sp.name} AS (${text})`);
  }

  // соединение: один подплан можно использовать как FROM без join
  const join = plan.join?.length
    ? plan.join
    : plan.with.length === 1
      ? [{ cte: plan.with[0].name }]
      : [];
  if (!join.length) throw new Error('join: нужен хотя бы один подплан (FROM)');
  if (plan.with.length > 1 && join.length < 2) {
    throw new Error(`join: для ${plan.with.length} подпланов нужны FROM и JOIN`);
  }
  if (!cteCols.has(join[0].cte)) throw new Error(`join: неизвестный подплан "${join[0].cte}"`);
  if (join[0].type || join[0].on) throw new Error('join: первая запись — это FROM, у неё не должно быть type/on');
  const introduced = new Set([join[0].cte]);
  const joinSqls = [];
  const JOIN_TYPE = { left: 'LEFT JOIN', right: 'RIGHT JOIN', full: 'FULL OUTER JOIN', inner: 'JOIN' };
  for (const j of join.slice(1)) {
    if (!cteCols.has(j.cte)) throw new Error(`join: неизвестный подплан "${j.cte}" (доступны: ${[...cteCols.keys()].join(', ')})`);
    const type = j.type ?? 'inner';
    if (type === 'cross') {
      if (j.on?.length) throw new Error(`join ${j.cte}: CROSS JOIN не принимает on`);
      joinSqls.push(`CROSS JOIN ${j.cte}`);
    } else {
      if (!j.on?.length) throw new Error(`join ${j.cte}: нужен on — пары колонок [левая, правая]`);
      const conds = j.on.map(([a, b]) => {
        const curHas = (c) => cteCols.get(j.cte).has(c);
        // владелец левой колонки: ПЕРВЫЙ введённый подплан, где она есть
        // (якорная семантика: план/факт цепляются к базовому справочнику,
        // а не друг к другу; детерминировано — порядок introduced фиксирован)
        const ownerOf = (c) => {
          for (const name of introduced) {
            if (cteCols.get(name).has(c)) return name;
          }
          return null;
        };
        const split = (token) => {
          const parts = String(token).split('.');
          if (parts.length === 1) return { col: parts[0] };
          if (parts.length === 2) return { cte: parts[0], col: parts[1] };
          throw new Error(`join ${j.cte}: колонка "${token}" задаётся как "алиас" или "подплан.алиас"`);
        };
        const validateQualified = (q) => {
          if (!cteCols.has(q.cte)) throw new Error(`join ${j.cte}: неизвестный подплан "${q.cte}" в on`);
          if (!cteCols.get(q.cte).has(q.col)) {
            throw new Error(`join ${j.cte}: в подплане "${q.cte}" нет колонки "${q.col}"`);
          }
          if (q.cte !== j.cte && !introduced.has(q.cte)) {
            throw new Error(`join ${j.cte}: подплан "${q.cte}" ещё не введён`);
          }
        };

        const la = split(a);
        const rb = split(b);
        // явная квалификация "подплан.колонка" снимает неоднозначность алиасов
        if (la.cte && rb.cte) {
          validateQualified(la);
          validateQualified(rb);
          if (la.cte !== j.cte && rb.cte !== j.cte) {
            throw new Error(`join ${j.cte}: в on должна участвовать колонка подплана "${j.cte}"`);
          }
          return `${la.cte}.${la.col} = ${rb.cte}.${rb.col}`;
        }
        if (la.cte || rb.cte) {
          const qualified = la.cte ? la : rb;
          const other = la.cte ? rb : la;
          validateQualified(qualified);
          const owner = ownerOf(other.col) ?? (curHas(other.col) ? j.cte : null);
          if (!owner) throw new Error(`join ${j.cte}: колонка "${other.col}" не найдена ни в одном введённом подплане`);
          if (qualified.cte !== j.cte && owner !== j.cte) {
            throw new Error(`join ${j.cte}: в on должна участвовать колонка подплана "${j.cte}"`);
          }
          return `${qualified.cte}.${qualified.col} = ${owner}.${other.col}`;
        }

        const ownerA = ownerOf(a);
        const ownerB = ownerOf(b);
        if (ownerA && curHas(b)) return `${ownerA}.${a} = ${j.cte}.${b}`;
        if (ownerB && curHas(a)) return `${ownerB}.${b} = ${j.cte}.${a}`;
        throw new Error(
          `join ${j.cte}: пара [${a}, ${b}] не разрешается — в join.on указывай АЛИАСЫ колонок ` +
          `из select подпланов, а не ref измерений (уже введены: ${[...introduced].map((n) => `${n}(${[...cteCols.get(n)].join(',')})`).join(' ')}; в ${j.cte}: ${[...cteCols.get(j.cte)].join(',')})`,
        );
      });
      joinSqls.push(`${JOIN_TYPE[type]} ${j.cte} ON ${conds.join(' AND ')}`);
    }
    introduced.add(j.cte);
  }

  // внешний select
  const seenAliases = new Set();
  const selectMeta = new Map(); // alias -> { sql, aggregated, hasWindow }
  const selectList = plan.select.map((s) => {
    if (seenAliases.has(s.alias)) throw new Error(`дублирующийся алиас колонки "${s.alias}"`);
    seenAliases.add(s.alias);
    let expr;
    if (s.expr !== undefined) {
      expr = renderExpr(s.expr, { cteCols });
    } else if (s.cte && s.col) {
      if (!cteCols.has(s.cte)) throw new Error(`select "${s.alias}": неизвестный подплан "${s.cte}"`);
      if (!cteCols.get(s.cte).has(s.col)) throw new Error(`select "${s.alias}": в подплане "${s.cte}" нет колонки "${s.col}"`);
      expr = `${s.cte}.${s.col}`;
    } else {
      throw new Error(`select "${s.alias}": нужен либо expr, либо cte+col`);
    }
    const rendered = wrapMeasure(expr, s.scale, s.round);
    selectMeta.set(s.alias, {
      sql: rendered,
      aggregated: s.expr !== undefined && exprHasAggregate(s.expr),
      hasWindow: s.expr !== undefined && exprHasWindow(s.expr),
      needsGrouping: s.expr !== undefined
        ? (!exprHasAggregate(s.expr) && !exprHasWindow(s.expr) && exprHasColumn(s.expr))
        : true,
    });
    return `${rendered} AS ${s.alias}`;
  });

  // внешний where: ref вида "cte.col"; any/all-группы вкладываются
  const wheres = (plan.where ?? []).map((f) => renderCteFilter(f, cteCols));

  // внешний group_by: алиасы select; having — фильтры по алиасам агрегатов
  const groupBy = plan.group_by ?? [];
  const groupExprs = [];
  if (groupBy.length) {
    for (const g of groupBy) {
      if (!seenAliases.has(g)) throw new Error(`group_by "${g}": нет колонки с таким алиасом в select`);
      // группируем по выражению, а не по голому алиасу: при join одинаковые
      // имена колонок (object) делают "GROUP BY object" неоднозначным
      groupExprs.push(selectMeta.get(g).sql);
    }
    const missing = [...selectMeta.entries()]
      .filter(([alias, m]) => m.needsGrouping && !groupBy.includes(alias))
      .map(([alias]) => alias);
    if (missing.length) {
      throw new Error(`group_by: не перечислены неагрегированные колонки select: ${missing.join(', ')}`);
    }
  } else {
    const hasAgg = [...selectMeta.values()].some((m) => m.aggregated);
    const nonAgg = [...selectMeta.entries()]
      .filter(([, m]) => m.needsGrouping)
      .map(([alias]) => alias);
    if (hasAgg && nonAgg.length) {
      throw new Error(`group_by: при агрегатах во внешнем select укажите group_by по колонкам: ${nonAgg.join(', ')}`);
    }
    if (plan.having?.length && nonAgg.length) {
      throw new Error(
        `having без group_by: неагрегированные колонки ${nonAgg.join(', ')} — ` +
        `добавьте group_by или уберите их из select`,
      );
    }
  }
  const havings = (plan.having ?? []).map((f) => renderAliasFilter(f, selectMeta, cteCols));

  const orderExprs = (plan.order_by ?? []).map((o) => {
    if (!seenAliases.has(o.alias)) throw new Error(`order_by "${o.alias}": нет колонки с таким алиасом в select`);
    return `${o.alias} ${(o.dir ?? 'asc').toUpperCase()}${o.nulls ? ` NULLS ${o.nulls.toUpperCase()}` : ''}`;
  });

  const parts = [`SELECT ${plan.distinct ? 'DISTINCT ' : ''}${selectList.join(', ')}`, `FROM ${join[0].cte}`];
  parts.push(...joinSqls);
  if (wheres.length) parts.push(`WHERE ${wheres.join(' AND ')}`);
  if (groupBy.length) parts.push(`GROUP BY ${groupExprs.join(', ')}`);
  if (havings.length) parts.push(`HAVING ${havings.join(' AND ')}`);
  if (orderExprs.length) parts.push(`ORDER BY ${orderExprs.join(', ')}`);
  if (plan.limit !== undefined) parts.push(`LIMIT ${plan.limit}`);

  return finalize(`WITH ${inners.join(', ')} ${parts.join(' ')}`);
}
