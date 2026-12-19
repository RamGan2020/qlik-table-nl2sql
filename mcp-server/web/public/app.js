// Веб-интерфейс AI-ассистента: чат с потоковыми событиями агента
// (статусы, вызовы инструментов, карточки KPI/рекомендаций/таблиц), сценарии,
// история чатов и последние отчёты.

const STORAGE_KEY = 'qlik_agent_sessions_v1';
const SIDEBAR_STATE_KEY = 'qlik_agent_sidebar_v2';
const SIDEBAR_WIDTH_KEY = 'qlik_agent_sidebar_width_v1';
const SIDEBAR_HIDDEN_KEY = 'qlik_agent_sidebar_hidden_v1';
const SIDEBAR_DEFAULT_WIDTH = 310;
const SIDEBAR_MIN_WIDTH = 240;
const SIDEBAR_MAX_WIDTH = 520;
const MAX_SESSIONS = 20;
const CLIENT_ID = `web_${globalThis.crypto?.randomUUID?.() || `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`}`;

const QUICK_PROMPTS = [
  {
    title: 'Обзор продаж за 2026',
    desc: 'KPI, каналы, динамика и рекомендации',
    prompt: 'Сделай обзор продаж и рекомендации за 2026 год.',
    scenario: true,
  },
  {
    title: 'Эффективность каналов',
    desc: 'Выручка, сроки, ипотека и выполнение плана',
    prompt: 'Какие каналы продаж самые эффективные в 2026 году? Сравни выручку, число сделок, средний срок продажи и выполнение плана.',
  },
  {
    title: 'План и факт по ЖК',
    desc: 'Где перевыполняем и где отстаём',
    prompt: 'Сравни план и факт продаж по объектам (ЖК) за 2026 год и назови отстающие.',
  },
  {
    title: 'Запас квартир',
    desc: 'Остаток и скорость продаж по проектам',
    prompt: 'Где самый высокий запас свободных квартир и на сколько месяцев хватит остатка при текущем темпе продаж?',
  },
];

const ICONS = {
  chart: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19V5"/><path d="M4 19h16"/><rect x="8" y="11" width="3" height="5" rx=".5"/><rect x="13" y="7" width="3" height="9" rx=".5"/></svg>',
  db: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><ellipse cx="12" cy="5" rx="7" ry="3"/><path d="M5 5v6c0 1.7 3.1 3 7 3s7-1.3 7-3V5"/><path d="M5 11v6c0 1.7 3.1 3 7 3s7-1.3 7-3v-6"/></svg>',
  list: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 6h12M8 12h12M8 18h12"/><circle cx="4" cy="6" r="1"/><circle cx="4" cy="12" r="1"/><circle cx="4" cy="18" r="1"/></svg>',
  check: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>',
  alert: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 9v4m0 4h.01M10.3 3.9 2.6 17a2 2 0 0 0 1.7 3h15.4a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z"/></svg>',
};

const state = {
  sessions: [],
  currentId: null,
  scenarios: [],
  reportsCount: 0,
  sidebarCollapsed: { scenarios: true, quick: true, history: true, reports: true },
  sidebarWidth: SIDEBAR_DEFAULT_WIDTH,
  sidebarHidden: false,
  streaming: false,
  abortController: null,
  profile: null,
};

const el = {
  app: document.querySelector('.app'),
  sidebar: document.getElementById('sidebar'),
  sidebarResizer: document.getElementById('sidebarResizer'),
  sidebarOverlay: document.getElementById('sidebarOverlay'),
  menuBtn: document.getElementById('menuBtn'),
  newChatBtn: document.getElementById('newChatBtn'),
  scenariosList: document.getElementById('scenariosList'),
  quickPrompts: document.getElementById('quickPrompts'),
  historyList: document.getElementById('historyList'),
  reportsList: document.getElementById('reportsList'),
  llmDot: document.getElementById('llmDot'),
  llmStatus: document.getElementById('llmStatus'),
  dbDot: document.getElementById('dbDot'),
  dbStatus: document.getElementById('dbStatus'),
  publicDot: document.getElementById('publicDot'),
  publicStatus: document.getElementById('publicStatus'),
  chatTitle: document.getElementById('chatTitle'),
  modelBadge: document.getElementById('modelBadge'),
  profileBtn: document.getElementById('profileBtn'),
  profileMenu: document.getElementById('profileMenu'),
  profileAvatar: document.getElementById('profileAvatar'),
  profileName: document.getElementById('profileName'),
  profileUsername: document.getElementById('profileUsername'),
  profileSuperBadge: document.getElementById('profileSuperBadge'),
  profileToolRoles: document.getElementById('profileToolRoles'),
  profileDataRoles: document.getElementById('profileDataRoles'),
  profilePermissionsSummary: document.getElementById('profilePermissionsSummary'),
  profilePermissionsList: document.getElementById('profilePermissionsList'),
  profileDataScopesSummary: document.getElementById('profileDataScopesSummary'),
  profileDataScopesList: document.getElementById('profileDataScopesList'),
  profileAdminLink: document.getElementById('profileAdminLink'),
  composerDenied: document.getElementById('composerDenied'),
  logoutBtn: document.getElementById('logoutBtn'),
  chatScroll: document.getElementById('chatScroll'),
  chatInner: document.getElementById('chatInner'),
  composerForm: document.getElementById('composerForm'),
  messageInput: document.getElementById('messageInput'),
  sendBtn: document.getElementById('sendBtn'),
  stopBtn: document.getElementById('stopBtn'),
  floatingTooltip: document.getElementById('floatingTooltip'),
};

// ---------------- Utils ----------------

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[c]));
}

function truncate(text, max = 70) {
  const s = String(text ?? '');
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function formatCell(value) {
  if (value === null || value === undefined || value === '') return '—';
  if (typeof value === 'boolean') return value ? 'Да' : 'Нет';
  if (typeof value === 'number') {
    return Number.isFinite(value)
      ? value.toLocaleString('ru-RU', { maximumFractionDigits: 2 })
      : '—';
  }
  const s = String(value);
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(s)) return s.slice(0, 10);
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s).toLocaleString('ru-RU', { maximumFractionDigits: 2 });
  return s;
}

function newId() {
  return `s_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function nowIso() {
  return new Date().toISOString();
}

function scrollBottom() {
  requestAnimationFrame(() => {
    el.chatScroll.scrollTop = el.chatScroll.scrollHeight;
  });
}

// ---------------- Markdown ----------------

function renderMarkdown(text) {
  if (!text) return '';
  const blocks = [];
  let src = String(text).replace(/\r\n/g, '\n');
  src = src.replace(/```[a-zA-Z0-9_-]*\n?([\s\S]*?)```/g, (_, code) => {
    const token = `\u0000CODE${blocks.length}\u0000`;
    blocks.push(`<pre><code>${escapeHtml(code.replace(/\n$/, ''))}</code></pre>`);
    return token;
  });

  let html = escapeHtml(src);
  html = html.replace(/`([^`\n]+)`/g, '<code>$1</code>');
  html = html.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  html = html.replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,!?:;]|$)/g, '$1<em>$2</em>');
  html = html.replace(
    /\[([^\]]+)\]\(((?:https?:\/\/|\/)[^)\s]+)\)/g,
    (_, label, url) => `<a href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`,
  );

  const lines = html.split('\n');
  const out = [];
  let listType = null;
  let para = [];

  const flushPara = () => {
    if (para.length) {
      out.push(`<p>${para.join('<br>')}</p>`);
      para = [];
    }
  };
  const closeList = () => {
    if (listType) {
      out.push(listType === 'ul' ? '</ul>' : '</ol>');
      listType = null;
    }
  };

  const isTableSeparator = (line) => /^\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?$/.test(line);
  const splitTableRow = (line) => line.replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();
    if (/^\u0000CODE\d+\u0000$/.test(trimmed)) {
      flushPara();
      closeList();
      out.push(trimmed);
      continue;
    }
    if (!trimmed) {
      flushPara();
      closeList();
      continue;
    }
    // Markdown-таблица: строка с | и следующая строка-разделитель |---|---|
    if (trimmed.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1].trim())) {
      flushPara();
      closeList();
      const headers = splitTableRow(trimmed);
      const bodyRows = [];
      i += 1;
      while (i + 1 < lines.length) {
        const next = lines[i + 1].trim();
        if (!next || !next.includes('|')) break;
        i += 1;
        bodyRows.push(splitTableRow(next));
      }
      const thead = headers.map((c) => `<th>${c}</th>`).join('');
      const tbody = bodyRows.map((row) => (
        `<tr>${headers.map((_, ci) => `<td>${row[ci] ?? ''}</td>`).join('')}</tr>`
      )).join('');
      out.push(`<div class="result-table-wrap"><table class="result-table"><thead><tr>${thead}</tr></thead><tbody>${tbody}</tbody></table></div>`);
      continue;
    }
    const heading = /^(#{1,4})\s+(.+)$/.exec(trimmed);
    if (heading) {
      flushPara();
      closeList();
      const level = Math.min(heading[1].length + 1, 4);
      out.push(`<h${level}>${heading[2]}</h${level}>`);
      continue;
    }
    const ul = /^[-*•]\s+(.+)$/.exec(trimmed);
    if (ul) {
      flushPara();
      if (listType !== 'ul') {
        closeList();
        out.push('<ul>');
        listType = 'ul';
      }
      out.push(`<li>${ul[1]}</li>`);
      continue;
    }
    const ol = /^\d+[.)]\s+(.+)$/.exec(trimmed);
    if (ol) {
      flushPara();
      if (listType !== 'ol') {
        closeList();
        out.push('<ol>');
        listType = 'ol';
      }
      out.push(`<li>${ol[1]}</li>`);
      continue;
    }
    closeList();
    para.push(trimmed);
  }
  flushPara();
  closeList();
  let result = out.join('\n');
  result = result.replace(/\u0000CODE(\d+)\u0000/g, (_, i) => blocks[Number(i)] ?? '');
  return result;
}

// ---------------- Storage / sessions ----------------

// История в localStorage хранится отдельно для каждого пользователя:
// ключ вида "<STORAGE_KEY>:<username>". Общий (legacy) ключ STORAGE_KEY
// мигрирует только суперадминистратору (до появления многопользовательского
// режима он был единственным пользователем инструмента).
let storageKeyForUser = null;

function readSessionsFromStorageKey(key) {
  if (!key) return [];
  try {
    const parsed = JSON.parse(localStorage.getItem(key) || '[]');
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((s) => s && typeof s.id === 'string' && Array.isArray(s.items));
  } catch {
    return [];
  }
}

function safeParseSessions() {
  return readSessionsFromStorageKey(storageKeyForUser);
}

function loadSessionsForUser(profile) {
  const username = typeof profile?.username === 'string' ? profile.username.trim() : '';
  storageKeyForUser = username ? `${STORAGE_KEY}:${username}` : null;
  let sessions = storageKeyForUser
    ? safeParseSessions().slice(0, MAX_SESSIONS)
    : [];
  let migratedLegacy = false;
  const hasOwnMessages = sessions.some((s) => Array.isArray(s.items) && s.items.length > 0);
  if (!hasOwnMessages && storageKeyForUser && profile?.isSuperadmin) {
    const legacy = readSessionsFromStorageKey(STORAGE_KEY).slice(0, MAX_SESSIONS);
    if (legacy.length) {
      sessions = legacy;
      migratedLegacy = true;
    }
  }
  state.sessions = sessions.length ? sessions : [createSessionObject()];
  state.currentId = state.sessions[0].id;
  if (storageKeyForUser) {
    saveSessions();
    if (migratedLegacy) {
      try {
        localStorage.removeItem(STORAGE_KEY);
      } catch {
        // игнорируем
      }
    }
  }
}

function createSessionObject() {
  return {
    id: newId(),
    title: 'Новый чат',
    createdAt: nowIso(),
    updatedAt: nowIso(),
    items: [],
  };
}

function currentSession() {
  let session = state.sessions.find((s) => s.id === state.currentId);
  if (!session) {
    session = state.sessions[0];
    if (!session) {
      session = createSessionObject();
      state.sessions.push(session);
    }
    state.currentId = session.id;
  }
  return session;
}

function saveSessions() {
  if (!storageKeyForUser) return;
  state.sessions.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
  while (state.sessions.length > MAX_SESSIONS) state.sessions.pop();
  const key = storageKeyForUser;
  const attempt = () => {
    try {
      localStorage.setItem(key, JSON.stringify(state.sessions));
      return true;
    } catch {
      return false;
    }
  };
  if (attempt()) return;
  // Переполнение localStorage: урезаем тяжёлые данные инструментов
  for (const session of state.sessions) {
    for (const item of session.items) {
      for (const tool of item.tools || []) {
        if (tool.payload?.results) {
          for (const res of Object.values(tool.payload.results)) {
            if (Array.isArray(res.rows) && res.rows.length > 20) res.rows = res.rows.slice(0, 20);
          }
        }
        if (tool.payload && Array.isArray(tool.payload.rows) && tool.payload.rows.length > 50) {
          tool.payload.rows = tool.payload.rows.slice(0, 50);
        }
      }
    }
  }
  if (!attempt()) {
    // Последняя попытка: оставляем только текущую сессию
    const cur = currentSession();
    state.sessions = [cur];
    try {
      localStorage.setItem(key, JSON.stringify(state.sessions));
    } catch {
      // игнорируем — работаем без сохранения
    }
  }
}

// ---------------- Server-side history (separate app DB) ----------------

let historySyncChain = Promise.resolve();

function normalizeServerSession(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = typeof raw.id === 'string' ? raw.id : '';
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(id)) return null;
  return {
    id,
    title: typeof raw.title === 'string' && raw.title.trim() ? raw.title : 'Новый чат',
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : nowIso(),
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : nowIso(),
    items: Array.isArray(raw.items) ? raw.items : [],
  };
}

function ensureAuthResponse(res) {
  if (res.status === 401) {
    window.location.href = '/login';
    throw new Error('session_expired');
  }
}

function enqueueHistorySync(label, task) {
  const run = historySyncChain.catch(() => {}).then(task).catch((e) => {
    if (e?.message !== 'session_expired') {
      console.warn(`[history] ${label}: ${e.message || e}`);
    }
  });
  historySyncChain = run;
  return run;
}

function persistSessionToServer(session) {
  const snapshot = {
    id: session.id,
    title: session.title || 'Новый чат',
    createdAt: session.createdAt || nowIso(),
    updatedAt: session.updatedAt || nowIso(),
    items: Array.isArray(session.items) ? session.items : [],
  };
  return enqueueHistorySync(`save ${snapshot.id}`, async () => {
    const res = await fetch(`/api/history/${encodeURIComponent(snapshot.id)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'X-Client-Id': CLIENT_ID },
      body: JSON.stringify(snapshot),
    });
    ensureAuthResponse(res);
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try {
        const data = await res.json();
        if (data?.error) msg = data.error;
      } catch {
        // ответ не JSON
      }
      throw new Error(msg);
    }
  });
}

function deleteSessionOnServer(id) {
  return enqueueHistorySync(`delete ${id}`, async () => {
    const res = await fetch(`/api/history/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers: { 'X-Client-Id': CLIENT_ID },
    });
    ensureAuthResponse(res);
    if (!res.ok && res.status !== 404) throw new Error(`HTTP ${res.status}`);
  });
}

function clearSessionsOnServer() {
  return enqueueHistorySync('clear all', async () => {
    const res = await fetch('/api/history', {
      method: 'DELETE',
      headers: { 'X-Client-Id': CLIENT_ID },
    });
    ensureAuthResponse(res);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
  });
}

let initialHistoryLoaded = false;
let historyLoadPromise = null;
let historyEventsSource = null;

function applyRemoteSession(raw) {
  const session = normalizeServerSession(raw);
  if (!session) return;
  if (state.streaming && session.id === state.currentId) return;
  const current = currentSession();
  const currentWasEmpty = Boolean(current) && current.items.length === 0;
  const idx = state.sessions.findIndex((s) => s.id === session.id);
  const wasNew = idx === -1;
  if (wasNew) state.sessions.unshift(session);
  else state.sessions[idx] = session;
  state.sessions.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
  while (state.sessions.length > MAX_SESSIONS) {
    let dropIdx = state.sessions.length - 1;
    while (dropIdx >= 0 && state.sessions[dropIdx].id === state.currentId) dropIdx -= 1;
    if (dropIdx < 0) break;
    state.sessions.splice(dropIdx, 1);
  }
  if (wasNew && currentWasEmpty && !state.streaming && !(el.messageInput?.value || '').trim()) {
    state.currentId = session.id;
  }
  saveSessions();
  renderHistory();
  if (session.id === state.currentId) {
    updateChatTitle();
    renderChat();
  }
}

function applyRemoteSessionDeleted(id) {
  if (typeof id !== 'string') return;
  if (state.streaming && id === state.currentId) return;
  const idx = state.sessions.findIndex((s) => s.id === id);
  if (idx === -1) return;
  state.sessions.splice(idx, 1);
  if (!state.sessions.length) state.sessions.push(createSessionObject());
  if (state.currentId === id) {
    state.currentId = state.sessions[0].id;
    renderChat();
    updateChatTitle();
  }
  saveSessions();
  renderHistory();
}

function applyRemoteHistoryCleared() {
  if (state.streaming) return;
  state.sessions = [createSessionObject()];
  state.currentId = state.sessions[0].id;
  saveSessions();
  renderChat();
  renderHistory();
  updateChatTitle();
}

function startHistoryEvents() {
  if (typeof EventSource === 'undefined' || historyEventsSource) return;
  const source = new EventSource('/api/history/events');
  historyEventsSource = source;
  source.onopen = () => {
    // Синхронизируем полную историю при подключении/переподключении (могли пропустить события).
    loadSessionsFromServer({ preserveCurrent: initialHistoryLoaded });
  };
  source.addEventListener('session-updated', (event) => {
    let data;
    try {
      data = JSON.parse(event.data);
    } catch {
      return;
    }
    if (data?.origin && data.origin === CLIENT_ID) return;
    if (data?.session) applyRemoteSession(data.session);
  });
  source.addEventListener('session-deleted', (event) => {
    let data;
    try {
      data = JSON.parse(event.data);
    } catch {
      return;
    }
    if (data?.origin && data.origin === CLIENT_ID) return;
    applyRemoteSessionDeleted(data?.id);
  });
  source.addEventListener('history-cleared', (event) => {
    let data;
    try {
      data = JSON.parse(event.data);
    } catch {
      return;
    }
    if (data?.origin && data.origin === CLIENT_ID) return;
    applyRemoteHistoryCleared();
  });
}

function loadSessionsFromServer({ preserveCurrent = false } = {}) {
  if (preserveCurrent && state.streaming) return Promise.resolve();
  if (historyLoadPromise) return historyLoadPromise;
  historyLoadPromise = (async () => {
    try {
      const res = await fetch('/api/history');
      ensureAuthResponse(res);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (data?.user && state.profile?.username && data.user !== state.profile.username) {
        // Cookie сессии в браузере принадлежит другому пользователю (например, вход
        // выполнен в другой вкладке) — перезагружаем интерфейс под актуальную сессию.
        window.location.reload();
        return;
      }
      const serverSessions = (Array.isArray(data.sessions) ? data.sessions : [])
        .map(normalizeServerSession)
        .filter(Boolean)
        .slice(0, MAX_SESSIONS);
      const allowMigration = !initialHistoryLoaded;
      const localWithMessages = (state.sessions || []).filter((s) => Array.isArray(s.items) && s.items.length > 0);
      let sessions = serverSessions;
      if (!sessions.length && allowMigration && localWithMessages.length) {
        sessions = localWithMessages.slice(0, MAX_SESSIONS).map((s) => normalizeServerSession({
          ...s,
          createdAt: s.createdAt || nowIso(),
          updatedAt: s.updatedAt || nowIso(),
          items: s.items,
        })).filter(Boolean);
        // Первичная миграция локальной истории в серверную БД.
        for (const session of sessions) persistSessionToServer(session);
      }
      const previousCurrentId = state.currentId;
      state.sessions = sessions.length ? sessions : [createSessionObject()];
      initialHistoryLoaded = true;
      if (preserveCurrent && previousCurrentId && state.sessions.some((s) => s.id === previousCurrentId)) {
        state.currentId = previousCurrentId;
      } else {
        state.currentId = state.sessions[0].id;
      }
      saveSessions();
      renderHistory();
      updateChatTitle();
      renderChat();
    } catch (e) {
      if (e.message === 'session_expired') return;
      console.warn(`[history] не удалось загрузить историю с сервера, используется локальная: ${e.message}`);
    }
  })().finally(() => {
    historyLoadPromise = null;
  });
  return historyLoadPromise;
}

function updateTitleFromFirstMessage(session, text) {
  if (session.title === 'Новый чат' && session.items.length) {
    const title = String(text).replace(/\s+/g, ' ').trim().slice(0, 300);
    session.title = title || 'Новый чат';
  }
}

function renderHistory() {
  const sessions = state.sessions
    .filter((s) => s.items.length > 0)
    .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1))
    .slice(0, 12);
  const clearBtn = document.querySelector('[data-clear="history"]');
  if (clearBtn) clearBtn.disabled = !state.sessions.some((s) => s.items.length > 0);
  if (!sessions.length) {
    el.historyList.innerHTML = '<div class="side-empty">Пока пусто</div>';
    return;
  }
  el.historyList.innerHTML = sessions.map((s) => `
    <div class="history-item ${s.id === state.currentId ? 'active' : ''}" data-session="${escapeHtml(s.id)}" role="button" tabindex="0">
      <span class="history-title">${escapeHtml(s.title || 'Новый чат')}</span>
      <button class="history-del" data-del="${escapeHtml(s.id)}" type="button" title="Удалить чат">×</button>
    </div>
  `).join('');
  el.historyList.querySelectorAll('.history-item').forEach((node) => {
    node.addEventListener('click', (e) => {
      if (e.target.closest('.history-del')) return;
      selectSession(node.dataset.session);
    });
  });
  el.historyList.querySelectorAll('.history-del').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      deleteSession(btn.dataset.del);
    });
  });
}

function selectSession(id) {
  if (state.streaming) return;
  if (!state.sessions.some((s) => s.id === id)) return;
  state.currentId = id;
  renderChat();
  renderHistory();
  updateChatTitle();
  closeMobileSidebar();
}

function deleteSession(id) {
  if (state.streaming) return;
  state.sessions = state.sessions.filter((s) => s.id !== id);
  if (!state.sessions.length) {
    state.sessions.push(createSessionObject());
  }
  if (!state.sessions.some((s) => s.id === state.currentId)) {
    state.currentId = state.sessions[0].id;
  }
  saveSessions();
  deleteSessionOnServer(id);
  renderChat();
  renderHistory();
  updateChatTitle();
}

function clearAllHistory() {
  if (state.streaming) {
    showToast('Дождитесь завершения ответа, чтобы очистить историю', 'error');
    return;
  }
  if (!state.sessions.some((s) => s.items.length > 0)) return;
  if (!window.confirm('Очистить всю историю чатов?')) return;
  state.sessions = [createSessionObject()];
  state.currentId = state.sessions[0].id;
  saveSessions();
  clearSessionsOnServer();
  renderChat();
  renderHistory();
  updateChatTitle();
  showToast('История чатов очищена');
}

function newChat() {
  if (state.streaming) return;
  const current = currentSession();
  if (current.items.length > 0) {
    const session = createSessionObject();
    state.sessions.unshift(session);
    state.currentId = session.id;
  }
  saveSessions();
  renderChat();
  renderHistory();
  updateChatTitle();
  closeMobileSidebar();
  el.messageInput.focus();
}

function updateChatTitle() {
  const session = currentSession();
  el.chatTitle.textContent = session.title || 'Новый чат';
}

// ---------------- Tool rendering ----------------

function toolIcon(name) {
  if (name === 'run_scenario') return ICONS.chart;
  if (name === 'query_database') return ICONS.db;
  if (name === 'list_scenarios') return ICONS.list;
  return ICONS.list;
}

function findScenarioTitle(id) {
  const found = state.scenarios.find((s) => s.id === id);
  return found?.title || '';
}

function toolFullLabel(tool) {
  if (tool.name === 'run_scenario') {
    const title = tool.payload?.scenario?.title || findScenarioTitle(tool.input?.id) || tool.input?.id;
    return title ? `Сценарий: ${title}` : 'Сценарий отчёта';
  }
  if (tool.name === 'query_database') {
    return tool.input?.question ? `Запрос к базе: ${tool.input.question}` : 'Запрос к базе данных';
  }
  if (tool.name === 'list_scenarios') return 'Список сценариев';
  return tool.name || 'Инструмент';
}

function toolLabel(tool) {
  const full = toolFullLabel(tool);
  if (tool.name === 'query_database' && full.length > 78) return truncate(full, 78);
  return full;
}

function renderTableHtml(columns, rows) {
  const cols = (columns && columns.length) ? columns : (rows?.length ? Object.keys(rows[0]) : []);
  if (!cols.length) return '';
  const head = cols.map((c) => `<th>${escapeHtml(c)}</th>`).join('');
  const body = (rows || []).map((row) => (
    `<tr>${cols.map((c) => `<td>${escapeHtml(formatCell(row?.[c]))}</td>`).join('')}</tr>`
  )).join('');
  return `<div class="result-table-wrap"><table class="result-table"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>`;
}

function renderScenarioBody(p) {
  const parts = [];
  const meta = [];
  const paramsText = Object.entries(p.params || {}).map(([k, v]) => `${k}: ${v}`).join(' · ');
  if (paramsText) meta.push(paramsText);
  if (p.generatedAt) {
    meta.push(new Date(p.generatedAt).toLocaleString('ru-RU', {
      day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit',
    }));
  }
  const sources = Object.values(p.queries || {}).map((q) => q.source);
  if (sources.length) {
    const byPlan = sources.every((s) => s === 'approved-plan' || s === 'inline-plan');
    meta.push(byPlan ? 'утверждённый план, без LLM' : 'SQL сгенерирован LLM');
  }
  if (meta.length) {
    parts.push(`<div class="tool-meta">${meta.map((m) => `<span>${escapeHtml(m)}</span>`).join('')}</div>`);
  }

  if (p.kpis?.length) {
    parts.push(`<div class="kpi-grid">${p.kpis.map((k) => `
      <div class="kpi-tile">
        <div class="kpi-label">${escapeHtml(k.label)}</div>
        <div class="kpi-value">${escapeHtml(k.value)}</div>
      </div>`).join('')}</div>`);
  }

  if (p.recommendations?.length) {
    parts.push(`<div class="recs">${p.recommendations.map((g) => `
      <div class="rec ${escapeHtml(g.severity || 'medium')}">
        <div class="rec-title">${escapeHtml(g.title)}</div>
        <ul>${(g.items || []).map((it) => `<li>${escapeHtml(it.text)}</li>`).join('')}</ul>
      </div>`).join('')}</div>`);
  } else {
    parts.push('<div class="recs"><div class="rec info"><div class="rec-title">Критических отклонений не найдено</div></div></div>');
  }

  if (p.reportUrl && hasPermission('reports.view')) {
    parts.push(`<div class="tool-actions">
      <a class="btn primary" href="${escapeHtml(p.reportUrl)}" target="_blank" rel="noopener">Открыть полный отчёт ↗</a>
    </div>`);
  }

  const entries = Object.entries(p.results || {});
  if (entries.length) {
    parts.push(`<details class="inline-details">
      <summary>Показать данные (${entries.length})</summary>
      ${entries.map(([key, res]) => {
        const total = res.rows?.length ?? 0;
        const shown = (res.rows || []).slice(0, 40);
        return `<div class="table-caption-row">
            <div class="table-caption">${escapeHtml(key)} · строк: ${total}</div>
            ${exportButtonHtml(res.exportId)}
          </div>` +
          renderTableHtml(res.columns || [], shown);
      }).join('')}
    </details>`);
  }
  return parts.join('');
}

function exportButtonHtml(exportId, label = 'Скачать Excel') {
  if (!exportId) return '';
  const icon = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v12"/><path d="m7 10 5 5 5-5"/><path d="M5 21h14"/></svg>';
  if (!hasPermission('export.xlsx')) {
    return `<span class="btn secondary btn-sm export-btn is-disabled" aria-disabled="true" title="Ограничено: нет полномочия «Выгрузка в Excel»">
      ${icon}
      ${escapeHtml(label)} (ограничено)
    </span>`;
  }
  return `<a class="btn secondary btn-sm export-btn" href="/api/export/${escapeHtml(exportId)}.xlsx" data-export-id="${escapeHtml(exportId)}" download>
    ${icon}
    ${escapeHtml(label)}
  </a>`;
}

function renderQueryBody(p) {
  const parts = [];
  const total = p.rowCount ?? p.rows?.length ?? 0;
  const shown = p.rows?.length ?? 0;
  const meta = [`Строк: ${total}`];
  if (total > shown) meta.push(`в таблице первые ${shown}`);
  if (p.truncated) meta.push(`в Excel: первые ${p.exportedRows ?? p.shownRows ?? shown}`);
  if (p.seconds !== undefined) meta.push(`${p.seconds} с`);
  if (p.fromCache) meta.push('SQL из кэша');
  const metaHtml = `<div class="tool-meta">${meta.map((m) => `<span>${escapeHtml(m)}</span>`).join('')}</div>`;
  const exportBtn = exportButtonHtml(p.exportId);
  parts.push(exportBtn ? `<div class="tool-topline">${metaHtml}${exportBtn}</div>` : metaHtml);
  if (p.rows?.length) {
    parts.push(renderTableHtml(p.columns || [], p.rows));
  } else {
    parts.push('<div class="tool-note">Запрос не вернул строк.</div>');
  }
  parts.push(`<details class="inline-details">
    <summary>SQL и пояснение</summary>
    ${p.explanation ? `<p class="tool-note" style="margin-top:8px">${escapeHtml(p.explanation)}</p>` : ''}
    <pre>${escapeHtml(p.sql || '')}</pre>
  </details>`);
  return parts.join('');
}

function renderScenariosBody(p) {
  const list = p.scenarios || [];
  if (!list.length) return '<div class="tool-note">Сценарии не найдены.</div>';
  return list.map((s) => {
    const params = Object.entries(s.params || {})
      .map(([name, spec]) => `${name} (${spec.type}${spec.default !== undefined ? `, по умолчанию ${spec.default}` : ''})`)
      .join(', ');
    const locked = s.lockedParams?.length
      ? ` · без LLM для ${s.lockedParams.map((x) => JSON.stringify(x)).join(', ')}`
      : '';
    return `<div class="rec info">
      <div class="rec-title">${escapeHtml(s.title)} <span style="color:var(--muted);font-weight:500">(${escapeHtml(s.id)})</span></div>
      <div class="tool-note" style="margin:4px 0 0">${escapeHtml(s.description || '')}${params ? ` · параметры: ${escapeHtml(params)}` : ''}${escapeHtml(locked)}</div>
    </div>`;
  }).join('');
}

function renderToolBody(tool) {
  if (tool.status === 'running') return '';
  if (tool.ok === false) {
    return `<div class="tool-error">${escapeHtml(tool.error || 'Ошибка выполнения инструмента')}</div>`;
  }
  const p = tool.payload || {};
  if (tool.name === 'run_scenario') return renderScenarioBody(p);
  if (tool.name === 'query_database') return renderQueryBody(p);
  if (tool.name === 'list_scenarios') return renderScenariosBody(p);
  return `<pre style="margin:0;overflow:auto;font-size:12px">${escapeHtml(JSON.stringify(p, null, 2))}</pre>`;
}

function renderToolCard(tool) {
  const progress = tool.status === 'running'
    ? '<span class="tool-status"><span class="spinner"></span></span>'
    : tool.ok === false
      ? `<span class="tool-status error">${ICONS.alert}</span>`
      : `<span class="tool-status ok">${ICONS.check}</span>`;
  const body = renderToolBody(tool);
  return `<div class="tool-card ${tool.ok === false ? 'error' : ''} ${body ? 'has-body' : ''}">
    <div class="tool-head">
      <span class="tool-ico">${toolIcon(tool.name)}</span>
      <span class="tool-title" data-tooltip="${escapeHtml(toolFullLabel(tool))}">${escapeHtml(toolLabel(tool))}</span>
      ${progress}
    </div>
    ${body ? `<div class="tool-body">${body}</div>` : ''}
  </div>`;
}

// ---------------- Message rendering ----------------

function createMessageNode(item) {
  if (item.role === 'user') {
    const node = document.createElement('div');
    node.className = 'msg user';
    node.innerHTML = `<div class="bubble">${escapeHtml(item.content)}</div>`;
    return node;
  }
  const node = document.createElement('div');
  node.className = 'msg assistant';
  node.innerHTML = `
    <div class="avatar" aria-hidden="true">✦</div>
    <div class="bubble">
      <div class="tools"></div>
      <div class="md"></div>
      <div class="status"></div>
      <div class="answer-actions"></div>
    </div>`;
  const refs = {
    toolsEl: node.querySelector('.tools'),
    mdEl: node.querySelector('.md'),
    statusEl: node.querySelector('.status'),
    actionsEl: node.querySelector('.answer-actions'),
  };
  node.__refs = refs;
  node.__item = item;
  paintAssistant(refs, item);
  return node;
}

function paintAssistant(refs, item) {
  refs.toolsEl.innerHTML = (item.tools || []).map(renderToolCard).join('');
  refs.mdEl.innerHTML = item.content ? renderMarkdown(item.content) : '';
  if (item.error) {
    refs.mdEl.insertAdjacentHTML('beforeend', `<div class="chat-error">${escapeHtml(item.error)}</div>`);
  }
  if (item.pending) {
    refs.statusEl.innerHTML = `<div class="typing"><span class="spinner"></span><span>${escapeHtml(item.statusText || 'Думаю…')}</span></div>`;
  } else {
    refs.statusEl.innerHTML = '';
  }
  if (refs.actionsEl) {
    const showPptx = !item.pending && Boolean(item.content);
    const pptxIcon = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="13" rx="2"/><path d="M8 21h8M12 17v4"/><path d="M7 12l3-3 2 2 4-4"/></svg>';
    if (!showPptx) {
      refs.actionsEl.innerHTML = '';
    } else if (!hasPermission('export.pptx')) {
      refs.actionsEl.innerHTML = `<button type="button" class="btn secondary btn-sm pptx-btn is-disabled" disabled aria-disabled="true" title="Ограничено: нет полномочия «Выгрузка в PowerPoint»">
          ${pptxIcon}
          PPTX недоступен
        </button>`;
    } else {
      refs.actionsEl.innerHTML = `<button type="button" class="btn secondary btn-sm pptx-btn" title="Сформировать презентацию PowerPoint по этому ответу">
          ${pptxIcon}
          Скачать PPTX
        </button>`;
    }
  }
}

function renderWelcome() {
  el.chatInner.innerHTML = `
    <div class="welcome">
      <div class="welcome-icon">✦</div>
      <h1>Чем помочь по бизнесу?</h1>
      <p>Спросите о продажах, план/факте, каналах и остатках — или запустите готовый обзор с KPI, графиками и рекомендациями.</p>
      <div class="suggestions">
        ${QUICK_PROMPTS.map((q) => `
          <button class="suggestion" type="button" data-prompt="${escapeHtml(q.prompt)}" data-allow-scenario="${q.scenario ? '1' : '0'}">
            <div class="suggestion-title">${escapeHtml(q.title)}</div>
            <div class="suggestion-desc">${escapeHtml(q.desc)}</div>
          </button>`).join('')}
      </div>
    </div>`;
  el.chatInner.querySelectorAll('.suggestion').forEach((btn) => {
    btn.addEventListener('click', () => sendMessage(btn.dataset.prompt, {
      allowScenario: btn.dataset.allowScenario === '1' && hasPermission('tools.run_scenario'),
    }));
  });
}

function renderChat() {
  const session = currentSession();
  el.chatInner.innerHTML = '';
  if (!session.items.length) {
    renderWelcome();
    return;
  }
  for (const item of session.items) {
    el.chatInner.append(createMessageNode(item));
  }
  scrollBottom();
}

function hasPermission(key) {
  const profile = state.profile;
  if (!profile) return false;
  if (profile.isSuperadmin) return true;
  return Array.isArray(profile.permissions) && profile.permissions.includes(key);
}

function renderProfileRoles(container, roles) {
  if (!container) return;
  if (!Array.isArray(roles) || !roles.length) {
    container.innerHTML = '<span class="profile-role-empty">Роли не назначены</span>';
    return;
  }
  container.innerHTML = roles.map((role) => (
    `<span class="profile-role-chip${role.builtin ? ' builtin' : ''}">${escapeHtml(role.name)}</span>`
  )).join('');
}

function renderAccessList(container, summaryEl, items) {
  if (!container) return;
  const list = Array.isArray(items) ? items : [];
  if (summaryEl) {
    const allowed = list.filter((item) => item.allowed).length;
    summaryEl.textContent = list.length ? `${allowed} из ${list.length} доступно` : '';
  }
  if (!list.length) {
    container.innerHTML = '<span class="profile-role-empty">Нет данных о доступах</span>';
    return;
  }
  container.innerHTML = list.map((item) => `
    <div class="profile-access-row ${item.allowed ? 'allowed' : 'denied'}" title="${escapeHtml(item.description || '')}">
      <span class="profile-access-name">${escapeHtml(item.label || item.key)}</span>
      <span class="profile-access-status ${item.allowed ? 'allowed' : 'denied'}">${item.allowed ? 'Доступно' : 'Ограничено'}</span>
    </div>`).join('');
}

function applyPermissionsUi() {
  const profile = state.profile;
  const username = profile?.username || '';
  if (el.profileName) el.profileName.textContent = username || 'Профиль';
  if (el.profileAvatar) {
    const parts = String(username).split(/[._\-\s]+/).filter(Boolean);
    const initials = (parts.length > 1 ? parts[0][0] + parts[1][0] : String(username).slice(0, 2)).toUpperCase();
    el.profileAvatar.textContent = initials || '?';
  }
  if (el.profileUsername) el.profileUsername.textContent = username || 'Профиль';
  if (el.profileSuperBadge) el.profileSuperBadge.classList.toggle('hidden', !profile?.isSuperadmin);
  renderProfileRoles(el.profileToolRoles, profile?.roles?.tool);
  renderProfileRoles(el.profileDataRoles, profile?.roles?.data);
  renderAccessList(el.profilePermissionsList, el.profilePermissionsSummary, profile?.access?.permissions);
  renderAccessList(el.profileDataScopesList, el.profileDataScopesSummary, profile?.access?.dataScopes);
  if (el.profileAdminLink) el.profileAdminLink.classList.toggle('hidden', !hasPermission('admin.manage'));

  const scenariosSection = document.querySelector('.side-section[data-section="scenarios"]');
  if (scenariosSection) scenariosSection.classList.remove('hidden');
  if (el.scenariosList && !hasPermission('tools.list_scenarios')) {
    el.scenariosList.innerHTML = '<div class="side-locked">Ограничено: нет полномочия «Просмотр списка сценариев»</div>';
  }
  const reportsSection = document.querySelector('.side-section[data-section="reports"]');
  if (reportsSection) reportsSection.classList.remove('hidden');
  if (el.reportsList && !hasPermission('reports.view')) {
    el.reportsList.innerHTML = '<div class="side-locked">Ограничено: нет полномочия «Просмотр отчётов»</div>';
  }
  const reportsClear = document.querySelector('.side-clear[data-clear="reports"]');
  if (reportsClear) {
    reportsClear.classList.remove('hidden');
    reportsClear.disabled = !hasPermission('reports.delete') || state.reportsCount === 0;
    reportsClear.title = hasPermission('reports.delete')
      ? 'Очистить все отчёты'
      : 'Ограничено: нет полномочия «Удаление отчётов»';
  }

  const canChat = hasPermission('chat.use');
  if (el.composerForm) el.composerForm.classList.toggle('hidden', !canChat);
  if (el.composerDenied) {
    el.composerDenied.classList.toggle('hidden', canChat);
    el.composerDenied.textContent = 'Ограничено: нет полномочия «Диалог с AI-ассистентом». Обратитесь к администратору.';
  }
  const hint = document.querySelector('.composer-hint');
  if (hint) hint.classList.toggle('hidden', !canChat);
}

async function loadProfile() {
  try {
    const res = await fetch('/api/me');
    if (res.status === 401) {
      window.location.href = '/login';
      return null;
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    state.profile = await res.json();
  } catch (e) {
    console.warn(`[profile] не удалось загрузить профиль: ${e.message}`);
    state.profile = null;
  }
  applyPermissionsUi();
  return state.profile;
}

function toggleProfileMenu(force) {
  if (!el.profileMenu || !el.profileBtn) return;
  const open = typeof force === 'boolean' ? force : el.profileMenu.classList.contains('hidden');
  el.profileMenu.classList.toggle('hidden', !open);
  el.profileBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
}

// ---------------- Sidebar: scenarios, quick prompts, reports, health ----------------

function paramsKey(obj) {
  const src = obj || {};
  return JSON.stringify(Object.keys(src).sort().map((k) => [k, src[k]]));
}

function isLocked(scenario, params) {
  return (scenario.lockedParams || []).some((lp) => paramsKey(lp) === paramsKey(params));
}

function scenarioParamsDefaults(scenario) {
  const out = {};
  for (const [name, spec] of Object.entries(scenario.params || {})) {
    if (spec.default !== undefined) out[name] = spec.default;
  }
  return out;
}

function readScenarioParamsFromCard(card, scenario) {
  const params = {};
  card.querySelectorAll('input[data-param]').forEach((input) => {
    const name = input.dataset.param;
    const type = input.dataset.type;
    const raw = input.value.trim();
    if (raw === '') return;
    if (type === 'integer') {
      const num = Number(raw);
      if (Number.isInteger(num)) params[name] = num;
    } else if (type === 'number') {
      const num = Number(raw);
      if (Number.isFinite(num)) params[name] = num;
    } else if (type === 'boolean') {
      params[name] = raw === 'true' || raw === '1';
    } else {
      params[name] = raw;
    }
  });
  return params;
}

function updateLockedBadge(card, scenario) {
  const badge = card.querySelector('[data-role="locked-badge"]');
  if (!badge) return;
  const params = readScenarioParamsFromCard(card, scenario);
  badge.classList.toggle('hidden', !isLocked(scenario, params));
}

function renderScenarios() {
  if (!state.scenarios.length) {
    el.scenariosList.innerHTML = '<div class="side-empty">Сценарии не найдены</div>';
    return;
  }
  const canRunScenarios = hasPermission('tools.run_scenario');
  el.scenariosList.innerHTML = state.scenarios.map((s) => {
    const defaults = scenarioParamsDefaults(s);
    const inputs = Object.entries(s.params || {}).map(([name, spec]) => {
      const isNum = spec.type === 'integer' || spec.type === 'number';
      const attrs = [
        `type="${isNum ? 'number' : 'text'}"`,
        `data-param="${escapeHtml(name)}"`,
        `data-type="${escapeHtml(spec.type)}"`,
        spec.default !== undefined ? `value="${escapeHtml(spec.default)}"` : '',
        spec.min !== undefined ? `min="${escapeHtml(spec.min)}"` : '',
        spec.max !== undefined ? `max="${escapeHtml(spec.max)}"` : '',
        spec.type === 'integer' ? 'step="1"' : '',
      ].filter(Boolean).join(' ');
      return `<label class="param-field">${escapeHtml(name)} <input ${attrs}></label>`;
    }).join('');
    return `<div class="scenario-card" data-scenario="${escapeHtml(s.id)}">
      <div class="scenario-title">${escapeHtml(s.title)}</div>
      <div class="scenario-desc">${escapeHtml(s.description || '')}</div>
      ${inputs ? `<div class="scenario-params">${inputs}</div>` : ''}
      <div class="scenario-actions">
        <button class="btn-soft run-scenario-btn" type="button"${canRunScenarios ? '' : ' disabled title="Ограничено: нет полномочия «Запуск сценариев и отчётов»"'}>Запустить${canRunScenarios ? '' : ' (ограничено)'}</button>
        <span class="locked-badge ${isLocked(s, defaults) ? '' : 'hidden'}" data-role="locked-badge">без LLM</span>
      </div>
    </div>`;
  }).join('');

  el.scenariosList.querySelectorAll('.scenario-card').forEach((card) => {
    const scenario = state.scenarios.find((s) => s.id === card.dataset.scenario);
    if (!scenario) return;
    card.querySelectorAll('input[data-param]').forEach((input) => {
      input.addEventListener('input', () => updateLockedBadge(card, scenario));
    });
    card.querySelector('.run-scenario-btn').addEventListener('click', () => {
      if (state.streaming) return;
      if (!hasPermission('tools.run_scenario')) {
        showToast('Нет полномочий на запуск сценариев', 'error');
        return;
      }
      const params = readScenarioParamsFromCard(card, scenario);
      const msg = `Сформируй отчёт «${scenario.title}» (id: ${scenario.id}) с параметрами ${JSON.stringify(params)} и дай краткий управленческий вывод по ключевым показателям и рекомендациям.`;
      sendMessage(msg, { allowScenario: true });
      closeMobileSidebar();
    });
  });
}

function renderQuickPrompts() {
  el.quickPrompts.innerHTML = QUICK_PROMPTS.map((q) => (
    `<button class="quick-btn" type="button" data-prompt="${escapeHtml(q.prompt)}" data-allow-scenario="${q.scenario ? '1' : '0'}">${escapeHtml(q.title)}</button>`
  )).join('');
  el.quickPrompts.querySelectorAll('.quick-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (state.streaming) return;
      sendMessage(btn.dataset.prompt, {
        allowScenario: btn.dataset.allowScenario === '1' && hasPermission('tools.run_scenario'),
      });
      closeMobileSidebar();
    });
  });
}

async function loadScenarios() {
  try {
    const res = await fetch('/api/scenarios');
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    state.scenarios = data.scenarios || [];
    renderScenarios();
  } catch (e) {
    el.scenariosList.innerHTML = `<div class="side-empty">Не удалось загрузить сценарии: ${escapeHtml(e.message)}</div>`;
  }
}

function prettyReportName(name) {
  let base = String(name).replace(/\.html$/i, '');
  const titleMap = { 'sales-review': 'Обзор продаж и рекомендации' };
  let title = base;
  let rest = '';
  for (const [id, t] of Object.entries(titleMap)) {
    if (base.startsWith(id)) {
      title = t;
      rest = base.slice(id.length);
      break;
    }
  }
  const m = rest.match(/(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})/);
  if (m) {
    const date = m[1].split('-').reverse().join('.');
    return `${title} · ${date} ${m[2]}:${m[3]}`;
  }
  return title;
}

async function refreshReports() {
  try {
    const res = await fetch('/api/reports');
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    const reports = data.reports || [];
    state.reportsCount = reports.length;
    const canDelete = hasPermission('reports.delete');
    const clearBtn = document.querySelector('[data-clear="reports"]');
    if (clearBtn) {
      clearBtn.classList.remove('hidden');
      clearBtn.disabled = !canDelete || reports.length === 0;
      clearBtn.title = canDelete ? 'Очистить все отчёты' : 'Ограничено: нет полномочия «Удаление отчётов»';
    }
    if (!reports.length) {
      el.reportsList.innerHTML = '<div class="side-empty">Отчётов пока нет</div>';
      return;
    }
    el.reportsList.innerHTML = reports.map((r) => `
      <div class="list-row">
        <a class="report-link" href="${escapeHtml(r.url)}" target="_blank" rel="noopener">${escapeHtml(prettyReportName(r.name))}</a>
        ${canDelete
          ? `<button class="row-del" type="button" data-del-report="${escapeHtml(r.name)}" title="Удалить отчёт">×</button>`
          : `<button class="row-del" type="button" disabled title="Ограничено: нет полномочия «Удаление отчётов»">×</button>`}
      </div>
    `).join('');
    el.reportsList.querySelectorAll('[data-del-report]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        deleteReport(btn.dataset.delReport);
      });
    });
  } catch {
    el.reportsList.innerHTML = '<div class="side-empty">Не удалось загрузить отчёты</div>';
  }
}

async function deleteReport(name) {
  try {
    const res = await fetch(`/api/reports/${encodeURIComponent(name)}`, { method: 'DELETE' });
    if (!res.ok) {
      let msg = `Не удалось удалить отчёт (HTTP ${res.status})`;
      try {
        const data = await res.json();
        if (data?.error) msg = data.error;
      } catch {
        // ответ не JSON
      }
      throw new Error(msg);
    }
    await refreshReports();
  } catch (e) {
    showToast(e.message || 'Не удалось удалить отчёт', 'error');
  }
}

async function clearAllReports() {
  if (!state.reportsCount) return;
  if (!window.confirm('Удалить все сформированные отчёты?')) return;
  try {
    const res = await fetch('/api/reports', { method: 'DELETE' });
    if (!res.ok) {
      let msg = `Не удалось очистить отчёты (HTTP ${res.status})`;
      try {
        const data = await res.json();
        if (data?.error) msg = data.error;
      } catch {
        // ответ не JSON
      }
      throw new Error(msg);
    }
    await refreshReports();
    showToast('Все отчёты удалены');
  } catch (e) {
    showToast(e.message || 'Не удалось очистить отчёты', 'error');
  }
}

async function checkHealth() {
  try {
    const res = await fetch('/api/health');
    if (res.status === 401) {
      window.location.href = '/login';
      return;
    }
    const data = await res.json();
    el.llmDot.className = `dot ${data.llmConfigured ? 'ok' : 'bad'}`;
    el.llmStatus.textContent = data.llmConfigured ? 'LLM: готов' : 'LLM: ключ не задан';
    el.dbDot.className = `dot ${data.dbOk ? 'ok' : 'bad'}`;
    el.dbStatus.textContent = data.dbOk ? 'БД: подключена' : 'БД: недоступна';
    if (data.publicUrl) {
      el.publicDot.className = 'dot ok';
      const display = String(data.publicUrl).replace(/^https?:\/\//, '');
      el.publicStatus.innerHTML = `Внешний доступ: <a href="${escapeHtml(data.publicUrl)}" target="_blank" rel="noopener">${escapeHtml(display)}</a>`;
    } else {
      el.publicDot.className = 'dot';
      el.publicStatus.textContent = 'Внешний доступ: локально';
    }
    if (data.model) el.modelBadge.textContent = data.model;
  } catch {
    el.llmDot.className = 'dot bad';
    el.llmStatus.textContent = 'LLM: сервер недоступен';
    el.dbDot.className = 'dot bad';
    el.dbStatus.textContent = 'БД: неизвестно';
    el.publicDot.className = 'dot bad';
    el.publicStatus.textContent = 'Внешний доступ: неизвестно';
  }
}

// ---------------- Chat ----------------

function setStreamingUi(streaming) {
  state.streaming = streaming;
  el.sendBtn.disabled = streaming;
  el.sendBtn.classList.toggle('hidden', streaming);
  el.stopBtn.classList.toggle('hidden', !streaming);
  document.querySelectorAll('.run-scenario-btn').forEach((btn) => { btn.disabled = streaming; });
}

function autoResizeInput() {
  const ta = el.messageInput;
  ta.style.height = 'auto';
  ta.style.height = `${Math.min(ta.scrollHeight, 180)}px`;
}

function emptyAssistantItem() {
  return {
    role: 'assistant',
    content: '',
    tools: [],
    pending: true,
    statusText: 'Анализирую запрос…',
  };
}

async function sendMessage(rawText, options = {}) {
  const text = String(rawText ?? '').trim();
  if (!text || state.streaming) return;
  if (!hasPermission('chat.use')) {
    showToast('Нет полномочий на диалог с ассистентом', 'error');
    return;
  }
  const allowScenario = options?.allowScenario === true && hasPermission('tools.run_scenario');

  const session = currentSession();
  const hadWelcome = Boolean(el.chatInner.querySelector('.welcome'));

  session.items.push({ role: 'user', content: text });
  updateTitleFromFirstMessage(session, text);
  session.updatedAt = nowIso();
  updateChatTitle();

  if (hadWelcome) el.chatInner.innerHTML = '';
  const userNode = createMessageNode({ role: 'user', content: text });
  el.chatInner.append(userNode);

  const assistant = emptyAssistantItem();
  session.items.push(assistant);
  const assistantNode = createMessageNode(assistant);
  el.chatInner.append(assistantNode);
  const refs = assistantNode.__refs;
  scrollBottom();

  el.messageInput.value = '';
  autoResizeInput();
  setStreamingUi(true);
  saveSessions();
  persistSessionToServer(session);
  renderHistory();

  const payloadMessages = session.items
    .filter((it) => it.role === 'user' || (it.role === 'assistant' && it.content))
    .map((it) => ({ role: it.role, content: it.content }));

  const ac = new AbortController();
  state.abortController = ac;

  let reportsDirty = false;

  const handleEvent = (evt) => {
    if (!evt || typeof evt !== 'object') return;
    if (evt.type === 'status') {
      assistant.statusText = evt.text || 'Думаю…';
      paintAssistant(refs, assistant);
    } else if (evt.type === 'tool_start') {
      assistant.tools.push({
        id: evt.id,
        name: evt.name,
        input: evt.input || {},
        status: 'running',
      });
      paintAssistant(refs, assistant);
      scrollBottom();
    } else if (evt.type === 'tool_result') {
      let tool = assistant.tools.find((t) => t.id === evt.id);
      if (!tool) {
        tool = { id: evt.id, name: evt.name, input: {}, status: 'running' };
        assistant.tools.push(tool);
      }
      tool.status = 'done';
      tool.ok = evt.ok !== false;
      tool.payload = evt.payload;
      tool.error = evt.error;
      paintAssistant(refs, assistant);
      scrollBottom();
      if (tool.ok && tool.name === 'run_scenario') reportsDirty = true;
    } else if (evt.type === 'assistant_message') {
      assistant.content = evt.content || '';
      paintAssistant(refs, assistant);
      scrollBottom();
    } else if (evt.type === 'error') {
      assistant.error = evt.message || 'Ошибка агента';
      paintAssistant(refs, assistant);
      scrollBottom();
    }
  };

  try {
    const res = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: payloadMessages, allowScenario, sessionId: session.id }),
      signal: ac.signal,
    });

    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try {
        const data = await res.json();
        msg = data.error || msg;
      } catch {
        // тело не JSON
      }
      throw new Error(msg);
    }
    if (!res.body) throw new Error('Сервер не вернул поток ответа');

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        try {
          handleEvent(JSON.parse(line));
        } catch {
          // пропускаем некорректную строку потока
        }
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) {
      try {
        handleEvent(JSON.parse(buffer.trim()));
      } catch {
        // игнорируем
      }
    }
    if (!assistant.content && !assistant.error) {
      assistant.error = assistant.tools.length
        ? 'Агент выполнил инструменты, но не сформировал текстовый ответ.'
        : 'Агент не вернул ответ.';
    }
  } catch (e) {
    if (e.name === 'AbortError') {
      assistant.error = 'Генерация остановлена пользователем.';
    } else {
      assistant.error = e.message || 'Ошибка соединения с сервером';
    }
  } finally {
    assistant.pending = false;
    state.streaming = false;
    state.abortController = null;
    setStreamingUi(false);
    paintAssistant(refs, assistant);
    session.updatedAt = nowIso();
    saveSessions();
    persistSessionToServer(session);
    renderHistory();
    scrollBottom();
    if (reportsDirty) refreshReports();
  }
}

// ---------------- Excel export / toast ----------------

function showToast(message, kind = 'info') {
  let container = document.querySelector('.toast-container');
  if (!container) {
    container = document.createElement('div');
    container.className = 'toast-container';
    document.body.append(container);
  }
  const toast = document.createElement('div');
  toast.className = `toast ${kind}`;
  toast.textContent = message;
  container.append(toast);
  setTimeout(() => {
    toast.classList.add('hide');
    setTimeout(() => toast.remove(), 320);
  }, 3200);
}

async function downloadExport(exportId, link) {
  if (!exportId || link.classList.contains('is-loading')) return;
  link.classList.add('is-loading');
  try {
    const res = await fetch(`/api/export/${encodeURIComponent(exportId)}.xlsx`);
    if (!res.ok) {
      let msg = `Не удалось скачать Excel (HTTP ${res.status})`;
      try {
        const data = await res.json();
        if (data?.error) msg = data.error;
      } catch {
        // ответ не JSON
      }
      throw new Error(msg);
    }
    const blob = await res.blob();
    let filename = 'export.xlsx';
    const cd = res.headers.get('Content-Disposition') || '';
    const m = /filename="?([^";]+)"?/i.exec(cd);
    if (m) {
      try {
        filename = decodeURIComponent(m[1]);
      } catch {
        filename = m[1];
      }
    }
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.style.display = 'none';
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (e) {
    showToast(e.message || 'Ошибка выгрузки в Excel', 'error');
  } finally {
    link.classList.remove('is-loading');
  }
}

function getQuestionForAssistantItem(item) {
  const items = currentSession().items;
  const idx = items.indexOf(item);
  for (let i = idx - 1; i >= 0; i--) {
    if (items[i]?.role === 'user') return items[i].content || '';
  }
  return '';
}

async function downloadPptx(button) {
  if (!button || button.classList.contains('is-loading')) return;
  const msgNode = button.closest('.msg.assistant');
  const item = msgNode?.__item;
  if (!item || item.pending) return;
  const payload = {
    question: getQuestionForAssistantItem(item),
    content: item.content || '',
    tools: (item.tools || [])
      .filter((t) => t && t.status === 'done')
      .map((t) => ({
        name: t.name,
        ok: t.ok !== false,
        payload: t.payload,
        error: t.error,
      })),
  };
  const originalHtml = button.innerHTML;
  button.classList.add('is-loading');
  button.disabled = true;
  button.innerHTML = '<span class="spinner"></span><span>Формирую PPTX…</span>';
  try {
    const res = await fetch('/api/pptx', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      let msg = `Не удалось сформировать презентацию (HTTP ${res.status})`;
      try {
        const data = await res.json();
        if (data?.error) msg = data.error;
      } catch {
        // ответ не JSON
      }
      throw new Error(msg);
    }
    const blob = await res.blob();
    let filename = 'presentation.pptx';
    const cd = res.headers.get('Content-Disposition') || '';
    const m = /filename="?([^";]+)"?/i.exec(cd);
    if (m) {
      try {
        filename = decodeURIComponent(m[1]);
      } catch {
        filename = m[1];
      }
    }
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.style.display = 'none';
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (e) {
    showToast(e.message || 'Ошибка формирования презентации', 'error');
  } finally {
    button.classList.remove('is-loading');
    button.disabled = false;
    button.innerHTML = originalHtml;
  }
}

// ---------------- Sidebar sections ----------------

const SIDEBAR_DEFAULTS = { scenarios: true, quick: true, history: true, reports: true };

function loadSidebarState() {
  try {
    const parsed = JSON.parse(localStorage.getItem(SIDEBAR_STATE_KEY) || 'null');
    if (!parsed || typeof parsed !== 'object') {
      state.sidebarCollapsed = { ...SIDEBAR_DEFAULTS };
      return;
    }
    state.sidebarCollapsed = {
      scenarios: parsed.scenarios !== false,
      quick: parsed.quick !== false,
      history: parsed.history !== false,
      reports: parsed.reports !== false,
    };
  } catch {
    state.sidebarCollapsed = { ...SIDEBAR_DEFAULTS };
  }
}

function saveSidebarState() {
  try {
    localStorage.setItem(SIDEBAR_STATE_KEY, JSON.stringify(state.sidebarCollapsed));
  } catch {
    // игнорируем — состояние просто не сохранится
  }
}

function applySidebarState() {
  document.querySelectorAll('.side-section[data-section]').forEach((section) => {
    const key = section.dataset.section;
    const collapsed = state.sidebarCollapsed[key] === true;
    section.classList.toggle('collapsed', collapsed);
    const toggle = section.querySelector('.side-toggle');
    if (toggle) toggle.setAttribute('aria-expanded', String(!collapsed));
  });
}

function toggleSidebarSection(key) {
  if (!Object.prototype.hasOwnProperty.call(state.sidebarCollapsed, key)) return;
  state.sidebarCollapsed[key] = !state.sidebarCollapsed[key];
  applySidebarState();
  saveSidebarState();
}

// ---------------- Truncated text tooltip ----------------

const TRUNCATED_TEXT_SELECTOR = '.history-title, .topbar-title, .topbar-model, .tool-title, .scenario-desc';

function isTooltipTruncated(target) {
  if (!target) return false;
  if (target.scrollWidth > target.clientWidth + 1 || target.scrollHeight > target.clientHeight + 1) return true;
  return Boolean(target.dataset.tooltip) && (target.textContent || '').includes('…');
}

function hideFloatingTooltip() {
  if (!el.floatingTooltip) return;
  el.floatingTooltip.classList.add('hidden');
  el.floatingTooltip.textContent = '';
}

function showFloatingTooltip(target) {
  const tooltip = el.floatingTooltip;
  if (!tooltip || !target) return;
  if (!isTooltipTruncated(target)) {
    hideFloatingTooltip();
    return;
  }
  const text = (target.dataset.tooltip || target.textContent || '').trim();
  if (!text) {
    hideFloatingTooltip();
    return;
  }
  tooltip.textContent = text;
  tooltip.classList.remove('hidden');
  const rect = target.getBoundingClientRect();
  const tipRect = tooltip.getBoundingClientRect();
  const margin = 8;
  let left = rect.left;
  left = Math.min(Math.max(margin, left), Math.max(margin, window.innerWidth - tipRect.width - margin));
  let top = rect.bottom + 6;
  if (top + tipRect.height > window.innerHeight - margin) {
    top = Math.max(margin, rect.top - tipRect.height - 6);
  }
  tooltip.style.left = `${Math.round(left)}px`;
  tooltip.style.top = `${Math.round(top)}px`;
}

function setupTruncationTooltips() {
  if (!el.floatingTooltip) return;
  document.addEventListener('pointerover', (event) => {
    if (event.pointerType === 'touch') return;
    const target = event.target?.closest?.(TRUNCATED_TEXT_SELECTOR);
    if (target) showFloatingTooltip(target);
  });
  document.addEventListener('pointerout', (event) => {
    const target = event.target?.closest?.(TRUNCATED_TEXT_SELECTOR);
    if (!target) return;
    if (event.relatedTarget && target.contains(event.relatedTarget)) return;
    hideFloatingTooltip();
  });
  window.addEventListener('scroll', hideFloatingTooltip, true);
  window.addEventListener('resize', hideFloatingTooltip);
  document.addEventListener('pointerdown', hideFloatingTooltip);
}

// ---------------- Sidebar layout (desktop width / collapse) ----------------

function isMobileViewport() {
  return window.matchMedia('(max-width: 900px)').matches;
}

function clampSidebarWidth(width) {
  const value = Number(width);
  if (!Number.isFinite(value)) return SIDEBAR_DEFAULT_WIDTH;
  return Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, Math.round(value)));
}

function loadSidebarLayout() {
  try {
    const savedWidth = Number(localStorage.getItem(SIDEBAR_WIDTH_KEY));
    if (Number.isFinite(savedWidth) && savedWidth > 0) state.sidebarWidth = clampSidebarWidth(savedWidth);
  } catch {
    // остаётся ширина по умолчанию
  }
  try {
    state.sidebarHidden = localStorage.getItem(SIDEBAR_HIDDEN_KEY) === '1';
  } catch {
    state.sidebarHidden = false;
  }
}

function saveSidebarLayout() {
  try {
    localStorage.setItem(SIDEBAR_WIDTH_KEY, String(state.sidebarWidth));
    localStorage.setItem(SIDEBAR_HIDDEN_KEY, state.sidebarHidden ? '1' : '0');
  } catch {
    // игнорируем — состояние просто не сохранится
  }
}

function applySidebarWidth() {
  if (!el.app) return;
  state.sidebarWidth = clampSidebarWidth(state.sidebarWidth);
  el.app.style.setProperty('--sidebar-width', `${state.sidebarWidth}px`);
  if (el.sidebarResizer) el.sidebarResizer.setAttribute('aria-valuenow', String(state.sidebarWidth));
}

function updateMenuButton() {
  if (!el.menuBtn) return;
  const expanded = isMobileViewport() ? el.sidebar.classList.contains('open') : !state.sidebarHidden;
  el.menuBtn.setAttribute('aria-expanded', String(expanded));
  el.menuBtn.setAttribute('aria-label', expanded ? 'Скрыть меню' : 'Показать меню');
  el.menuBtn.title = expanded ? 'Свернуть меню' : 'Показать меню';
}

function applySidebarHidden() {
  if (!el.app) return;
  el.app.classList.toggle('sidebar-collapsed', state.sidebarHidden);
  updateMenuButton();
}

function toggleDesktopSidebar() {
  state.sidebarHidden = !state.sidebarHidden;
  applySidebarHidden();
  saveSidebarLayout();
}

function handleMenuToggle() {
  if (isMobileViewport()) {
    if (el.sidebar.classList.contains('open')) closeMobileSidebar();
    else openMobileSidebar();
  } else {
    toggleDesktopSidebar();
  }
}

function setupSidebarResizer() {
  const resizer = el.sidebarResizer;
  if (!resizer || !el.app) return;
  let dragging = false;
  let pointerId = null;

  const start = (event) => {
    if (isMobileViewport() || state.sidebarHidden) return;
    if (typeof event.button === 'number' && event.button !== 0) return;
    dragging = true;
    pointerId = event.pointerId ?? null;
    if (pointerId !== null) {
      try {
        resizer.setPointerCapture(pointerId);
      } catch {
        // pointer capture может быть недоступен
      }
    }
    el.app.classList.add('resizing');
    document.body.classList.add('sidebar-resizing');
    event.preventDefault();
  };

  const move = (event) => {
    if (!dragging) return;
    if (pointerId !== null && event.pointerId !== undefined && event.pointerId !== pointerId) return;
    const rect = el.app.getBoundingClientRect();
    state.sidebarWidth = clampSidebarWidth(event.clientX - rect.left);
    applySidebarWidth();
  };

  const finish = (event) => {
    if (!dragging) return;
    if (pointerId !== null && event?.pointerId !== undefined && event.pointerId !== pointerId) return;
    dragging = false;
    if (pointerId !== null) {
      try {
        resizer.releasePointerCapture(pointerId);
      } catch {
        // игнорируем
      }
    }
    pointerId = null;
    el.app.classList.remove('resizing');
    document.body.classList.remove('sidebar-resizing');
    saveSidebarLayout();
  };

  resizer.addEventListener('pointerdown', start);
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', finish);
  window.addEventListener('pointercancel', finish);
  resizer.addEventListener('lostpointercapture', () => {
    if (!dragging) return;
    dragging = false;
    pointerId = null;
    el.app.classList.remove('resizing');
    document.body.classList.remove('sidebar-resizing');
    saveSidebarLayout();
  });

  resizer.addEventListener('keydown', (event) => {
    if (isMobileViewport() || state.sidebarHidden) return;
    let next = state.sidebarWidth;
    const step = event.shiftKey ? 32 : 16;
    if (event.key === 'ArrowLeft') next -= step;
    else if (event.key === 'ArrowRight') next += step;
    else if (event.key === 'Home') next = SIDEBAR_MIN_WIDTH;
    else if (event.key === 'End') next = SIDEBAR_MAX_WIDTH;
    else return;
    event.preventDefault();
    state.sidebarWidth = clampSidebarWidth(next);
    applySidebarWidth();
    saveSidebarLayout();
  });
}

// ---------------- Mobile ----------------

function closeMobileSidebar() {
  const wasOpen = el.sidebar.classList.contains('open');
  el.sidebar.classList.remove('open');
  el.sidebarOverlay.classList.add('hidden');
  if (wasOpen) updateMenuButton();
}

function openMobileSidebar() {
  el.sidebar.classList.add('open');
  el.sidebarOverlay.classList.remove('hidden');
  updateMenuButton();
}

// ---------------- Init ----------------

function bindEvents() {
  el.composerForm.addEventListener('submit', (e) => {
    e.preventDefault();
    sendMessage(el.messageInput.value);
  });

  el.profileBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleProfileMenu();
  });
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.profile-wrap')) toggleProfileMenu(false);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') toggleProfileMenu(false);
  });

  el.messageInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      sendMessage(el.messageInput.value);
    }
  });
  el.messageInput.addEventListener('input', autoResizeInput);

  el.stopBtn.addEventListener('click', () => {
    state.abortController?.abort();
  });

  el.logoutBtn?.addEventListener('click', async () => {
    el.logoutBtn.disabled = true;
    toggleProfileMenu(false);
    historyEventsSource?.close();
    historyEventsSource = null;
    try {
      await fetch('/api/logout', { method: 'POST' });
    } catch {
      // даже при ошибке сети переходим на страницу входа
    }
    window.location.href = '/login';
  });

  el.newChatBtn.addEventListener('click', newChat);
  el.menuBtn.addEventListener('click', handleMenuToggle);
  el.sidebarOverlay.addEventListener('click', closeMobileSidebar);
  window.addEventListener('resize', () => {
    if (!isMobileViewport() && el.sidebar.classList.contains('open')) closeMobileSidebar();
    updateMenuButton();
  });

  document.querySelectorAll('.side-toggle[data-toggle]').forEach((btn) => {
    btn.addEventListener('click', () => toggleSidebarSection(btn.dataset.toggle));
  });
  document.querySelectorAll('.side-clear[data-clear]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (btn.dataset.clear === 'history') clearAllHistory();
      else if (btn.dataset.clear === 'reports') clearAllReports();
    });
  });

  el.chatInner.addEventListener('click', (e) => {
    const link = e.target.closest('a.export-btn[data-export-id]');
    if (link) {
      e.preventDefault();
      downloadExport(link.dataset.exportId, link);
      return;
    }
    const pptxBtn = e.target.closest('button.pptx-btn');
    if (pptxBtn) {
      e.preventDefault();
      downloadPptx(pptxBtn);
    }
  });
}

async function init() {
  loadSidebarState();
  applySidebarState();
  loadSidebarLayout();
  applySidebarWidth();
  applySidebarHidden();
  bindEvents();
  setupSidebarResizer();
  setupTruncationTooltips();

  await loadProfile();
  loadSessionsForUser(state.profile);
  renderQuickPrompts();
  renderHistory();
  updateChatTitle();
  renderChat();
  el.messageInput.focus();

  checkHealth();
  loadSessionsFromServer();
  startHistoryEvents();
  if (hasPermission('tools.list_scenarios')) loadScenarios();
  if (hasPermission('reports.view')) refreshReports();
}

init();
