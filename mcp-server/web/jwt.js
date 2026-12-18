// JWT (HS256) без внешних зависимостей: подпись, проверка подписи и срока действия.
// Секрет подписи задаётся в .env (JWT_SECRET).

import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';

const DEFAULT_ISSUER = 'qlik-table-agent';

function b64urlJson(obj) {
  return Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
}

function hmacSign(data, secret) {
  return createHmac('sha256', secret).update(data).digest('base64url');
}

export function signJwt({
  sub,
  secret,
  expiresInSec,
  issuer = DEFAULT_ISSUER,
  jti = randomUUID(),
}) {
  const now = Math.floor(Date.now() / 1000);
  const ttl = Math.max(1, Math.floor(expiresInSec));
  const header = b64urlJson({ alg: 'HS256', typ: 'JWT' });
  const payload = b64urlJson({
    sub,
    iss: issuer,
    iat: now,
    nbf: now,
    exp: now + ttl,
    jti,
  });
  const data = `${header}.${payload}`;
  return {
    token: `${data}.${hmacSign(data, secret)}`,
    jti,
    expiresAt: (now + ttl) * 1000,
    expiresIn: ttl,
  };
}

export function verifyJwt(token, secret, { issuer = DEFAULT_ISSUER } = {}) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [headerB64, payloadB64, signature] = parts;
  if (!headerB64 || !payloadB64 || !signature) return null;

  let header;
  try {
    header = JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!header || header.alg !== 'HS256' || header.typ !== 'JWT') return null;

  const expected = hmacSign(`${headerB64}.${payloadB64}`, secret);
  const actualBuf = Buffer.from(signature, 'utf8');
  const expectedBuf = Buffer.from(expected, 'utf8');
  if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
    return null;
  }

  let payload;
  try {
    payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!payload || typeof payload !== 'object') return null;

  const now = Math.floor(Date.now() / 1000);
  if (typeof payload.sub !== 'string' || !payload.sub) return null;
  if (payload.iss !== issuer) return null;
  if (typeof payload.exp !== 'number' || payload.exp <= now) return null;
  if (typeof payload.iat !== 'number' || payload.iat > now + 60) return null;
  if (payload.nbf !== undefined && (typeof payload.nbf !== 'number' || payload.nbf > now + 5)) return null;
  if (typeof payload.jti !== 'string' || !payload.jti) return null;
  return payload;
}
