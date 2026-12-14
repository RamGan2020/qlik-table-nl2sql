// Семантическое ядро на время веб-сессии: для новой сессии рендерится один раз
// (снимок фиксируется в памяти) и переиспользуется во всех запросах этой сессии.
// При отсутствии sessionId (внешний API-клиент) ядро рендерится на каждый запрос.

export function createSemanticSessionStore({
  getSemantic,
  render,
  ttlMs = 24 * 60 * 60 * 1000,
  maxSessions = 200,
} = {}) {
  if (typeof getSemantic !== 'function' || typeof render !== 'function') {
    throw new Error('createSemanticSessionStore: нужны функции getSemantic и render');
  }
  const sessions = new Map();

  function cleanup() {
    const now = Date.now();
    for (const [id, entry] of sessions) {
      if (now - entry.lastUsedAt > ttlMs) sessions.delete(id);
    }
  }

  function evict() {
    while (sessions.size > maxSessions) {
      let oldestId = null;
      let oldestAt = Infinity;
      for (const [id, entry] of sessions) {
        if (entry.lastUsedAt < oldestAt) {
          oldestAt = entry.lastUsedAt;
          oldestId = id;
        }
      }
      if (!oldestId) break;
      sessions.delete(oldestId);
    }
  }

  return {
    get(sessionId) {
      const key = typeof sessionId === 'string' && sessionId.trim()
        ? sessionId.trim().slice(0, 128)
        : null;
      if (!key) {
        return render(getSemantic());
      }
      cleanup();
      const existing = sessions.get(key);
      if (existing) {
        existing.lastUsedAt = Date.now();
        return existing.text;
      }
      const text = render(getSemantic());
      sessions.set(key, { text, createdAt: Date.now(), lastUsedAt: Date.now() });
      evict();
      return text;
    },
    size() {
      cleanup();
      return sessions.size;
    },
    clear() {
      sessions.clear();
    },
  };
}
