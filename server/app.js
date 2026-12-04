'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { GENDERS, LANGUAGES, REPORT_REASONS } = require('./validators');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
};

const PAGES = {
  '/': 'index.html',
  '/terms': 'terms.html',
  '/privacy': 'privacy.html',
  '/guidelines': 'guidelines.html',
  '/contact': 'contact.html',
};

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Content-Security-Policy': [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com",
    "img-src 'self' data:",
    "connect-src 'self' ws: wss:",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
  ].join('; '),
};

const MAX_BODY = 10 * 1024;

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function createApp({ db, auth, config, now = Date.now }) {
  let chat = null; // set later with setChat (admin bans need to kick live users)

  // ----- helpers -----
  function clientIp(req) {
    const remote = req.socket.remoteAddress || 'unknown';
    const hops = config.trustProxy;
    if (!hops) return remote;
    const list = String(req.headers['x-forwarded-for'] || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    // The proxies add their view of the visitor on the right, so count from the right.
    return list[list.length - hops] || list[0] || remote;
  }

  function send(res, status, body, headers = {}) {
    const isObject = body !== null && typeof body === 'object' && !Buffer.isBuffer(body);
    const payload = isObject ? JSON.stringify(body) : body;
    res.writeHead(status, {
      ...SECURITY_HEADERS,
      ...(isObject ? { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } : {}),
      ...headers,
    });
    res.end(payload);
  }

  function readJson(req) {
    return new Promise((resolve, reject) => {
      const type = String(req.headers['content-type'] || '');
      if (!type.toLowerCase().startsWith('application/json')) {
        return reject(Object.assign(new Error('Send JSON.'), { status: 415 }));
      }
      let size = 0;
      const chunks = [];
      req.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_BODY) {
          reject(Object.assign(new Error('Request is too big.'), { status: 413 }));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        try {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve(text ? JSON.parse(text) : {});
        } catch {
          reject(Object.assign(new Error('Invalid JSON.'), { status: 400 }));
        }
      });
      req.on('error', reject);
    });
  }

  // Blocks other websites from making a visitor's browser post to us.
  function sameOrigin(req) {
    const origin = req.headers.origin;
    if (!origin) return true;
    try {
      return new URL(origin).host === req.headers.host;
    } catch {
      return false;
    }
  }

  function adminAllowed(req) {
    if (!config.adminPassword) return false;
    const header = String(req.headers.authorization || '');
    if (!header.startsWith('Basic ')) return false;
    const [user, ...rest] = Buffer.from(header.slice(6), 'base64').toString('utf8').split(':');
    const pass = rest.join(':');
    return safeEqual(user, config.adminUser) && safeEqual(pass, config.adminPassword);
  }

  // ----- static files -----
  function serveFile(res, file, { cache = false } = {}) {
    fs.readFile(file, (err, data) => {
      if (err) return send(res, 404, 'Not found', { 'Content-Type': 'text/plain; charset=utf-8' });
      const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
      send(res, 200, data, {
        'Content-Type': type,
        'Cache-Control': cache ? 'public, max-age=3600' : 'no-cache',
      });
    });
  }

  function serveStatic(res, pathname) {
    const page = PAGES[pathname];
    if (page) return serveFile(res, path.join(config.publicDir, page));

    let rel;
    try {
      rel = decodeURIComponent(pathname).replace(/^\/+/, '');
    } catch {
      return send(res, 400, 'Bad request', { 'Content-Type': 'text/plain; charset=utf-8' });
    }
    const file = path.resolve(config.publicDir, rel);
    const inside = file.startsWith(config.publicDir + path.sep);
    if (!inside || path.extname(file) === '' || path.basename(file).startsWith('.')) {
      return send(res, 404, 'Not found', { 'Content-Type': 'text/plain; charset=utf-8' });
    }
    serveFile(res, file, { cache: /\.(svg|png|ico)$/.test(file) });
  }

  // ----- public API -----
  const authRoutes = {
    '/api/signup': (body, ip) => auth.signup(body, ip),
    '/api/login': (body, ip) => auth.login(body, ip),
    '/api/recover': (body, ip) => auth.recover(body, ip),
  };

  async function handleApi(req, res, pathname) {
    if (req.method === 'GET' && pathname === '/api/options') {
      return send(res, 200, {
        siteName: config.siteName,
        minAge: config.minAge,
        contactEmail: config.contactEmail,
        genders: GENDERS,
        languages: LANGUAGES,
        reportReasons: REPORT_REASONS,
      });
    }

    if (req.method === 'GET' && pathname === '/api/me') {
      const user = auth.userFromCookieHeader(req.headers.cookie);
      if (!user) return send(res, 401, { error: 'Not signed in.' });
      if (db.isBanned(user, now())) return send(res, 403, auth.banInfo(user));
      return send(res, 200, { user: auth.publicUser(user) });
    }

    if (req.method !== 'POST') return send(res, 404, { error: 'Not found.' });
    if (!sameOrigin(req)) return send(res, 403, { error: 'Request blocked.' });

    if (pathname === '/api/logout') {
      return send(res, 200, { ok: true }, { 'Set-Cookie': auth.clearCookie() });
    }

    const route = authRoutes[pathname];
    if (!route) return send(res, 404, { error: 'Not found.' });
    const body = await readJson(req);
    const result = await route(body, clientIp(req));
    return send(res, result.status, result.body, result.cookie ? { 'Set-Cookie': result.cookie } : {});
  }

  // ----- admin -----
  function reportView(r) {
    return {
      id: r.id,
      reason: r.reason,
      details: r.details,
      status: r.status,
      createdAt: r.created_at,
      reporter: { id: r.reporter_id, name: r.reporter_name },
      reported: {
        id: r.reported_id,
        name: r.reported_name,
        banned: Boolean(r.perma_banned || r.banned_until > now()),
      },
    };
  }

  function userView(u) {
    return {
      id: u.id,
      username: u.username,
      gender: u.gender,
      language: u.language,
      createdAt: u.created_at,
      lastSeen: u.last_seen,
      banned: db.isBanned(u, now()),
      permanent: Boolean(u.perma_banned),
      bannedUntil: u.banned_until,
      reason: u.ban_reason,
    };
  }

  function applyAdminBan(userId, action, hours) {
    if (action === 'unban') {
      db.unbanUser(userId);
      return;
    }
    const permanent = action === 'permaban';
    const h = Math.min(Math.max(Number(hours) || 24, 1), 24 * 365);
    if (chat) chat.applyBan(userId, { hours: h, permanent, reason: 'admin' });
    else db.banUser(userId, { until: permanent ? 0 : now() + h * 3600 * 1000, permanent, reason: 'admin' });
  }

  async function handleAdmin(req, res, pathname, url) {
    if (!config.adminPassword) return send(res, 404, 'Not found', { 'Content-Type': 'text/plain; charset=utf-8' });
    if (!adminAllowed(req)) {
      return send(res, 401, 'Sign in required', {
        'WWW-Authenticate': 'Basic realm="Social Island admin", charset="UTF-8"',
        'Content-Type': 'text/plain; charset=utf-8',
      });
    }

    if (req.method === 'GET' && (pathname === '/admin' || pathname === '/admin/')) {
      return serveFile(res, path.join(config.publicDir, 'admin.html'));
    }

    if (req.method === 'GET' && pathname === '/admin/api/stats') {
      return send(res, 200, { ...db.stats(now()), online: chat ? chat.onlineCount() : 0 });
    }

    if (req.method === 'GET' && pathname === '/admin/api/reports') {
      const status = ['open', 'dismissed', 'actioned', 'all'].includes(url.searchParams.get('status'))
        ? url.searchParams.get('status')
        : 'open';
      return send(res, 200, { reports: db.listReports(status, 100).map(reportView) });
    }

    if (req.method === 'GET' && pathname === '/admin/api/users') {
      return send(res, 200, { users: db.searchUsers(url.searchParams.get('q') || '', 50).map(userView) });
    }

    if (req.method === 'POST') {
      if (!sameOrigin(req)) return send(res, 403, { error: 'Request blocked.' });
      const body = await readJson(req);

      let m = pathname.match(/^\/admin\/api\/reports\/(\d+)$/);
      if (m) {
        const id = Number(m[1]);
        const report = db.listReports('all', 1000).find((r) => r.id === id);
        if (!report) return send(res, 404, { error: 'Report not found.' });
        if (body.action === 'dismiss') {
          db.setReportStatus(id, 'dismissed');
        } else if (body.action === 'ban' || body.action === 'permaban') {
          applyAdminBan(report.reported_id, body.action, body.hours);
          db.setReportStatus(id, 'actioned');
        } else {
          return send(res, 400, { error: 'Unknown action.' });
        }
        return send(res, 200, { ok: true });
      }

      m = pathname.match(/^\/admin\/api\/users\/(\d+)$/);
      if (m) {
        if (!['ban', 'permaban', 'unban'].includes(body.action)) return send(res, 400, { error: 'Unknown action.' });
        const user = db.getUserById(Number(m[1]));
        if (!user) return send(res, 404, { error: 'User not found.' });
        applyAdminBan(user.id, body.action, body.hours);
        return send(res, 200, { ok: true, user: userView(db.getUserById(user.id)) });
      }
    }

    return send(res, 404, { error: 'Not found.' });
  }

  // ----- main handler -----
  async function handler(req, res) {
    try {
      const url = new URL(req.url, 'http://localhost');
      const pathname = url.pathname;

      if (pathname.startsWith('/api/')) return await handleApi(req, res, pathname);
      if (pathname === '/admin' || pathname.startsWith('/admin/')) return await handleAdmin(req, res, pathname, url);
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return send(res, 405, 'Method not allowed', { 'Content-Type': 'text/plain; charset=utf-8' });
      }
      return serveStatic(res, pathname);
    } catch (err) {
      if (err && err.status) return send(res, err.status, { error: err.message });
      console.error('[http] error:', err);
      if (!res.headersSent) return send(res, 500, { error: 'Something went wrong. Try again.' });
      res.end();
    }
  }

  return { handler, setChat: (c) => (chat = c), clientIp };
}

module.exports = { createApp };
