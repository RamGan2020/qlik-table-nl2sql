// Ограничитель неудачных попыток входа по IP.
// Неудачные попытки считаются в скользящем окне windowMs; при достижении maxAttempts
// IP блокируется на lockoutMs (ровно заданное число секунд из env) — ответ 429 + Retry-After.
// После истечения блокировки счётчик сбрасывается; успешный вход также сбрасывает счётчик.

export function createAuthRateLimiter({
  maxAttempts = 10,
  windowMs = 15 * 60 * 1000,
  lockoutMs = 60 * 1000,
  now = Date.now,
} = {}) {
  const entries = new Map(); // ip -> { failures: number[], lockedUntil: number }

  function pruneEntry(ip, current) {
    const entry = entries.get(ip);
    if (!entry) return null;
    if (entry.lockedUntil) {
      if (current < entry.lockedUntil) return entry;
      entries.delete(ip);
      return null;
    }
    const fresh = entry.failures.filter((ts) => current - ts < windowMs);
    if (fresh.length) {
      entry.failures = fresh;
      return entry;
    }
    entries.delete(ip);
    return null;
  }

  return {
    check(ip) {
      const current = now();
      const entry = pruneEntry(ip, current);
      if (entry?.lockedUntil) {
        return {
          allowed: false,
          remaining: 0,
          retryAfterSec: Math.max(1, Math.ceil((entry.lockedUntil - current) / 1000)),
        };
      }
      const used = entry?.failures?.length ?? 0;
      return {
        allowed: true,
        remaining: Math.max(0, maxAttempts - used),
        retryAfterSec: 0,
      };
    },

    recordFailure(ip) {
      const current = now();
      const entry = pruneEntry(ip, current);
      if (entry?.lockedUntil) {
        return {
          locked: true,
          failures: maxAttempts,
          remaining: 0,
          retryAfterSec: Math.max(1, Math.ceil((entry.lockedUntil - current) / 1000)),
        };
      }
      const failures = entry ? entry.failures : [];
      failures.push(current);
      if (failures.length >= maxAttempts) {
        const lockedUntil = current + lockoutMs;
        entries.set(ip, { failures: [], lockedUntil });
        return {
          locked: true,
          failures: maxAttempts,
          remaining: 0,
          retryAfterSec: Math.max(1, Math.ceil(lockoutMs / 1000)),
        };
      }
      entries.set(ip, { failures, lockedUntil: 0 });
      return {
        locked: false,
        failures: failures.length,
        remaining: Math.max(0, maxAttempts - failures.length),
        retryAfterSec: 0,
      };
    },

    reset(ip) {
      entries.delete(ip);
    },

    sweep() {
      const current = now();
      for (const ip of [...entries.keys()]) {
        pruneEntry(ip, current);
      }
    },

    size() {
      return entries.size;
    },
  };
}
