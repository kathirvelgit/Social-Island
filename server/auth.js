'use strict';

const crypto = require('node:crypto');
const { promisify } = require('node:util');
const {
  validateUsername,
  validatePassword,
  validateDob,
  validateGender,
  validateLanguage,
} = require('./validators');
const { RateLimiter } = require('./moderation');

const scrypt = promisify(crypto.scrypt);
const COOKIE_NAME = 'si_session';

// ---------- passwords ----------

async function hashSecret(secret) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(secret, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$16384$8$1$${salt.toString('base64')}$${key.toString('base64')}`;
}

async function verifySecret(secret, stored) {
  const parts = String(stored).split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, N, r, p, saltB64, keyB64] = parts;
  const expected = Buffer.from(keyB64, 'base64');
  const actual = await scrypt(secret, Buffer.from(saltB64, 'base64'), expected.length, {
    N: Number(N),
    r: Number(r),
    p: Number(p),
  });
  return crypto.timingSafeEqual(actual, expected);
}

// ---------- recovery code ----------

const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no 0/O/1/I/L

function generateRecoveryCode() {
  const bytes = crypto.randomBytes(16);
  let raw = '';
  for (let i = 0; i < 16; i++) raw += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  return raw.match(/.{4}/g).join('-');
}

function normalizeRecoveryCode(input) {
  return String(input || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
}

// ---------- session token (signed cookie value) ----------

const b64url = (buf) => Buffer.from(buf).toString('base64url');

function signToken(payload, secret) {
  const body = b64url(JSON.stringify(payload));
  const sig = crypto.createHmac('sha256', secret).update(body).digest('base64url');
  return `${body}.${sig}`;
}

function verifyToken(token, secret, now = Date.now()) {
  if (typeof token !== 'string') return null;
  const [body, sig] = token.split('.');
  if (!body || !sig) return null;
  const expected = crypto.createHmac('sha256', secret).update(body).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (typeof payload.u !== 'number' || typeof payload.e !== 'number' || payload.e < now) return null;
    return payload;
  } catch {
    return null;
  }
}

// ---------- cookies ----------

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i === -1) continue;
    const key = part.slice(0, i).trim();
    if (key) out[key] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function sessionCookie(token, { maxAgeSeconds, secure }) {
  const parts = [`${COOKIE_NAME}=${encodeURIComponent(token)}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${maxAgeSeconds}`];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

function clearCookie(secure) {
  return `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure ? '; Secure' : ''}`;
}

// ---------- service ----------

function publicUser(user) {
  return { username: user.username, gender: user.gender, language: user.language };
}

function createAuth({ db, config, now = Date.now }) {
  const loginLimiter = new RateLimiter(10, 15 * 60 * 1000); // per IP + username
  const signupLimiter = new RateLimiter(8, 60 * 60 * 1000); // per IP
  const recoverLimiter = new RateLimiter(5, 60 * 60 * 1000); // per IP + username
  const maxAgeSeconds = config.sessionDays * 24 * 3600;
  // Verifying against this keeps login timing the same for unknown usernames.
  const dummyHashPromise = hashSecret('not-a-real-password');

  function issueToken(user) {
    return signToken({ u: user.id, v: user.session_version, e: now() + maxAgeSeconds * 1000 }, config.secret);
  }

  function cookieFor(user) {
    return sessionCookie(issueToken(user), { maxAgeSeconds, secure: config.cookieSecure });
  }

  /** Reads the cookie header and returns the user, or null. */
  function userFromCookieHeader(header) {
    const token = parseCookies(header)[COOKIE_NAME];
    const payload = verifyToken(token, config.secret, now());
    if (!payload) return null;
    const user = db.getUserById(payload.u);
    if (!user || user.session_version !== payload.v) return null;
    return user;
  }

  function banInfo(user) {
    return {
      error: 'banned',
      message: user.perma_banned
        ? 'This account has been banned.'
        : 'This account is suspended for a while because of reports.',
      until: user.perma_banned ? null : user.banned_until,
    };
  }

  async function signup(body, ip) {
    if (!signupLimiter.hit(ip, now())) {
      return { status: 429, body: { error: 'Too many sign-ups from this network. Try again later.' } };
    }
    const b = body || {};
    const checks = [
      validateUsername(b.username),
      validatePassword(b.password),
      validateGender(b.gender),
      validateLanguage(b.language),
      validateDob(b.dob, config.minAge, now()),
    ];
    const bad = checks.find((c) => !c.ok);
    if (bad) return { status: 400, body: { error: bad.error } };
    if (b.confirm18 !== true) {
      return { status: 400, body: { error: 'Please confirm that you are 18 or older.' } };
    }
    if (b.acceptTerms !== true) {
      return { status: 400, body: { error: 'Please accept the Terms and Privacy Policy.' } };
    }

    const [username, password, gender, language] = checks.map((c) => c.value);
    if (db.getUserByUsername(username)) {
      return { status: 409, body: { error: 'That username is taken. Try another one.' } };
    }

    const recoveryCode = generateRecoveryCode();
    const [passwordHash, recoveryHash] = await Promise.all([
      hashSecret(password),
      hashSecret(normalizeRecoveryCode(recoveryCode)),
    ]);

    let id;
    try {
      id = db.createUser({ username, passwordHash, recoveryHash, gender, language }, now());
    } catch {
      return { status: 409, body: { error: 'That username is taken. Try another one.' } };
    }
    const user = db.getUserById(id);
    return {
      status: 201,
      cookie: cookieFor(user),
      body: { ok: true, user: publicUser(user), recoveryCode },
    };
  }

  async function login(body, ip) {
    const name = String((body && body.username) || '').trim();
    const password = String((body && body.password) || '');
    const key = `${ip}|${name.toLowerCase()}`;
    if (loginLimiter.blocked(key, now())) {
      return { status: 429, body: { error: 'Too many attempts. Wait a few minutes and try again.' } };
    }

    const user = name ? db.getUserByUsername(name) : null;
    const ok = await verifySecret(password, user ? user.password_hash : await dummyHashPromise);
    if (!user || !ok) {
      loginLimiter.hit(key, now());
      return { status: 401, body: { error: 'Wrong username or password.' } };
    }
    loginLimiter.reset(key);
    if (db.isBanned(user, now())) return { status: 403, body: banInfo(user) };

    db.touchUser(user.id, now());
    return { status: 200, cookie: cookieFor(user), body: { ok: true, user: publicUser(user) } };
  }

  async function recover(body, ip) {
    const name = String((body && body.username) || '').trim();
    const key = `${ip}|${name.toLowerCase()}`;
    if (!recoverLimiter.hit(key, now())) {
      return { status: 429, body: { error: 'Too many attempts. Try again in an hour.' } };
    }
    const passwordCheck = validatePassword(body && body.newPassword);
    if (!passwordCheck.ok) return { status: 400, body: { error: passwordCheck.error } };

    const code = normalizeRecoveryCode(body && body.recoveryCode);
    const user = name ? db.getUserByUsername(name) : null;
    const ok = await verifySecret(code, user ? user.recovery_hash : await dummyHashPromise);
    if (!user || !ok) {
      return { status: 401, body: { error: 'Username or recovery code is wrong.' } };
    }

    // A recovery code works once. We hand out a fresh one.
    const newCode = generateRecoveryCode();
    const [passwordHash, recoveryHash] = await Promise.all([
      hashSecret(passwordCheck.value),
      hashSecret(normalizeRecoveryCode(newCode)),
    ]);
    db.setCredentials(user.id, passwordHash, recoveryHash); // also logs out old sessions
    recoverLimiter.reset(key);
    const fresh = db.getUserById(user.id);
    if (db.isBanned(fresh, now())) return { status: 403, body: banInfo(fresh) };
    return { status: 200, cookie: cookieFor(fresh), body: { ok: true, user: publicUser(fresh), recoveryCode: newCode } };
  }

  return {
    signup,
    login,
    recover,
    userFromCookieHeader,
    banInfo,
    publicUser,
    clearCookie: () => clearCookie(config.cookieSecure),
  };
}

module.exports = {
  createAuth,
  hashSecret,
  verifySecret,
  generateRecoveryCode,
  normalizeRecoveryCode,
  signToken,
  verifyToken,
  parseCookies,
  COOKIE_NAME,
};
