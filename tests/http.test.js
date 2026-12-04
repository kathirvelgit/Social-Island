'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { makeEnv } = require('./helpers');

async function withServer(fn, extra) {
  const env = makeEnv(extra);
  const server = http.createServer(env.app.handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const api = {
    get: (path, headers = {}) => fetch(base + path, { headers }),
    post: (path, body, headers = {}) =>
      fetch(base + path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(body),
      }),
  };
  try {
    await fn({ env, api, base });
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

const signupBody = (over = {}) => ({
  username: 'ravi_1',
  password: 'password123',
  gender: 'male',
  language: 'tamil',
  dob: '2000-05-20',
  confirm18: true,
  acceptTerms: true,
  ...over,
});

const cookieOf = (res) => (res.headers.get('set-cookie') || '').split(';')[0];

test('options endpoint lists choices', async () => {
  await withServer(async ({ api }) => {
    const res = await api.get('/api/options');
    const data = await res.json();
    assert.equal(res.status, 200);
    assert.equal(data.minAge, 18);
    assert.ok(data.genders.find((g) => g.id === 'female'));
    assert.ok(data.reportReasons.length >= 5);
  });
});

test('sign up gives a session cookie and a recovery code, then /api/me works', async () => {
  await withServer(async ({ api, env }) => {
    const res = await api.post('/api/signup', signupBody());
    const data = await res.json();
    assert.equal(res.status, 201);
    assert.match(data.recoveryCode, /^[A-Z2-9]{4}(-[A-Z2-9]{4}){3}$/);
    const setCookie = res.headers.get('set-cookie');
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /SameSite=Lax/);

    const me = await api.get('/api/me', { Cookie: cookieOf(res) });
    assert.equal(me.status, 200);
    assert.deepEqual((await me.json()).user, { username: 'ravi_1', gender: 'male', language: 'tamil' });

    const stored = env.db.getUserByUsername('ravi_1');
    assert.ok(stored.password_hash.startsWith('scrypt$'), 'password is hashed');
    assert.ok(!JSON.stringify(stored).includes('password123'));
    assert.ok(!('dob' in stored), 'date of birth is not stored');
  });
});

test('sign up refuses under 18, missing boxes, weak input and duplicates', async () => {
  await withServer(async ({ api }) => {
    const young = await api.post('/api/signup', signupBody({ dob: '2015-01-01' }));
    assert.equal(young.status, 400);
    assert.match((await young.json()).error, /18/);

    const noBox = await api.post('/api/signup', signupBody({ confirm18: false }));
    assert.equal(noBox.status, 400);
    const noTerms = await api.post('/api/signup', signupBody({ acceptTerms: undefined }));
    assert.equal(noTerms.status, 400);
    const weak = await api.post('/api/signup', signupBody({ password: 'short' }));
    assert.equal(weak.status, 400);
    const badGender = await api.post('/api/signup', signupBody({ gender: 'x' }));
    assert.equal(badGender.status, 400);

    assert.equal((await api.post('/api/signup', signupBody())).status, 201);
    const dup = await api.post('/api/signup', signupBody({ username: 'RAVI_1' }));
    assert.equal(dup.status, 409);
  });
});

test('login works, wrong password does not, and attempts are limited', async () => {
  await withServer(async ({ api }) => {
    await api.post('/api/signup', signupBody());
    const ok = await api.post('/api/login', { username: 'Ravi_1', password: 'password123' });
    assert.equal(ok.status, 200);
    assert.ok(cookieOf(ok).startsWith('si_session='));

    const wrong = await api.post('/api/login', { username: 'ravi_1', password: 'nope' });
    assert.equal(wrong.status, 401);
    const unknown = await api.post('/api/login', { username: 'ghost', password: 'whatever1' });
    assert.equal(unknown.status, 401);
    assert.equal((await wrong.json()).error, (await unknown.json()).error, 'same message for both');

    let last;
    for (let i = 0; i < 12; i++) last = await api.post('/api/login', { username: 'ravi_1', password: `bad${i}` });
    assert.equal(last.status, 429);
    const stillBlocked = await api.post('/api/login', { username: 'ravi_1', password: 'password123' });
    assert.equal(stillBlocked.status, 429, 'even the right password waits');
  });
});

test('banned users cannot log in or use an old session', async () => {
  await withServer(async ({ api, env }) => {
    const signup = await api.post('/api/signup', signupBody());
    const cookie = cookieOf(signup);
    const id = env.db.getUserByUsername('ravi_1').id;
    env.db.banUser(id, { until: env.clock.t + 3600000, permanent: false, reason: 'test' });

    const login = await api.post('/api/login', { username: 'ravi_1', password: 'password123' });
    assert.equal(login.status, 403);
    assert.equal((await login.json()).error, 'banned');
    const me = await api.get('/api/me', { Cookie: cookie });
    assert.equal(me.status, 403);
  });
});

test('recovery code resets the password once and signs out other sessions', async () => {
  await withServer(async ({ api }) => {
    const signup = await api.post('/api/signup', signupBody());
    const { recoveryCode } = await signup.json();
    const oldCookie = cookieOf(signup);

    const bad = await api.post('/api/recover', { username: 'ravi_1', recoveryCode: 'AAAA-BBBB-CCCC-DDDD', newPassword: 'newpassword1' });
    assert.equal(bad.status, 401);

    const res = await api.post('/api/recover', { username: 'ravi_1', recoveryCode: recoveryCode.toLowerCase(), newPassword: 'newpassword1' });
    const data = await res.json();
    assert.equal(res.status, 200);
    assert.notEqual(data.recoveryCode, recoveryCode, 'a new code is issued');

    assert.equal((await api.get('/api/me', { Cookie: oldCookie })).status, 401, 'old session is signed out');
    assert.equal((await api.get('/api/me', { Cookie: cookieOf(res) })).status, 200);
    assert.equal((await api.post('/api/login', { username: 'ravi_1', password: 'password123' })).status, 401);
    assert.equal((await api.post('/api/login', { username: 'ravi_1', password: 'newpassword1' })).status, 200);

    const again = await api.post('/api/recover', { username: 'ravi_1', recoveryCode, newPassword: 'another12345' });
    assert.equal(again.status, 401, 'the used code no longer works');
  });
});

test('logout clears the cookie', async () => {
  await withServer(async ({ api }) => {
    const res = await api.post('/api/logout', {});
    assert.equal(res.status, 200);
    assert.match(res.headers.get('set-cookie'), /Max-Age=0/);
  });
});

test('tampered or missing cookie is not signed in', async () => {
  await withServer(async ({ api }) => {
    assert.equal((await api.get('/api/me')).status, 401);
    assert.equal((await api.get('/api/me', { Cookie: 'si_session=abc.def' })).status, 401);
  });
});

test('requests from other websites and non-JSON posts are blocked', async () => {
  await withServer(async ({ api, base }) => {
    const cross = await api.post('/api/login', { username: 'a', password: 'b' }, { Origin: 'https://evil.example' });
    assert.equal(cross.status, 403);

    const form = await fetch(`${base}/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'username=a&password=b',
    });
    assert.equal(form.status, 415);

    const big = await fetch(`${base}/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'x'.repeat(20000) }),
    }).catch(() => ({ status: 413 }));
    assert.equal(big.status, 413);

    const broken = await fetch(`${base}/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{not json',
    });
    assert.equal(broken.status, 400);
  });
});

test('pages are served with security headers; folders outside public are not', async () => {
  await withServer(async ({ api }) => {
    for (const path of ['/', '/terms', '/privacy', '/guidelines', '/contact']) {
      const res = await api.get(path);
      assert.equal(res.status, 200, path);
      assert.match(res.headers.get('content-type'), /text\/html/);
      assert.match(res.headers.get('content-security-policy'), /default-src 'self'/);
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    }
    assert.equal((await api.get('/css/app.css')).status, 200);
    assert.equal((await api.get('/js/app.js')).status, 200);

    for (const bad of ['/../package.json', '/..%2fpackage.json', '/%2e%2e/server/config.js', '/server/config.js', '/js/', '/.env', '/nothing.js']) {
      const res = await api.get(bad);
      assert.ok([400, 404].includes(res.status), `${bad} -> ${res.status}`);
    }
  });
});

test('admin page is hidden without a password and locked with one', async () => {
  await withServer(
    async ({ api }) => {
      assert.equal((await api.get('/admin')).status, 404);
      assert.equal((await api.get('/admin/api/stats')).status, 404);
    },
    { adminPassword: '' }
  );

  await withServer(async ({ api }) => {
    assert.equal((await api.get('/admin')).status, 401);
    const wrong = 'Basic ' + Buffer.from('admin:wrong').toString('base64');
    assert.equal((await api.get('/admin', { Authorization: wrong })).status, 401);
    const right = 'Basic ' + Buffer.from('admin:admin-pass').toString('base64');
    const page = await api.get('/admin', { Authorization: right });
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Social Island admin/);
  });
});

test('admin can review a report, ban the user, and lift the ban', async () => {
  await withServer(async ({ api, env }) => {
    const auth = { Authorization: 'Basic ' + Buffer.from('admin:admin-pass').toString('base64') };
    await api.post('/api/signup', signupBody({ username: 'reporter1' }));
    await api.post('/api/signup', signupBody({ username: 'target1' }));
    const reporter = env.db.getUserByUsername('reporter1');
    const target = env.db.getUserByUsername('target1');
    env.db.addReport({ reporterId: reporter.id, reportedId: target.id, reason: 'abuse', details: 'rude' }, env.clock.t);

    const list = await (await api.get('/admin/api/reports?status=open', auth)).json();
    assert.equal(list.reports.length, 1);
    assert.equal(list.reports[0].reported.name, 'target1');
    assert.equal(list.reports[0].reporter.name, 'reporter1');

    const stats = await (await api.get('/admin/api/stats', auth)).json();
    assert.equal(stats.openReports, 1);

    const noAuth = await api.post(`/admin/api/reports/${list.reports[0].id}`, { action: 'permaban' });
    assert.equal(noAuth.status, 401);

    const ban = await api.post(`/admin/api/reports/${list.reports[0].id}`, { action: 'ban', hours: 48 }, auth);
    assert.equal(ban.status, 200);
    const banned = env.db.getUserById(target.id);
    assert.equal(banned.banned_until, env.clock.t + 48 * 3600 * 1000);
    assert.equal(env.db.listReports('open').length, 0);

    const found = await (await api.get('/admin/api/users?q=targ', auth)).json();
    assert.equal(found.users[0].banned, true);

    const lift = await api.post(`/admin/api/users/${target.id}`, { action: 'unban' }, auth);
    assert.equal(lift.status, 200);
    assert.equal(env.db.isBanned(env.db.getUserById(target.id), env.clock.t), false);

    const bogus = await api.post(`/admin/api/users/${target.id}`, { action: 'explode' }, auth);
    assert.equal(bogus.status, 400);
    const missing = await api.post('/admin/api/users/9999', { action: 'ban' }, auth);
    assert.equal(missing.status, 404);
  });
});

test('visitor IP is read from the right proxy hop', async () => {
  const env = makeEnv({ trustProxy: 2 });
  const req = (xff) => ({ socket: { remoteAddress: '10.0.0.1' }, headers: { 'x-forwarded-for': xff } });
  assert.equal(env.app.clientIp(req('6.6.6.6, 1.1.1.1, 172.16.0.1')), '1.1.1.1', 'a spoofed first entry is ignored');
  const direct = makeEnv({ trustProxy: 0 });
  assert.equal(direct.app.clientIp(req('6.6.6.6')), '10.0.0.1');
});
