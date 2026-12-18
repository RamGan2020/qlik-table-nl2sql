// TLS-сертификат для HTTPS-сервера: использует файлы из env (HTTPS_CERT_PATH/HTTPS_KEY_PATH),
// а если их нет — генерирует самоподписанный сертификат с SAN для localhost/127.0.0.1 и
// дополнительных IP/доменов из HTTPS_SAN_IPS/HTTPS_SAN_DNS.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import selfsigned from 'selfsigned';

function splitList(value) {
  return String(value ?? '')
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function resolvePath(serverRoot, value, fallback) {
  const raw = value && String(value).trim() ? String(value).trim() : fallback;
  return isAbsolute(raw) ? raw : resolve(serverRoot, raw);
}

export async function ensureTlsCertificate({
  serverRoot,
  certPath,
  keyPath,
  extraIps = [],
  extraDns = [],
  commonName = 'localhost',
} = {}) {
  const certFile = resolvePath(serverRoot, certPath, 'certs/server.crt');
  const keyFile = resolvePath(serverRoot, keyPath, 'certs/server.key');

  if (existsSync(certFile) && existsSync(keyFile)) {
    return {
      cert: readFileSync(certFile, 'utf8'),
      key: readFileSync(keyFile, 'utf8'),
      certFile,
      keyFile,
      generated: false,
    };
  }

  const dnsNames = [...new Set(['localhost', 'qlik-table-agent', ...extraDns])];
  const ipAddresses = [...new Set(['127.0.0.1', '::1', ...extraIps])];
  const altNames = [
    ...dnsNames.map((value) => ({ type: 2, value })),
    ...ipAddresses.map((ip) => ({ type: 7, ip })),
  ];

  const notBeforeDate = new Date();
  const notAfterDate = new Date(notBeforeDate);
  notAfterDate.setFullYear(notAfterDate.getFullYear() + 1);

  const pems = await selfsigned.generate(
    [{ name: 'commonName', value: commonName }],
    {
      keyType: 'rsa',
      keySize: 2048,
      algorithm: 'sha256',
      notBeforeDate,
      notAfterDate,
      extensions: [
        { name: 'basicConstraints', cA: false },
        { name: 'keyUsage', digitalSignature: true, keyEncipherment: true },
        { name: 'extKeyUsage', serverAuth: true },
        { name: 'subjectAltName', altNames },
      ],
    },
  );

  mkdirSync(dirname(certFile), { recursive: true });
  mkdirSync(dirname(keyFile), { recursive: true });
  writeFileSync(certFile, pems.cert, { encoding: 'utf8' });
  writeFileSync(keyFile, pems.private, { encoding: 'utf8', mode: 0o600 });

  return {
    cert: pems.cert,
    key: pems.private,
    certFile,
    keyFile,
    generated: true,
  };
}

export { splitList };
