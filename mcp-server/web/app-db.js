// Отдельная БД приложения (не БД аналитики): пользователи инструмента,
// scrypt-хеши паролей, роли инструмента/доступа к данным, назначение ролей
// пользователям и серверное хранение истории чатов (JSONB).
// При первом запуске создаёт базу (если есть права CREATEDB) и таблицы.

import pg from 'pg';
import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

import {
  ALL_PERMISSION_KEYS,
  ALL_DATA_SCOPE_KEYS,
  PERMISSION_KEY_SET,
  DATA_SCOPE_KEY_SET,
  DEFAULT_TOOL_ROLES,
  DEFAULT_DATA_ROLES,
  normalizeKeyList,
} from './access-control.js';

const { Pool, Client } = pg;

const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,100}$/;
const USERNAME_RE = /^[A-Za-z0-9._-]{2,64}$/;
const MAX_SESSION_BYTES = 10 * 1024 * 1024;
let passwordViewSecret = '';

function appError(message, httpStatus = 400) {
  const err = new Error(message);
  err.httpStatus = httpStatus;
  return err;
}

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

// Обратимое шифрование пароля для просмотра текущего пароля суперадминистратором
// в админ-панели. В БД хранятся и scrypt-хеш (для входа), и AES-256-GCM шифртекст.
function passwordEncryptionKey(secret) {
  return createHash('sha256').update(String(secret ?? '')).digest();
}

function encryptPassword(password, secret) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', passwordEncryptionKey(secret), iv);
  const encrypted = Buffer.concat([cipher.update(String(password), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

function decryptPassword(stored, secret) {
  const parts = String(stored || '').split(':');
  if (parts.length !== 4 || parts[0] !== 'v1') return null;
  try {
    const iv = Buffer.from(parts[1], 'hex');
    const tag = Buffer.from(parts[2], 'hex');
    const encrypted = Buffer.from(parts[3], 'hex');
    if (!iv.length || !tag.length || !encrypted.length) return null;
    const decipher = createDecipheriv('aes-256-gcm', passwordEncryptionKey(secret), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

function toIso(value) {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString();
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function normalizeDate(value, fallback = new Date()) {
  const d = value ? new Date(value) : fallback;
  return Number.isNaN(d.getTime()) ? fallback : d;
}

function parseArrayField(value) {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

function normalizeIds(raw, label) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw appError(`${label}: ожидается массив идентификаторов`);
  const out = [];
  for (const value of raw) {
    const id = Number(value);
    if (!Number.isInteger(id) || id <= 0) throw appError(`${label}: некорректный идентификатор "${String(value)}"`);
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

function normalizeRoleName(value) {
  const name = String(value ?? '').trim().replace(/\s+/g, ' ');
  if (!name) throw appError('Название роли не может быть пустым');
  if (name.length > 100) throw appError('Название роли не должно превышать 100 символов');
  return name;
}

function normalizeDescription(value) {
  const text = String(value ?? '').trim();
  if (text.length > 500) throw appError('Описание роли не должно превышать 500 символов');
  return text;
}

function normalizePermissions(raw) {
  if (raw === undefined || raw === null) return [];
  try {
    return normalizeKeyList(raw, PERMISSION_KEY_SET, 'Полномочия роли');
  } catch (e) {
    throw appError(e.message);
  }
}

function normalizeScopes(raw) {
  if (raw === undefined || raw === null) return [];
  try {
    return normalizeKeyList(raw, DATA_SCOPE_KEY_SET, 'Доступы к данным');
  } catch (e) {
    throw appError(e.message);
  }
}

function mapSessionRow(row) {
  const items = parseArrayField(row.items);
  return {
    id: row.id,
    title: row.title || 'Новый чат',
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
    items,
  };
}

function mapToolRoleRow(row) {
  const role = {
    id: Number(row.id),
    name: row.name,
    description: row.description || '',
    permissions: parseArrayField(row.permissions).filter((key) => PERMISSION_KEY_SET.has(key)),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
  if (row.users_count !== undefined) role.usersCount = Number(row.users_count) || 0;
  return role;
}

function mapDataRoleRow(row) {
  const role = {
    id: Number(row.id),
    name: row.name,
    description: row.description || '',
    scopes: parseArrayField(row.scopes).filter((key) => DATA_SCOPE_KEY_SET.has(key)),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
  if (row.users_count !== undefined) role.usersCount = Number(row.users_count) || 0;
  return role;
}

function mapUserSummary(row) {
  const toolRoles = parseArrayField(row.tool_roles).map((r) => ({ id: Number(r.id), name: r.name }));
  const dataRoles = parseArrayField(row.data_roles).map((r) => ({ id: Number(r.id), name: r.name }));
  const password = decryptPassword(row.password_enc, passwordViewSecret);
  return {
    id: Number(row.id),
    username: row.username,
    isActive: row.is_active !== false,
    createdAt: toIso(row.created_at),
    lastLoginAt: toIso(row.last_login_at),
    roles: { tool: toolRoles, data: dataRoles },
    password,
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
  -- Обратимо зашифрованная копия пароля для просмотра суперадминистратором в админке.
  password_enc TEXT,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_login_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE app_users ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE app_users ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();
ALTER TABLE app_users ADD COLUMN IF NOT EXISTS password_enc TEXT;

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

CREATE TABLE IF NOT EXISTS tool_roles (
  id BIGSERIAL PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  description TEXT NOT NULL DEFAULT '',
  permissions JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS data_roles (
  id BIGSERIAL PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  description TEXT NOT NULL DEFAULT '',
  scopes JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS user_tool_roles (
  user_id BIGINT NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  role_id BIGINT NOT NULL REFERENCES tool_roles(id) ON DELETE CASCADE,
  PRIMARY KEY (user_id, role_id)
);
CREATE INDEX IF NOT EXISTS user_tool_roles_role_idx ON user_tool_roles (role_id);

CREATE TABLE IF NOT EXISTS user_data_roles (
  user_id BIGINT NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  role_id BIGINT NOT NULL REFERENCES data_roles(id) ON DELETE CASCADE,
  PRIMARY KEY (user_id, role_id)
);
CREATE INDEX IF NOT EXISTS user_data_roles_role_idx ON user_data_roles (role_id);
`;

export async function createAppStore({
  databaseUrl,
  adminUrl,
  initialUser,
  initialPassword,
  passwordSecret,
  logger = console,
} = {}) {
  if (!databaseUrl || !String(databaseUrl).trim()) {
    throw new Error('Не задан APP_DATABASE_URL — укажите строку подключения к отдельной БД приложения');
  }
  const { url, dbName } = parseDatabaseUrl(String(databaseUrl).trim());
  await ensureDatabaseExists(url.toString(), adminUrl, dbName, logger);

  const pool = new Pool({ connectionString: url.toString(), max: 5 });
  pool.on('error', () => {});
  try {
    await pool.query(SCHEMA_SQL);
  } catch (e) {
    await pool.end().catch(() => {});
    throw new Error(`Не удалось создать таблицы в БД приложения "${dbName}": ${e.message}`);
  }

  const dummyHash = hashPassword(randomBytes(16).toString('hex'));
  passwordViewSecret = String(
    passwordSecret ||
    process.env.APP_PASSWORD_KEY ||
    process.env.JWT_SECRET ||
    'qlik-agent-local-password-key',
  );

  async function withTransaction(fn) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
  }

  async function seedDefaultRoles() {
    const toolCount = await pool.query('SELECT count(*)::int AS n FROM tool_roles');
    if (toolCount.rows[0].n === 0) {
      for (const role of DEFAULT_TOOL_ROLES) {
        await pool.query(
          'INSERT INTO tool_roles (name, description, permissions) VALUES ($1, $2, $3::jsonb) ON CONFLICT (name) DO NOTHING',
          [role.name, role.description, JSON.stringify(role.permissions)],
        );
      }
    }
    const dataCount = await pool.query('SELECT count(*)::int AS n FROM data_roles');
    if (dataCount.rows[0].n === 0) {
      for (const role of DEFAULT_DATA_ROLES) {
        await pool.query(
          'INSERT INTO data_roles (name, description, scopes) VALUES ($1, $2, $3::jsonb) ON CONFLICT (name) DO NOTHING',
          [role.name, role.description, JSON.stringify(role.scopes)],
        );
      }
    }
  }
  await seedDefaultRoles();

  async function ensureUser(username, password) {
    const name = String(username ?? '').trim();
    const pass = String(password ?? '');
    if (!name || !pass) throw new Error('Для создания пользователя нужны логин и пароль');
    const passwordHash = hashPassword(pass);
    const passwordEnc = encryptPassword(pass, passwordViewSecret);
    const needsSync = (row) => (
      !verifyPassword(pass, row.password_hash) ||
      row.is_active === false ||
      decryptPassword(row.password_enc, passwordViewSecret) !== pass
    );
    const existing = await pool.query(
      'SELECT id, password_hash, password_enc, is_active FROM app_users WHERE username = $1',
      [name],
    );
    if (!existing.rowCount) {
      const inserted = await pool.query(
        'INSERT INTO app_users (username, password_hash, password_enc, is_active) VALUES ($1, $2, $3, TRUE) ON CONFLICT (username) DO NOTHING RETURNING id',
        [name, passwordHash, passwordEnc],
      );
      if (!inserted.rowCount) {
        const again = await pool.query(
          'SELECT id, password_hash, password_enc, is_active FROM app_users WHERE username = $1',
          [name],
        );
        if (again.rowCount && needsSync(again.rows[0])) {
          await pool.query(
            'UPDATE app_users SET password_hash = $2, password_enc = $3, is_active = TRUE, updated_at = now() WHERE id = $1',
            [again.rows[0].id, passwordHash, passwordEnc],
          );
        }
      }
    } else {
      const row = existing.rows[0];
      if (needsSync(row)) {
        await pool.query(
          'UPDATE app_users SET password_hash = $2, password_enc = $3, is_active = TRUE, updated_at = now() WHERE id = $1',
          [row.id, passwordHash, passwordEnc],
        );
        logger?.log?.(`БД приложения: пароль пользователя "${name}" синхронизирован из .env`);
      }
    }
  }

  if (initialUser && initialPassword) {
    await ensureUser(initialUser, initialPassword);
  }

  async function getUserId(clientOrPool, username) {
    const result = await clientOrPool.query('SELECT id FROM app_users WHERE username = $1', [String(username ?? '')]);
    if (!result.rowCount) throw appError(`Пользователь "${String(username ?? '')}" не найден`, 404);
    return result.rows[0].id;
  }

  async function verifyCredentials(username, password) {
    const name = String(username ?? '');
    const pass = String(password ?? '');
    const result = await pool.query(
      'SELECT id, password_hash, is_active FROM app_users WHERE username = $1',
      [name],
    );
    if (!result.rowCount) {
      verifyPassword(pass, dummyHash);
      return false;
    }
    const row = result.rows[0];
    const ok = verifyPassword(pass, row.password_hash);
    if (ok && row.is_active !== false) {
      await pool.query('UPDATE app_users SET last_login_at = now() WHERE id = $1', [row.id]).catch(() => {});
      return true;
    }
    return false;
  }

  async function getUserAuthz(username) {
    const name = String(username ?? '');
    const userRes = await pool.query(
      'SELECT id, username, is_active, created_at, last_login_at FROM app_users WHERE username = $1',
      [name],
    );
    if (!userRes.rowCount) return null;
    const row = userRes.rows[0];
    const userId = row.id;
    const [toolRes, dataRes] = await Promise.all([
      pool.query(
        `SELECT r.id, r.name, r.description, r.permissions
         FROM tool_roles r
         JOIN user_tool_roles ur ON ur.role_id = r.id
         WHERE ur.user_id = $1
         ORDER BY r.name`,
        [userId],
      ),
      pool.query(
        `SELECT r.id, r.name, r.description, r.scopes
         FROM data_roles r
         JOIN user_data_roles ur ON ur.role_id = r.id
         WHERE ur.user_id = $1
         ORDER BY r.name`,
        [userId],
      ),
    ]);
    const toolRoles = toolRes.rows.map((r) => ({
      id: Number(r.id),
      name: r.name,
      description: r.description || '',
      permissions: parseArrayField(r.permissions).filter((key) => PERMISSION_KEY_SET.has(key)),
    }));
    const dataRoles = dataRes.rows.map((r) => ({
      id: Number(r.id),
      name: r.name,
      description: r.description || '',
      scopes: parseArrayField(r.scopes).filter((key) => DATA_SCOPE_KEY_SET.has(key)),
    }));
    const permissionSet = new Set(toolRoles.flatMap((r) => r.permissions));
    const scopeSet = new Set(dataRoles.flatMap((r) => r.scopes));
    return {
      id: Number(row.id),
      username: row.username,
      isActive: row.is_active !== false,
      createdAt: toIso(row.created_at),
      lastLoginAt: toIso(row.last_login_at),
      toolRoles,
      dataRoles,
      permissions: ALL_PERMISSION_KEYS.filter((key) => permissionSet.has(key)),
      dataScopes: ALL_DATA_SCOPE_KEYS.filter((key) => scopeSet.has(key)),
    };
  }

  async function listSessions(username) {
    const userId = await getUserId(pool, username);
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
    const userId = await getUserId(pool, username);
    const id = String(session?.id ?? '');
    if (!SESSION_ID_RE.test(id)) throw appError('Некорректный идентификатор чата');
    const title = String(session?.title || 'Новый чат').slice(0, 300);
    const items = Array.isArray(session?.items) ? session.items : [];
    const itemsJson = JSON.stringify(items);
    if (Buffer.byteLength(itemsJson, 'utf8') > MAX_SESSION_BYTES) {
      throw appError('Слишком большой объём чата для сохранения', 413);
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
    const userId = await getUserId(pool, username);
    if (!SESSION_ID_RE.test(String(id ?? ''))) throw appError('Некорректный идентификатор чата');
    const result = await pool.query('DELETE FROM chat_sessions WHERE user_id = $1 AND id = $2', [userId, id]);
    return result.rowCount;
  }

  async function clearSessions(username) {
    const userId = await getUserId(pool, username);
    const result = await pool.query('DELETE FROM chat_sessions WHERE user_id = $1', [userId]);
    return result.rowCount;
  }

  // ---------------- Пользователи и роли (админка) ----------------

  async function getUser(username) {
    const result = await pool.query(
      `SELECT u.id, u.username, u.password_enc, u.is_active, u.created_at, u.last_login_at,
        COALESCE((
          SELECT jsonb_agg(jsonb_build_object('id', r.id, 'name', r.name) ORDER BY r.name)
          FROM user_tool_roles ur JOIN tool_roles r ON r.id = ur.role_id
          WHERE ur.user_id = u.id
        ), '[]'::jsonb) AS tool_roles,
        COALESCE((
          SELECT jsonb_agg(jsonb_build_object('id', r.id, 'name', r.name) ORDER BY r.name)
          FROM user_data_roles ur JOIN data_roles r ON r.id = ur.role_id
          WHERE ur.user_id = u.id
        ), '[]'::jsonb) AS data_roles
       FROM app_users u
       WHERE u.username = $1`,
      [String(username ?? '')],
    );
    return result.rowCount ? mapUserSummary(result.rows[0]) : null;
  }

  async function listUsers() {
    const result = await pool.query(
      `SELECT u.id, u.username, u.password_enc, u.is_active, u.created_at, u.last_login_at,
        COALESCE((
          SELECT jsonb_agg(jsonb_build_object('id', r.id, 'name', r.name) ORDER BY r.name)
          FROM user_tool_roles ur JOIN tool_roles r ON r.id = ur.role_id
          WHERE ur.user_id = u.id
        ), '[]'::jsonb) AS tool_roles,
        COALESCE((
          SELECT jsonb_agg(jsonb_build_object('id', r.id, 'name', r.name) ORDER BY r.name)
          FROM user_data_roles ur JOIN data_roles r ON r.id = ur.role_id
          WHERE ur.user_id = u.id
        ), '[]'::jsonb) AS data_roles
       FROM app_users u
       ORDER BY u.id`,
    );
    return result.rows.map(mapUserSummary);
  }

  async function setUserRoles(client, table, roleTable, userId, roleIds, label) {
    const ids = normalizeIds(roleIds, label);
    if (ids.length) {
      const check = await client.query(
        `SELECT id FROM ${roleTable} WHERE id = ANY($1::bigint[])`,
        [ids],
      );
      if (check.rowCount !== ids.length) throw appError(`${label}: указана несуществующая роль`);
    }
    await client.query(`DELETE FROM ${table} WHERE user_id = $1`, [userId]);
    for (const roleId of ids) {
      await client.query(`INSERT INTO ${table} (user_id, role_id) VALUES ($1, $2)`, [userId, roleId]);
    }
  }

  async function createUser({ username, password, isActive = true, toolRoleIds, dataRoleIds } = {}) {
    const name = String(username ?? '').trim();
    if (!USERNAME_RE.test(name)) {
      throw appError('Логин должен содержать 2–64 символа: латинские буквы, цифры, точка, дефис, подчёркивание');
    }
    const pass = String(password ?? '');
    if (pass.length < 6) throw appError('Пароль должен быть не короче 6 символов');
    const active = isActive !== false;
    const passwordHash = hashPassword(pass);
    try {
      await withTransaction(async (client) => {
        const inserted = await client.query(
          `INSERT INTO app_users (username, password_hash, password_enc, is_active)
           VALUES ($1, $2, $3, $4)
           RETURNING id`,
          [name, passwordHash, encryptPassword(pass, passwordViewSecret), active],
        );
        const userId = inserted.rows[0].id;
        await setUserRoles(client, 'user_tool_roles', 'tool_roles', userId, toolRoleIds ?? [], 'Роли инструмента');
        await setUserRoles(client, 'user_data_roles', 'data_roles', userId, dataRoleIds ?? [], 'Роли доступа к данным');
      });
    } catch (e) {
      if (e.code === '23505') throw appError('Пользователь с таким логином уже существует', 409);
      throw e;
    }
    return getUser(name);
  }

  async function updateUser(username, changes = {}) {
    const name = String(username ?? '').trim();
    const existing = await getUser(name);
    if (!existing) throw appError('Пользователь не найден', 404);
    const updates = [];
    const params = [];
    if (changes.password !== undefined && changes.password !== null && String(changes.password) !== '') {
      const pass = String(changes.password);
      if (pass.length < 6) throw appError('Пароль должен быть не короче 6 символов');
      params.push(hashPassword(pass));
      updates.push(`password_hash = $${params.length}`);
      params.push(encryptPassword(pass, passwordViewSecret));
      updates.push(`password_enc = $${params.length}`);
    }
    if (typeof changes.isActive === 'boolean') {
      params.push(changes.isActive);
      updates.push(`is_active = $${params.length}`);
    }
    try {
      await withTransaction(async (client) => {
        const userRes = await client.query('SELECT id FROM app_users WHERE username = $1 FOR UPDATE', [name]);
        if (!userRes.rowCount) throw appError('Пользователь не найден', 404);
        const userId = userRes.rows[0].id;
        if (updates.length) {
          params.push(userId);
          await client.query(
            `UPDATE app_users SET ${updates.join(', ')}, updated_at = now() WHERE id = $${params.length}`,
            params,
          );
        }
        if (changes.toolRoleIds !== undefined) {
          await setUserRoles(client, 'user_tool_roles', 'tool_roles', userId, changes.toolRoleIds, 'Роли инструмента');
        }
        if (changes.dataRoleIds !== undefined) {
          await setUserRoles(client, 'user_data_roles', 'data_roles', userId, changes.dataRoleIds, 'Роли доступа к данным');
        }
        if (!updates.length && changes.toolRoleIds === undefined && changes.dataRoleIds === undefined) {
          await client.query('UPDATE app_users SET updated_at = now() WHERE id = $1', [userId]);
        }
      });
    } catch (e) {
      if (e.code === '23505') throw appError('Пользователь с таким логином уже существует', 409);
      throw e;
    }
    return getUser(name);
  }

  async function deleteUser(username) {
    const name = String(username ?? '').trim();
    if (!name) throw appError('Не указан логин пользователя');
    const result = await pool.query('DELETE FROM app_users WHERE username = $1 RETURNING id', [name]);
    if (!result.rowCount) throw appError('Пользователь не найден', 404);
    return { ok: true };
  }

  async function listToolRoles() {
    const result = await pool.query(
      `SELECT r.id, r.name, r.description, r.permissions, r.created_at, r.updated_at,
        (SELECT count(*)::int FROM user_tool_roles ur WHERE ur.role_id = r.id) AS users_count
       FROM tool_roles r
       ORDER BY r.name`,
    );
    return result.rows.map(mapToolRoleRow);
  }

  async function getToolRole(id) {
    const roleId = Number(id);
    if (!Number.isInteger(roleId) || roleId <= 0) throw appError('Некорректный идентификатор роли');
    const result = await pool.query(
      `SELECT r.id, r.name, r.description, r.permissions, r.created_at, r.updated_at,
        (SELECT count(*)::int FROM user_tool_roles ur WHERE ur.role_id = r.id) AS users_count
       FROM tool_roles r WHERE r.id = $1`,
      [roleId],
    );
    if (!result.rowCount) throw appError('Роль инструмента не найдена', 404);
    return mapToolRoleRow(result.rows[0]);
  }

  async function createToolRole({ name, description, permissions } = {}) {
    const roleName = normalizeRoleName(name);
    const desc = normalizeDescription(description);
    const perms = normalizePermissions(permissions);
    try {
      const result = await pool.query(
        `INSERT INTO tool_roles (name, description, permissions)
         VALUES ($1, $2, $3::jsonb)
         RETURNING id`,
        [roleName, desc, JSON.stringify(perms)],
      );
      return getToolRole(result.rows[0].id);
    } catch (e) {
      if (e.code === '23505') throw appError('Роль инструмента с таким названием уже существует', 409);
      throw e;
    }
  }

  async function updateToolRole(id, changes = {}) {
    const current = await getToolRole(id);
    const name = changes.name !== undefined ? normalizeRoleName(changes.name) : current.name;
    const description = changes.description !== undefined ? normalizeDescription(changes.description) : current.description;
    const permissions = changes.permissions !== undefined ? normalizePermissions(changes.permissions) : current.permissions;
    try {
      const result = await pool.query(
        `UPDATE tool_roles
         SET name = $2, description = $3, permissions = $4::jsonb, updated_at = now()
         WHERE id = $1
         RETURNING id`,
        [current.id, name, description, JSON.stringify(permissions)],
      );
      if (!result.rowCount) throw appError('Роль инструмента не найдена', 404);
      return getToolRole(current.id);
    } catch (e) {
      if (e.code === '23505') throw appError('Роль инструмента с таким названием уже существует', 409);
      throw e;
    }
  }

  async function deleteToolRole(id) {
    const roleId = Number(id);
    if (!Number.isInteger(roleId) || roleId <= 0) throw appError('Некорректный идентификатор роли');
    const result = await pool.query('DELETE FROM tool_roles WHERE id = $1', [roleId]);
    if (!result.rowCount) throw appError('Роль инструмента не найдена', 404);
    return { ok: true };
  }

  async function listDataRoles() {
    const result = await pool.query(
      `SELECT r.id, r.name, r.description, r.scopes, r.created_at, r.updated_at,
        (SELECT count(*)::int FROM user_data_roles ur WHERE ur.role_id = r.id) AS users_count
       FROM data_roles r
       ORDER BY r.name`,
    );
    return result.rows.map(mapDataRoleRow);
  }

  async function getDataRole(id) {
    const roleId = Number(id);
    if (!Number.isInteger(roleId) || roleId <= 0) throw appError('Некорректный идентификатор роли');
    const result = await pool.query(
      `SELECT r.id, r.name, r.description, r.scopes, r.created_at, r.updated_at,
        (SELECT count(*)::int FROM user_data_roles ur WHERE ur.role_id = r.id) AS users_count
       FROM data_roles r WHERE r.id = $1`,
      [roleId],
    );
    if (!result.rowCount) throw appError('Роль доступа к данным не найдена', 404);
    return mapDataRoleRow(result.rows[0]);
  }

  async function createDataRole({ name, description, scopes } = {}) {
    const roleName = normalizeRoleName(name);
    const desc = normalizeDescription(description);
    const normalizedScopes = normalizeScopes(scopes);
    try {
      const result = await pool.query(
        `INSERT INTO data_roles (name, description, scopes)
         VALUES ($1, $2, $3::jsonb)
         RETURNING id`,
        [roleName, desc, JSON.stringify(normalizedScopes)],
      );
      return getDataRole(result.rows[0].id);
    } catch (e) {
      if (e.code === '23505') throw appError('Роль доступа к данным с таким названием уже существует', 409);
      throw e;
    }
  }

  async function updateDataRole(id, changes = {}) {
    const current = await getDataRole(id);
    const name = changes.name !== undefined ? normalizeRoleName(changes.name) : current.name;
    const description = changes.description !== undefined ? normalizeDescription(changes.description) : current.description;
    const scopes = changes.scopes !== undefined ? normalizeScopes(changes.scopes) : current.scopes;
    try {
      const result = await pool.query(
        `UPDATE data_roles
         SET name = $2, description = $3, scopes = $4::jsonb, updated_at = now()
         WHERE id = $1
         RETURNING id`,
        [current.id, name, description, JSON.stringify(scopes)],
      );
      if (!result.rowCount) throw appError('Роль доступа к данным не найдена', 404);
      return getDataRole(current.id);
    } catch (e) {
      if (e.code === '23505') throw appError('Роль доступа к данным с таким названием уже существует', 409);
      throw e;
    }
  }

  async function deleteDataRole(id) {
    const roleId = Number(id);
    if (!Number.isInteger(roleId) || roleId <= 0) throw appError('Некорректный идентификатор роли');
    const result = await pool.query('DELETE FROM data_roles WHERE id = $1', [roleId]);
    if (!result.rowCount) throw appError('Роль доступа к данным не найдена', 404);
    return { ok: true };
  }

  async function close() {
    await pool.end().catch(() => {});
  }

  return {
    databaseName: dbName,
    ensureUser,
    verifyCredentials,
    getUserAuthz,
    listSessions,
    upsertSession,
    deleteSession,
    clearSessions,
    listUsers,
    getUser,
    createUser,
    updateUser,
    deleteUser,
    listToolRoles,
    createToolRole,
    updateToolRole,
    deleteToolRole,
    listDataRoles,
    createDataRole,
    updateDataRole,
    deleteDataRole,
    close,
  };
}

export { hashPassword, verifyPassword };
