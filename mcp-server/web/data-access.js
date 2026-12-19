// Проверка доступа к данным на уровне SQL: извлекает физические таблицы из
// AST запроса (@polyglot-sql/sdk) и не пропускает запросы к областям данных,
// которые не входят в назначенные пользователю роли доступа.

import { parse, Dialect } from '@polyglot-sql/sdk';
import { DATA_SCOPES, DATA_SCOPE_TABLE, DATA_SCOPE_LABELS } from './access-control.js';

const PG = Dialect.PostgreSQL;
const TABLE_LABEL_BY_NAME = Object.fromEntries(
  Object.entries(DATA_SCOPE_TABLE).map(([scope, table]) => [table, DATA_SCOPE_LABELS[scope] || table]),
);

export function tablesForScopes(scopes) {
  const tables = new Set();
  for (const scope of scopes || []) {
    const table = DATA_SCOPE_TABLE[scope];
    if (table) tables.add(table);
  }
  return tables;
}

export function scopeLabelForKey(key) {
  return DATA_SCOPE_LABELS[key] || String(key);
}

function collectCteNames(node, out) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) collectCteNames(item, out);
    return;
  }
  const ctes = node.with && typeof node.with === 'object' ? node.with.ctes : null;
  if (Array.isArray(ctes)) {
    for (const cte of ctes) {
      const name = cte?.alias?.name;
      if (typeof name === 'string' && name) out.add(name.toLowerCase());
    }
  }
  for (const value of Object.values(node)) collectCteNames(value, out);
}

function isTableFactor(node) {
  if (!node || typeof node !== 'object') return false;
  const table = node.table;
  if (!table || typeof table !== 'object') return false;
  const name = table.name;
  if (!name || typeof name !== 'object' || typeof name.name !== 'string') return false;
  // У ссылки на колонку (column.table) есть только name; у таблицы в FROM/JOIN —
  // alias/schema/catalog/column_aliases и т.п.
  return (
    'alias' in table ||
    'schema' in table ||
    'catalog' in table ||
    'column_aliases' in table ||
    'alias_explicit_as' in table
  );
}

function collectTableFactors(node, cteNames, out) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) collectTableFactors(item, cteNames, out);
    return;
  }
  if (isTableFactor(node)) {
    const name = node.table.name.name.toLowerCase();
    if (name && !cteNames.has(name)) out.add(name);
  }
  for (const value of Object.values(node)) collectTableFactors(value, cteNames, out);
}

/**
 * Возвращает отсортированный список таблиц (без CTE), используемых в SQL.
 * Бросает Error, если SQL не удаётся разобрать.
 */
export function extractSqlTables(sql) {
  const result = parse(String(sql), PG);
  if (!result.success || !Array.isArray(result.ast)) {
    throw new Error(`SQL не прошёл проверку доступа к данным: ${result.error || 'ошибка разбора'}`);
  }
  const cteNames = new Set();
  collectCteNames(result.ast, cteNames);
  const tables = new Set();
  collectTableFactors(result.ast, cteNames, tables);
  return [...tables].sort();
}

/**
 * Проверяет, что все таблицы SQL входят в allowedTables (Set<string>).
 * Возвращает использованные таблицы; бросает Error при отказе.
 */
export function assertSqlAccess(sql, allowedTables) {
  let tables;
  try {
    tables = extractSqlTables(sql);
  } catch (e) {
    throw new Error(e.message || 'Не удалось проверить доступ к данным в SQL');
  }
  const denied = tables.filter((table) => !allowedTables.has(table));
  if (denied.length) {
    const labels = denied.map((table) => TABLE_LABEL_BY_NAME[table] || table).join(', ');
    const message = allowedTables.size
      ? `Нет доступа к данным (${labels}). Разрешённые области данных ограничены ролями пользователя.`
      : 'Нет доступа к данным: пользователю не назначены роли доступа к данным.';
    throw new Error(message);
  }
  return tables;
}

/**
 * Обёртка над pg.Pool: перед выполнением каждого SQL проверяет таблицы
 * на соответствие разрешённым областям данных.
 */
export function createGuardedPool(pool, allowedTables) {
  return {
    query(sql, ...args) {
      assertSqlAccess(sql, allowedTables);
      return pool.query(sql, ...args);
    },
  };
}

export function describeScopes(scopes) {
  const set = new Set(scopes || []);
  return DATA_SCOPES.filter((s) => set.has(s.key)).map((s) => `${s.label} (${s.table})`);
}
