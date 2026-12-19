// HTTP-сервис AI-ассистента руководителя: раздаёт веб-интерфейс (public/),
// API сценариев/отчётов и потоковый чат POST /api/chat (NDJSON).
// Запуск: npm run web (из mcp-server/) или node web/server.js

import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { readFile, readdir, stat, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import dotenv from 'dotenv';
import pg from 'pg';
import ngrok from '@ngrok/ngrok';

import { initTrace } from '../src/trace.js';
import { listScenarios } from '../src/scenarios.js';
import { buildNlToSqlRuntime, loadConfig } from '../src/nl2sql.js';
import { renderSemanticBlock } from '../src/semantic.js';
import { createAgent } from './agent.js';
import { buildXlsx } from './xlsx.js';
import { buildPresentation } from './pptx.js';
import { createSemanticSessionStore } from './semantic-session.js';
import { createAuthRateLimiter } from './rate-limit.js';
import { signJwt, verifyJwt } from './jwt.js';
import { ensureTlsCertificate, splitList } from './tls-cert.js';
import { createAppStore } from './app-db.js';

const here = dirname(fileURLToPath(import.meta.url));
const serverRoot = join(here, '..');
const publicDir = join(here, 'public');
const scenariosDir = join(serverRoot, 'scenarios');
const reportsDir = join(serverRoot, 'reports');

dotenv.config({ path: join(serverRoot, '.env'), quiet: true });
dotenv.config({ quiet: true });
initTrace();

const port = Number(process.env.WEB_PORT) || 30001;
const host = process.env.WEB_HOST || '127.0.0.1';
const connectHost = (host === '0.0.0.0' || host === '::' || host === '') ? '127.0.0.1' : host;
const httpsEnabled = !['0', 'false', 'no', 'off'].includes(
  String(process.env.HTTPS_ENABLED ?? '1').trim().toLowerCase(),
);
const protocol = httpsEnabled ? 'https' : 'http';
const tlsCert = httpsEnabled
  ? await ensureTlsCertificate({
      serverRoot,
      certPath: process.env.HTTPS_CERT_PATH,
      keyPath: process.env.HTTPS_KEY_PATH,
      extraIps: splitList(process.env.HTTPS_SAN_IPS),
      extraDns: splitList(process.env.HTTPS_SAN_DNS),
    })
  : null;

let ngrokListener = null;
let publicUrl = null;
let ngrokError = null;

function safeEqual(a, b) {
  const left = Buffer.from(String(a), 'utf8');
  const right = Buffer.from(String(b), 'utf8');
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

const authUser = String(process.env.WEB_AUTH_USER ?? '').trim();
const authPassword = String(process.env.WEB_AUTH_PASSWORD ?? '');
if (!authUser || !authPassword) {
  console.error('Ошибка запуска: задайте WEB_AUTH_USER и WEB_AUTH_PASSWORD в mcp-server/.env (авторизация обязательна).');
  process.exit(1);
}

const jwtSecret = String(process.env.JWT_SECRET ?? '').trim();
if (jwtSecret.length < 32) {
  console.error('Ошибка запуска: задайте JWT_SECRET в mcp-server/.env (секрет длиной не менее 32 символов).');
  process.exit(1);
}

// Отдельная БД приложения (пользователи инструмента и история чатов), не БД аналитики.
let appStore;
try {
  appStore = await createAppStore({
    databaseUrl: process.env.APP_DATABASE_URL,
    adminUrl: process.env.APP_DATABASE_ADMIN_URL,
    initialUser: authUser,
    initialPassword: authPassword,
    logger: console,
  });
} catch (e) {
  console.error(`Ошибка запуска БД приложения: ${e.message}`);
  process.exit(1);
}

const authMaxAttempts = Math.max(1, Number(process.env.AUTH_MAX_ATTEMPTS) || 10);
const authWindowMinutes = Math.max(1, Number(process.env.AUTH_WINDOW_MINUTES) || 15);
const authLockoutSeconds = Math.max(1, Number(process.env.AUTH_LOCKOUT_SECONDS) || 60);
const SESSION_COOKIE = 'ai_session';
const authSessionTtlMinutes = Math.max(5, Number(process.env.AUTH_SESSION_TTL_MINUTES) || 12 * 60);
const authSessionTtlMs = authSessionTtlMinutes * 60 * 1000;

// Отозванные JWT (jti -> expiresAt): попадают сюда при выходе и живут до истечения exp.
// Активные SSE-подключения синхронизации истории: username -> Set<ServerResponse>.
const historyEventClients = new Map();

function getClientId(req) {
  const value = req.headers['x-client-id'];
  return typeof value === 'string' ? value.trim().slice(0, 100) : null;
}

function sendHistoryEvent(username, event, data) {
  const clients = historyEventClients.get(username);
  if (!clients || !clients.size) return;
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const client of [...clients]) {
    try {
      if (client.writableEnded || client.destroyed) {
        clients.delete(client);
        continue;
      }
      client.write(payload);
    } catch {
      clients.delete(client);
    }
  }
  if (!clients.size) historyEventClients.delete(username);
}

function handleHistoryEvents(req, res, session) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write(': connected\n\n');
  let clients = historyEventClients.get(session.user);
  if (!clients) {
    clients = new Set();
    historyEventClients.set(session.user, clients);
  }
  clients.add(res);
  const pingTimer = setInterval(() => {
    try {
      if (!res.writableEnded) res.write(': ping\n\n');
    } catch {
      // соединение закроется обработчиком close
    }
  }, 25000);
  pingTimer.unref?.();
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    clearInterval(pingTimer);
    const set = historyEventClients.get(session.user);
    if (set) {
      set.delete(res);
      if (!set.size) historyEventClients.delete(session.user);
    }
  };
  req.on('close', cleanup);
  res.on('close', cleanup);
  res.on('error', cleanup);
}

const revokedJwts = new Map();

function cleanupRevokedJwts() {
  const now = Date.now();
  for (const [jti, expiresAt] of revokedJwts) {
    if (expiresAt <= now) revokedJwts.delete(jti);
  }
  while (revokedJwts.size > 5000) {
    const oldest = revokedJwts.keys().next().value;
    if (oldest === undefined) break;
    revokedJwts.delete(oldest);
  }
}

const authLimiter = createAuthRateLimiter({
  maxAttempts: authMaxAttempts,
  windowMs: authWindowMinutes * 60 * 1000,
  lockoutMs: authLockoutSeconds * 1000,
});
setInterval(() => {
  authLimiter.sweep();
  cleanupRevokedJwts();
}, Math.min(authWindowMinutes * 60 * 1000, 10 * 60 * 1000)).unref();

function parseCookies(req) {
  const header = req.headers.cookie;
  if (typeof header !== 'string' || !header) return {};
  const out = {};
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const key = part.slice(0, idx).trim();
    if (!key) continue;
    const raw = part.slice(idx + 1).trim();
    try {
      out[key] = decodeURIComponent(raw);
    } catch {
      out[key] = raw;
    }
  }
  return out;
}

function getSessionToken(req) {
  const cookieToken = parseCookies(req)[SESSION_COOKIE];
  if (typeof cookieToken === 'string' && cookieToken) return cookieToken;
  const auth = req.headers.authorization;
  if (typeof auth === 'string') {
    const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (match) return match[1].trim();
  }
  return '';
}

function getSession(req) {
  const token = getSessionToken(req);
  if (!token) return null;
  const payload = verifyJwt(token, jwtSecret);
  if (!payload) return null;
  if (payload.sub !== authUser) return null;
  if (revokedJwts.has(payload.jti)) return null;
  return {
    token,
    user: payload.sub,
    jti: payload.jti,
    issuedAt: payload.iat * 1000,
    expiresAt: payload.exp * 1000,
  };
}

function issueAuthToken(user) {
  const ttlSeconds = Math.floor(authSessionTtlMs / 1000);
  return signJwt({ sub: user, secret: jwtSecret, expiresInSec: ttlSeconds });
}

function revokeSession(req) {
  const session = getSession(req);
  if (!session) return;
  revokedJwts.set(session.jti, session.expiresAt);
  cleanupRevokedJwts();
}

function isHttpsRequest(req) {
  if (req.socket?.encrypted) return true;
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  return proto === 'https';
}

function sessionCookie(token, req, maxAgeSeconds) {
  const parts = [
    `${SESSION_COOKIE}=${token}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAgeSeconds}`,
  ];
  if (isHttpsRequest(req)) parts.push('Secure');
  return parts.join('; ');
}

function normalizeIp(ip) {
  const value = String(ip || '').trim();
  return value.startsWith('::ffff:') ? value.slice(7) : value;
}

function getClientIp(req) {
  const raw = normalizeIp(req.socket?.remoteAddress || 'unknown');
  const isLoopback = raw === '127.0.0.1' || raw === '::1' || raw === 'localhost';
  const forwarded = req.headers['x-forwarded-for'];
  if (ngrokListener && isLoopback && typeof forwarded === 'string') {
    const parts = forwarded.split(',').map((part) => part.trim()).filter(Boolean);
    if (parts.length) return normalizeIp(parts[parts.length - 1]);
  }
  return raw;
}

async function checkCredentials(username, password) {
  return appStore.verifyCredentials(username, password);
}

const config = loadConfig();

const pool = new pg.Pool({
  connectionString: config.databaseUrl,
  max: 4,
  options: '-c default_transaction_read_only=on -c statement_timeout=15000',
});
pool.on('error', () => {});

const activeRuntime = buildNlToSqlRuntime({ pool });
await activeRuntime.refreshSchema();

// Семантическое ядро для верхнего агента: снимок фиксируется один раз при первом
// запросе новой веб-сессии и переиспользуется в её дальнейших сообщениях.
const semanticSessions = createSemanticSessionStore({
  getSemantic: () => activeRuntime.getSemantic(),
  render: renderSemanticBlock,
  ttlMs: Math.max(60000, Number(process.env.AGENT_SESSION_TTL_MS) || 24 * 60 * 60 * 1000),
  maxSessions: Math.max(10, Number(process.env.AGENT_SESSION_MAX) || 200),
});

// Временное хранилище результатов для выгрузки в Excel (ключ — exportId из ответа инструмента).
// Не хранит данные на диске и очищается по TTL, чтобы не расти бесконечно.
const exportsStore = new Map();
const EXPORT_TTL_MS = Math.max(60000, Number(process.env.EXPORT_TTL_MS) || 2 * 60 * 60 * 1000);
const EXPORT_MAX = Math.max(10, Number(process.env.EXPORT_MAX_ITEMS) || 300);

function cleanupExports() {
  const now = Date.now();
  for (const [id, entry] of exportsStore) {
    if (now - entry.createdAt > EXPORT_TTL_MS) exportsStore.delete(id);
  }
  while (exportsStore.size > EXPORT_MAX) {
    const oldest = exportsStore.keys().next().value;
    if (oldest === undefined) break;
    exportsStore.delete(oldest);
  }
}

function registerExport({ columns, rows, sheetName = 'Данные', filename = 'export' }) {
  cleanupExports();
  const id = randomUUID().replace(/-/g, '');
  const stamp = new Date().toISOString().slice(0, 19).replace(/[-:T]/g, '').replace(/^(\d{8})(\d{6})$/, '$1-$2');
  const base = String(filename).replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'export';
  exportsStore.set(id, {
    columns: Array.isArray(columns) ? columns : [],
    rows: Array.isArray(rows) ? rows : [],
    sheetName: String(sheetName || 'Данные'),
    filename: `${base}-${stamp}.xlsx`,
    createdAt: Date.now(),
  });
  return id;
}

function getExport(id) {
  cleanupExports();
  return exportsStore.get(id) || null;
}

const agent = createAgent({
  runtime: activeRuntime,
  pool,
  scenariosDir,
  reportsDir,
  registerExport,
});

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function sendJson(res, status, data, extraHeaders = {}) {
  if (res.writableEnded) return;
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function sendText(res, status, text, contentType = 'text/plain; charset=utf-8') {
  if (res.writableEnded) return;
  res.writeHead(status, {
    'Content-Type': contentType,
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(text),
  });
  res.end(text);
}

function readBody(req, limit = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('Слишком большой запрос'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function serveStatic(res, relPath) {
  const normalized = relPath === '/' || relPath === '' ? '/index.html' : relPath;
  if (!/^\/[A-Za-z0-9._/-]+$/.test(normalized) || normalized.includes('..')) {
    sendText(res, 404, 'Not found');
    return;
  }
  const file = join(publicDir, normalized.slice(1));
  if (basename(file) !== normalized.slice(1)) {
    sendText(res, 404, 'Not found');
    return;
  }
  try {
    const data = await readFile(file);
    const ext = normalized.slice(normalized.lastIndexOf('.'));
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
      'Content-Length': data.length,
    });
    res.end(data);
  } catch {
    sendText(res, 404, 'Not found');
  }
}

async function listRecentReports(limit = 12) {
  try {
    const files = (await readdir(reportsDir)).filter((f) => /\.html$/i.test(f));
    const items = await Promise.all(files.map(async (name) => {
      const info = await stat(join(reportsDir, name));
      return {
        name,
        url: `/reports/${encodeURIComponent(name)}`,
        size: info.size,
        mtime: info.mtime.toISOString(),
      };
    }));
    items.sort((a, b) => (a.mtime < b.mtime ? 1 : -1));
    return items.slice(0, limit);
  } catch {
    return [];
  }
}

function parseReportName(encodedName) {
  let name;
  try {
    name = decodeURIComponent(encodedName);
  } catch {
    return null;
  }
  if (!/^[A-Za-z0-9._-]+\.html$/.test(name) || basename(name) !== name) {
    return null;
  }
  return name;
}

async function serveReport(res, encodedName) {
  const name = parseReportName(encodedName);
  if (!name) {
    sendText(res, 404, 'Отчёт не найден');
    return;
  }
  try {
    const data = await readFile(join(reportsDir, name));
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Length': data.length,
    });
    res.end(data);
  } catch {
    sendText(res, 404, 'Отчёт не найден');
  }
}

async function handleChat(req, res) {
  let payload;
  try {
    const raw = await readBody(req);
    payload = raw ? JSON.parse(raw) : {};
  } catch (e) {
    sendJson(res, 400, { error: `Некорректный JSON запроса: ${e.message}` });
    return;
  }
  if (!Array.isArray(payload.messages) || !payload.messages.length) {
    sendJson(res, 400, { error: 'Поле messages должно быть непустым массивом' });
    return;
  }
  if (!config.apiKey) {
    sendJson(res, 503, { error: 'Не задан MOONSHOT_API_KEY в mcp-server/.env' });
    return;
  }

  res.writeHead(200, {
    'Content-Type': 'application/x-ndjson; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  if (typeof res.flushHeaders === 'function') res.flushHeaders();

  const abortController = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) abortController.abort();
  });

  const emit = (event) => {
    if (res.writableEnded || res.destroyed) return;
    try {
      res.write(`${JSON.stringify(event)}\n`);
    } catch {
      // клиент отключился
    }
  };

  try {
    const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId : null;
    const semanticBlock = semanticSessions.get(sessionId);
    await agent({
      messages: payload.messages,
      emit,
      signal: abortController.signal,
      allowScenario: payload.allowScenario === true,
      semanticBlock,
    });
  } catch (e) {
    if (e.name !== 'AbortError') {
      emit({ type: 'error', message: e.message || 'Неизвестная ошибка агента' });
    }
  } finally {
    emit({ type: 'done' });
    if (!res.writableEnded) res.end();
  }
}

async function handleLogin(req, res) {
  const clientIp = getClientIp(req);
  const limit = authLimiter.check(clientIp);
  if (!limit.allowed) {
    sendJson(res, 429, {
      error: `Слишком много неудачных попыток входа. Повторите через ${limit.retryAfterSec} с.`,
      retryAfterSec: limit.retryAfterSec,
    }, { 'Retry-After': String(limit.retryAfterSec) });
    return;
  }
  let payload;
  try {
    const raw = await readBody(req, 16 * 1024);
    payload = raw ? JSON.parse(raw) : {};
  } catch (e) {
    sendJson(res, 400, { error: `Некорректный запрос: ${e.message}` });
    return;
  }
  const username = typeof payload.username === 'string' ? payload.username.trim() : '';
  const password = typeof payload.password === 'string' ? payload.password : '';
  if (!(await checkCredentials(username, password))) {
    const result = authLimiter.recordFailure(clientIp);
    if (result.locked) {
      console.warn(`[auth] IP ${clientIp}: ${authMaxAttempts} неудачных попыток входа — блокировка на ${authLockoutSeconds} с.`);
      sendJson(res, 429, {
        error: `Слишком много неудачных попыток входа. Повторите через ${result.retryAfterSec} с.`,
        retryAfterSec: result.retryAfterSec,
      }, { 'Retry-After': String(result.retryAfterSec) });
      return;
    }
    sendJson(res, 401, {
      error: `Неверный логин или пароль. Осталось попыток: ${result.remaining}.`,
      remaining: result.remaining,
    });
    return;
  }
  authLimiter.reset(clientIp);
  const issued = issueAuthToken(authUser);
  sendJson(res, 200, {
    ok: true,
    user: authUser,
    token: issued.token,
    tokenType: 'Bearer',
    expiresAt: new Date(issued.expiresAt).toISOString(),
    expiresIn: issued.expiresIn,
  }, {
    'Set-Cookie': sessionCookie(issued.token, req, issued.expiresIn),
  });
}

function handleLogout(req, res) {
  revokeSession(req);
  sendJson(res, 200, { ok: true }, {
    'Set-Cookie': sessionCookie('', req, 0),
  });
}

async function serveLoginPage(req, res) {
  const existing = getSession(req);
  if (existing) {
    res.writeHead(302, { Location: '/', 'Cache-Control': 'no-store', 'Content-Length': 0 });
    res.end();
    return;
  }
  try {
    const data = await readFile(join(publicDir, 'login.html'));
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Length': data.length,
    });
    res.end(data);
  } catch {
    sendText(res, 500, 'Страница входа не найдена');
  }
}

async function handleRequest(req, res) {
  try {
    const url = new URL(req.url, `${protocol}://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname;

    if (req.method === 'GET' && pathname === '/login') {
      await serveLoginPage(req, res);
      return;
    }

    if (req.method === 'GET' && pathname === '/api/login/status') {
      const limit = authLimiter.check(getClientIp(req));
      sendJson(res, 200, {
        locked: !limit.allowed,
        retryAfterSec: limit.allowed ? 0 : limit.retryAfterSec,
        remaining: limit.allowed ? limit.remaining : 0,
        maxAttempts: authMaxAttempts,
        lockoutSeconds: authLockoutSeconds,
      });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/login') {
      await handleLogin(req, res);
      return;
    }

    if (req.method === 'POST' && pathname === '/api/logout') {
      handleLogout(req, res);
      return;
    }

    const session = getSession(req);
    if (!session) {
      if (pathname.startsWith('/api/')) {
        sendJson(res, 401, { error: 'Требуется авторизация' });
      } else {
        res.writeHead(302, {
          Location: '/login',
          'Cache-Control': 'no-store',
          'Content-Length': 0,
        });
        res.end();
      }
      return;
    }

    if (req.method === 'GET' && pathname === '/api/history') {
      try {
        sendJson(res, 200, { sessions: await appStore.listSessions(session.user) });
      } catch (e) {
        sendJson(res, 500, { error: `Не удалось загрузить историю: ${e.message}` });
      }
      return;
    }

    if (req.method === 'DELETE' && pathname === '/api/history') {
      try {
        const deleted = await appStore.clearSessions(session.user);
        sendHistoryEvent(session.user, 'history-cleared', { origin: getClientId(req) });
        sendJson(res, 200, { ok: true, deleted });
      } catch (e) {
        sendJson(res, 500, { error: `Не удалось очистить историю: ${e.message}` });
      }
      return;
    }

    if (req.method === 'GET' && pathname === '/api/history/events') {
      handleHistoryEvents(req, res, session);
      return;
    }

    if (pathname.startsWith('/api/history/')) {
      let id;
      try {
        id = decodeURIComponent(pathname.slice('/api/history/'.length));
      } catch {
        sendJson(res, 400, { error: 'Некорректный идентификатор чата' });
        return;
      }
      if (!/^[A-Za-z0-9_-]{1,100}$/.test(id)) {
        sendJson(res, 400, { error: 'Некорректный идентификатор чата' });
        return;
      }
      if (req.method === 'PUT') {
        let payload;
        try {
          const raw = await readBody(req, 12 * 1024 * 1024);
          payload = raw ? JSON.parse(raw) : {};
        } catch (e) {
          sendJson(res, 400, { error: `Некорректный JSON запроса: ${e.message}` });
          return;
        }
        if (!payload || typeof payload !== 'object' || !Array.isArray(payload.items)) {
          sendJson(res, 400, { error: 'Ожидается объект чата с массивом items' });
          return;
        }
        try {
          const saved = await appStore.upsertSession(session.user, {
            id,
            title: payload.title,
            createdAt: payload.createdAt,
            updatedAt: payload.updatedAt,
            items: payload.items,
          });
          sendHistoryEvent(session.user, 'session-updated', {
            session: saved,
            origin: getClientId(req),
          });
          sendJson(res, 200, { ok: true, session: saved });
        } catch (e) {
          sendJson(res, /Слишком большой/.test(e.message) ? 413 : 500, {
            error: `Не удалось сохранить чат: ${e.message}`,
          });
        }
        return;
      }
      if (req.method === 'DELETE') {
        try {
          await appStore.deleteSession(session.user, id);
          sendHistoryEvent(session.user, 'session-deleted', { id, origin: getClientId(req) });
          sendJson(res, 200, { ok: true });
        } catch (e) {
          sendJson(res, 500, { error: `Не удалось удалить чат: ${e.message}` });
        }
        return;
      }
      sendJson(res, 405, { error: 'Метод не поддерживается' });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/health') {
      let dbOk = false;
      try {
        await pool.query('SELECT 1');
        dbOk = true;
      } catch {
        dbOk = false;
      }
      sendJson(res, 200, {
        ok: true,
        service: 'qlik-table-agent',
        model: config.model,
        llmConfigured: Boolean(config.apiKey),
        dbOk,
        publicUrl,
      });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/scenarios') {
      try {
        sendJson(res, 200, { scenarios: listScenarios(scenariosDir) });
      } catch (e) {
        sendJson(res, 500, { error: `Не удалось загрузить сценарии: ${e.message}` });
      }
      return;
    }

    if (req.method === 'GET' && pathname === '/api/reports') {
      sendJson(res, 200, { reports: await listRecentReports() });
      return;
    }

    if (req.method === 'DELETE' && pathname === '/api/reports') {
      try {
        const files = (await readdir(reportsDir)).filter((f) => /\.html$/i.test(f));
        let deleted = 0;
        for (const f of files) {
          try {
            await unlink(join(reportsDir, f));
            deleted += 1;
          } catch {
            // файл мог быть удалён параллельно
          }
        }
        sendJson(res, 200, { ok: true, deleted });
      } catch (e) {
        sendJson(res, 500, { error: `Не удалось очистить отчёты: ${e.message}` });
      }
      return;
    }

    if (req.method === 'DELETE' && pathname.startsWith('/api/reports/')) {
      const name = parseReportName(pathname.slice('/api/reports/'.length));
      if (!name) {
        sendJson(res, 404, { error: 'Отчёт не найден' });
        return;
      }
      try {
        await unlink(join(reportsDir, name));
        sendJson(res, 200, { ok: true });
      } catch (e) {
        if (e.code === 'ENOENT') sendJson(res, 404, { error: 'Отчёт не найден' });
        else sendJson(res, 500, { error: `Не удалось удалить отчёт: ${e.message}` });
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/chat') {
      await handleChat(req, res);
      return;
    }

    if (req.method === 'POST' && pathname === '/api/pptx') {
      let payload;
      try {
        const raw = await readBody(req, 8 * 1024 * 1024);
        payload = raw ? JSON.parse(raw) : {};
      } catch (e) {
        sendJson(res, 400, { error: `Некорректный JSON запроса: ${e.message}` });
        return;
      }
      const content = typeof payload.content === 'string' ? payload.content : '';
      const question = typeof payload.question === 'string' ? payload.question : '';
      const tools = Array.isArray(payload.tools) ? payload.tools : [];
      if (!content.trim() && !tools.length) {
        sendJson(res, 400, { error: 'Нет ответа для формирования презентации' });
        return;
      }
      try {
        const buffer = await buildPresentation({ question, content, tools, scenariosDir });
        const stamp = new Date().toISOString().slice(0, 19).replace(/[-:T]/g, '').replace(/^(\d{8})(\d{6})$/, '$1-$2');
        res.writeHead(200, {
          'Content-Type': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
          'Content-Disposition': `attachment; filename="presentation-${stamp}.pptx"`,
          'Content-Length': buffer.length,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(buffer);
      } catch (e) {
        sendJson(res, 500, { error: `Не удалось сформировать презентацию: ${e.message}` });
      }
      return;
    }

    if (req.method === 'GET' && pathname.startsWith('/api/export/')) {
      const raw = pathname.slice('/api/export/'.length);
      const id = raw.replace(/\.xlsx$/i, '');
      if (!/^[a-f0-9]{32}$/.test(id)) {
        sendJson(res, 404, { error: 'Экспорт не найден' });
        return;
      }
      const entry = getExport(id);
      if (!entry) {
        sendJson(res, 404, { error: 'Экспорт не найден или устарел. Выполните запрос заново.' });
        return;
      }
      const buffer = buildXlsx({
        columns: entry.columns,
        rows: entry.rows,
        sheetName: entry.sheetName,
      });
      res.writeHead(200, {
        'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'Content-Disposition': `attachment; filename="${entry.filename}"`,
        'Content-Length': buffer.length,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(buffer);
      return;
    }

    if (req.method === 'GET' && pathname.startsWith('/reports/')) {
      await serveReport(res, pathname.slice('/reports/'.length));
      return;
    }

    if (req.method === 'GET' && !pathname.startsWith('/api/')) {
      await serveStatic(res, pathname);
      return;
    }

    sendJson(res, 404, { error: 'Not found' });
  } catch (e) {
    if (!res.headersSent) {
      sendJson(res, 500, { error: `Внутренняя ошибка сервера: ${e.message}` });
    } else if (!res.writableEnded) {
      res.end();
    }
  }
}

let server;
let appHttpServer = null;
let redirectHttpServer = null;

if (httpsEnabled) {
  // На одном порту принимаем и TLS, и обычный HTTP:
  // TLS-соединения терминируются и идут в приложение, HTTP получает 308 -> https://...
  appHttpServer = http.createServer(handleRequest);
  redirectHttpServer = http.createServer((req, res) => {
    const hostHeader = req.headers.host;
    let targetHost = hostHeader || `${connectHost}:${port}`;
    if (!/:\d+$/.test(targetHost) && !targetHost.startsWith('[') && port !== 443) {
      targetHost = `${targetHost}:${port}`;
    }
    const location = `https://${targetHost}${req.url || '/'}`;
    const body = `Redirecting to ${location}`;
    res.writeHead(308, {
      Location: location,
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Length': Buffer.byteLength(body),
    });
    res.end(body);
  });

  const secureContext = tls.createSecureContext({ key: tlsCert.key, cert: tlsCert.cert });
  server = net.createServer((socket) => {
    socket.on('error', () => {});
    socket.setTimeout(30000, () => socket.destroy());
    socket.once('readable', () => {
      let firstByte;
      try {
        firstByte = socket.read(1);
      } catch {
        socket.destroy();
        return;
      }
      if (!firstByte || !firstByte.length) {
        socket.destroy();
        return;
      }
      socket.setTimeout(0);
      socket.unshift(firstByte);
      if (firstByte[0] === 0x16) {
        const secureSocket = new tls.TLSSocket(socket, {
          isServer: true,
          secureContext,
          requestCert: false,
        });
        secureSocket.on('error', () => {});
        appHttpServer.emit('connection', secureSocket);
      } else {
        redirectHttpServer.emit('connection', socket);
      }
    });
  });
} else {
  server = http.createServer(handleRequest);
}

function ngrokEnabled() {
  const raw = String(process.env.NGROK_ENABLED ?? '1').trim().toLowerCase();
  return !['0', 'false', 'no', 'off'].includes(raw);
}

async function startNgrokTunnel() {
  if (!ngrokEnabled()) {
    console.log('ngrok: туннель отключён (NGROK_ENABLED=0)');
    return;
  }
  const token = String(process.env.NGROK_AUTHTOKEN ?? '').trim();
  if (!token) {
    ngrokError = 'NGROK_AUTHTOKEN не задан';
    console.warn('ngrok: туннель не запущен — укажите NGROK_AUTHTOKEN в mcp-server/.env (токен: https://dashboard.ngrok.com/get-started/your-authtoken)');
    return;
  }
  try {
    const options = {
      addr: httpsEnabled ? `https://${connectHost}:${port}` : `${connectHost}:${port}`,
      proto: 'http',
      authtoken: token,
    };
    if (httpsEnabled) options.verify_upstream_tls = false;
    const domain = String(process.env.NGROK_DOMAIN ?? '').trim();
    if (domain) options.domain = domain;
    const basicAuth = String(process.env.NGROK_BASIC_AUTH ?? '').trim();
    if (basicAuth) options.basic_auth = basicAuth;
    ngrokListener = await ngrok.forward(options);
    publicUrl = ngrokListener.url();
    ngrokError = null;
    console.log(`Внешний адрес (ngrok): ${publicUrl}`);
    if (!basicAuth) {
      console.warn('ngrok: внешний доступ открыт без дополнительного пароля ngrok (действует авторизация приложения по логину/паролю)');
    }
  } catch (e) {
    ngrokError = e.message;
    ngrokListener = null;
    publicUrl = null;
    console.warn(`ngrok: не удалось поднять туннель: ${e.message}`);
  }
}

await new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(port, host, () => {
    console.log(`AI-ассистент руководителя запущен: ${protocol}://${host}:${port}`);
    if (host === '0.0.0.0') console.log(`Локальный адрес: ${protocol}://127.0.0.1:${port}`);
    if (tlsCert) {
      console.log(`HTTPS: ${tlsCert.generated ? 'сгенерирован самоподписанный сертификат' : 'используется сертификат'} ${tlsCert.certFile}`);
      console.log('HTTP→HTTPS: обычный HTTP на этом же порту перенаправляется (308) на https://');
    } else {
      console.log('HTTPS: отключён (HTTPS_ENABLED=0) — трафик передаётся по HTTP без шифрования');
    }
    console.log(`Модель: ${config.model} · БД аналитики: ${config.databaseUrl.replace(/\/\/.*@/, '//***@')}`);
    console.log(`БД приложения (пользователи и история): ${appStore.databaseName}`);
    console.log(`Авторизация (JWT HS256 + cookie): включена, пользователь: ${authUser}, срок токена ${authSessionTtlMinutes} мин.`);
    console.log(`Защита входа: ${authMaxAttempts} неудачных попыток -> блокировка на ${authLockoutSeconds} с.`);
    resolve();
  });
});
await startNgrokTunnel();

let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  if (ngrokListener) {
    await ngrokListener.close().catch(() => {});
    ngrokListener = null;
  }
  for (const clients of historyEventClients.values()) {
    for (const client of clients) {
      try { client.end(); } catch { /* ignore */ }
    }
  }
  historyEventClients.clear();
  server.close();
  await appStore.close().catch(() => {});
  await pool.end().catch(() => {});
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
