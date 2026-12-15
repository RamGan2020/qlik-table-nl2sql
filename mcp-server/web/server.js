// HTTP-сервис AI-ассистента руководителя: раздаёт веб-интерфейс (public/),
// API сценариев/отчётов и потоковый чат POST /api/chat (NDJSON).
// Запуск: npm run web (из mcp-server/) или node web/server.js

import http from 'node:http';
import { randomUUID } from 'node:crypto';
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

const here = dirname(fileURLToPath(import.meta.url));
const serverRoot = join(here, '..');
const publicDir = join(here, 'public');
const scenariosDir = join(serverRoot, 'scenarios');
const reportsDir = join(serverRoot, 'reports');

dotenv.config({ path: join(serverRoot, '.env'), quiet: true });
dotenv.config({ quiet: true });
initTrace();

const port = Number(process.env.WEB_PORT) || 8787;
const host = process.env.WEB_HOST || '127.0.0.1';
const connectHost = (host === '0.0.0.0' || host === '::' || host === '') ? '127.0.0.1' : host;

let ngrokListener = null;
let publicUrl = null;
let ngrokError = null;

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

function sendJson(res, status, data) {
  if (res.writableEnded) return;
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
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

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname;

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
});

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
      addr: `${connectHost}:${port}`,
      proto: 'http',
      authtoken: token,
    };
    const domain = String(process.env.NGROK_DOMAIN ?? '').trim();
    if (domain) options.domain = domain;
    const basicAuth = String(process.env.NGROK_BASIC_AUTH ?? '').trim();
    if (basicAuth) options.basic_auth = basicAuth;
    ngrokListener = await ngrok.forward(options);
    publicUrl = ngrokListener.url();
    ngrokError = null;
    console.log(`Внешний адрес (ngrok): ${publicUrl}`);
    if (!basicAuth) {
      console.warn('ngrok: внешний доступ открыт без пароля; при необходимости задайте NGROK_BASIC_AUTH=user:password');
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
    console.log(`AI-ассистент руководителя запущен: http://${host}:${port}`);
    console.log(`Модель: ${config.model} · БД: ${config.databaseUrl.replace(/\/\/.*@/, '//***@')}`);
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
  server.close();
  await pool.end().catch(() => {});
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
