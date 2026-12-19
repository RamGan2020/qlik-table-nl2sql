// Отдельная БД приложения (не БД аналитики): пользователи инструмента,
// хеши паролей (scrypt) и серверное хранение истории чатов (JSONB).
// При первом запуске создаёт базу (если есть права CREATEDB) и таблицы.

import pg from 'pg';
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

const { Pool, Client } = pg;

const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,100}$/;
const MAX_SESSION_BYTES = 10 * 1024 * 1024;

function quoteIdent(name) {
  if (!IDENT_RE.test(name)) throw new Error(`Недопустимое имя БД: "${name}"`);
  return `"${name.replace(/"/g, '""')}"`;
}

function parseDatabaseUrl(databaseUrl) {
  let url;
  try {
    url = new URL(databaseUrl);
  } catch {
    throw new Error('APP_DATABASE_URL должен быть корректным URL PostgreSQL');
  }
  if (!['postgres:', 'postgresql:'].includes(url.protocol)) {
    throw new Error('APP_DATABASE_URL должен начинаться с postgres:// или postgresql://');
  }
  const dbName = decodeURIComponent(url.pathname.replace(/^\//, ''));
  if (!IDENT_RE.test(dbName)) {
    throw new Error(`APP_DATABASE_URL: некорректное имя базы данных "${dbName}"`);
  }
  return { url, dbName };
}

function hashPassword(password) {
  const salt = randomBytes(16);
  const hash = scryptSync(String(password), salt, 64);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}

function verifyPassword(password, stored) {
  const parts = String(stored || '').split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  try {
    const salt = Buffer.from(parts[1], 'hex');
    const expected = Buffer.from(parts[2], 'hex');
    if (!salt.length || !expected.length) return false;
    const actual = scryptSync(String(password), salt, expected.length);
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

function toIso(value) {
  if (value instanceof Date) return value.toISOString();
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString();
}

function normalizeDate(value, fallback = new Date()) {
  const d = value ? new Date(value) : fallback;
  return Number.isNaN(d.getTime()) ? fallback : d;
}

function mapSessionRow(row) {
  let items = row.items;
  if (typeof items === 'string') {
    try {
      items = JSON.parse(items);
    } catch {
      items = [];
    }
  }
  return {
    id: row.id,
    title: row.title || 'Новый чат',
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
    items: Array.isArray(items) ? items : [],
  };
}

async function ensureDatabaseExists(databaseUrl, adminUrl, dbName, logger) {
  const probe = new Client({ connectionString: databaseUrl });
  try {
    await probe.connect();
    await probe.end();
    return false;
  } catch (e) {
    await probe.end().catch(() => {});
    if (e.code !== '3D000') {
      throw new Error(`Не удалось подключиться к БД приложения "${dbName}": ${e.message}`);
    }
  }

  const admin = new URL(adminUrl || databaseUrl);
  admin.pathname = '/postgres';
  const client = new Client({ connectionString: admin.toString() });
  try {
    await client.connect();
    try {
      await client.query(`CREATE DATABASE ${quoteIdent(dbName)}`);
      logger?.log?.(`БД приложения: создана база данных "${dbName}"`);
    } catch (e) {
      if (e.code === '42P04') return true; // уже создана параллельно
      throw e;
    }
  } catch (e) {
    throw new Error(
      `БД приложения "${dbName}" не существует, и создать её не удалось (${e.message}). ` +
      'Создайте базу вручную (см. db/app_schema.sql) или укажите APP_DATABASE_URL с правами CREATEDB.',
    );
  } finally {
    await client.end().catch(() => {});
  }
  return true;
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS app_users (
  id BIGSERIAL PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_login_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS chat_sessions (
  user_id BIGINT NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT 'Новый чат',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  items JSONB NOT NULL DEFAULT '[]'::jsonb,
  PRIMARY KEY (user_id, id)
);

CREATE INDEX IF NOT EXISTS chat_sessions_user_updated_idx
  ON chat_sessions (user_id, updated_at DESC);
`;

export async function createAppStore({
  databaseUrl,
  adminUrl,
  initialUser,
  initialPassword,
  logger = console,
} = {}) {
  if (!databaseUrl || !String(databaseUrl).trim()) {
    throw new Error('Не задан APP_DATABASE_URL — укажите строку подключения к отдельной БД приложения');
  }
  const { url, dbName } = parseDatabaseUrl(String(databaseUrl).trim());
  await ensureDatabaseExists(url.toString(), adminUrl, dbName, logger);

  const pool = new Pool({ connectionString: url.toString(), max: 3 });
  pool.on('error', () => {});
  try {
    await pool.query(SCHEMA_SQL);
  } catch (e) {
    await pool.end().catch(() => {});
    throw new Error(`Не удалось создать таблицы в БД приложения "${dbName}": ${e.message}`);
  }

  const dummyHash = hashPassword(randomBytes(16).toString('hex'));
  const userIdCache = new Map();

  async function ensureUser(username, password) {
    const name = String(username ?? '').trim();
    const pass = String(password ?? '');
    if (!name || !pass) throw new Error('Для создания пользователя нужны логин и пароль');
    const existing = await pool.query('SELECT id, password_hash FROM app_users WHERE username = $1', [name]);
    if (!existing.rowCount) {
      const inserted = await pool.query(
        'INSERT INTO app_users (username, password_hash) VALUES ($1, $2) ON CONFLICT (username) DO NOTHING RETURNING id',
        [name, hashPassword(pass)],
      );
      if (inserted.rowCount) userIdCache.set(name, inserted.rows[0].id);
      else {
        const again = await pool.query('SELECT id, password_hash FROM app_users WHERE username = $1', [name]);
        if (again.rowCount && !verifyPassword(pass, again.rows[0].password_hash)) {
          await pool.query('UPDATE app_users SET password_hash = $2 WHERE id = $1', [again.rows[0].id, hashPassword(pass)]);
        }
        if (again.rowCount) userIdCache.set(name, again.rows[0].id);
      }
    } else {
      const row = existing.rows[0];
      userIdCache.set(name, row.id);
      if (!verifyPassword(pass, row.password_hash)) {
        await pool.query('UPDATE app_users SET password_hash = $2 WHERE id = $1', [row.id, hashPassword(pass)]);
        logger?.log?.(`БД приложения: пароль пользователя "${name}" синхронизирован из .env`);
      }
    }
  }

  if (initialUser && initialPassword) {
    await ensureUser(initialUser, initialPassword);
  }

  async function getUserId(username) {
    const name = String(username ?? '');
    if (userIdCache.has(name)) return userIdCache.get(name);
    const result = await pool.query('SELECT id FROM app_users WHERE username = $1', [name]);
    if (!result.rowCount) throw new Error(`Пользователь "${name}" не найден в БД приложения`);
    userIdCache.set(name, result.rows[0].id);
    return result.rows[0].id;
  }

  async function verifyCredentials(username, password) {
    const name = String(username ?? '');
    const pass = String(password ?? '');
    const result = await pool.query('SELECT id, password_hash FROM app_users WHERE username = $1', [name]);
    if (!result.rowCount) {
      verifyPassword(pass, dummyHash);
      return false;
    }
    const ok = verifyPassword(pass, result.rows[0].password_hash);
    if (ok) {
      await pool.query('UPDATE app_users SET last_login_at = now() WHERE id = $1', [result.rows[0].id]).catch(() => {});
    }
    return ok;
  }

  async function listSessions(username) {
    const userId = await getUserId(username);
    const result = await pool.query(
      `SELECT id, title, created_at, updated_at, items
       FROM chat_sessions
       WHERE user_id = $1
       ORDER BY updated_at DESC`,
      [userId],
    );
    return result.rows.map(mapSessionRow);
  }

  async function upsertSession(username, session) {
    const userId = await getUserId(username);
    const id = String(session?.id ?? '');
    if (!SESSION_ID_RE.test(id)) throw new Error('Некорректный идентификатор чата');
    const title = String(session?.title || 'Новый чат').slice(0, 300);
    const items = Array.isArray(session?.items) ? session.items : [];
    const itemsJson = JSON.stringify(items);
    if (Buffer.byteLength(itemsJson, 'utf8') > MAX_SESSION_BYTES) {
      throw new Error('Слишком большой объём чата для сохранения');
    }
    const createdAt = normalizeDate(session?.createdAt);
    const updatedAt = normalizeDate(session?.updatedAt);
    const result = await pool.query(
      `INSERT INTO chat_sessions (user_id, id, title, created_at, updated_at, items)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb)
       ON CONFLICT (user_id, id) DO UPDATE
       SET title = EXCLUDED.title,
           updated_at = EXCLUDED.updated_at,
           items = EXCLUDED.items
       RETURNING id, title, created_at, updated_at, items`,
      [userId, id, title, createdAt, updatedAt, itemsJson],
    );
    return mapSessionRow(result.rows[0]);
  }

  async function deleteSession(username, id) {
    const userId = await getUserId(username);
    if (!SESSION_ID_RE.test(String(id ?? ''))) throw new Error('Некорректный идентификатор чата');
    const result = await pool.query('DELETE FROM chat_sessions WHERE user_id = $1 AND id = $2', [userId, id]);
    return result.rowCount;
  }

  async function clearSessions(username) {
    const userId = await getUserId(username);
    const result = await pool.query('DELETE FROM chat_sessions WHERE user_id = $1', [userId]);
    return result.rowCount;
  }

  async function close() {
    await pool.end().catch(() => {});
  }

  return {
    databaseName: dbName,
    ensureUser,
    verifyCredentials,
    listSessions,
    upsertSession,
    deleteSession,
    clearSessions,
    close,
  };
}

export { hashPassword, verifyPassword };
