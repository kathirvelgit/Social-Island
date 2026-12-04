'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

// Tiny .env reader so we do not need an extra package.
function loadEnvFile(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return;
  }
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!m || line.trim().startsWith('#')) continue;
    let value = m[2];
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[m[1]] === undefined) process.env[m[1]] = value;
  }
}

function persistedSecret(dataDir) {
  const file = path.join(dataDir, '.secret');
  try {
    const existing = fs.readFileSync(file, 'utf8').trim();
    if (existing.length >= 32) return existing;
  } catch {
    /* create below */
  }
  fs.mkdirSync(dataDir, { recursive: true });
  const secret = crypto.randomBytes(48).toString('hex');
  fs.writeFileSync(file, secret, { mode: 0o600 });
  return secret;
}

function loadConfig(overrides = {}) {
  const root = path.resolve(__dirname, '..');
  loadEnvFile(path.join(root, '.env'));
  const env = process.env;

  const dataDir = path.resolve(root, overrides.dataDir || env.DATA_DIR || 'data');
  const dbPath =
    overrides.dbPath || (env.DB_PATH ? path.resolve(root, env.DB_PATH) : path.join(dataDir, 'social-island.db'));
  const isProd = (overrides.isProd ?? env.NODE_ENV === 'production') === true;

  if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(dbPath), { recursive: true });

  return {
    siteName: 'Social Island',
    root,
    publicDir: path.join(root, 'public'),
    port: Number(env.PORT) || 3000,
    dataDir,
    dbPath,
    isProd,
    cookieSecure: overrides.cookieSecure ?? (env.COOKIE_SECURE ? env.COOKIE_SECURE === '1' : isProd),
    trustProxy: overrides.trustProxy ?? (Number(env.TRUST_PROXY) || 0), // how many proxies sit in front of the app
    secret: overrides.secret || env.SESSION_SECRET || persistedSecret(dataDir),
    adminUser: overrides.adminUser || env.ADMIN_USER || 'admin',
    adminPassword: overrides.adminPassword ?? env.ADMIN_PASSWORD ?? '',
    contactEmail: env.CONTACT_EMAIL || 'support@example.com',
    sessionDays: 30,
    minAge: 18,
    reportsToBan: 3, // different people who reported the same user...
    reportWindowMs: 7 * 24 * 3600 * 1000, // ...within this time
    autoBanHours: 24,
    reportableWindowMs: 5 * 60 * 1000, // you can still report someone for 5 min after the chat ends
    ...overrides.extra,
  };
}

module.exports = { loadConfig };
