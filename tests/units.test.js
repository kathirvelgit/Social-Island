'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const v = require('../server/validators');
const { cleanMessage, RateLimiter, RepeatGuard } = require('../server/moderation');
const { Matcher } = require('../server/matcher');
const auth = require('../server/auth');
const { openDatabase } = require('../server/db');

// ---------- validators ----------

test('username rules', () => {
  assert.equal(v.validateUsername('ravi_01').ok, true);
  assert.equal(v.validateUsername('ab').ok, false);
  assert.equal(v.validateUsername('a'.repeat(21)).ok, false);
  assert.equal(v.validateUsername('bad name').ok, false);
  assert.equal(v.validateUsername('Admin').ok, false, 'reserved names are blocked');
  assert.equal(v.validateUsername(null).ok, false);
});

test('password rules', () => {
  assert.equal(v.validatePassword('12345678').ok, true);
  assert.equal(v.validatePassword('short').ok, false);
  assert.equal(v.validatePassword('x'.repeat(129)).ok, false);
});

test('age is worked out from date of birth, birthday included', () => {
  const now = Date.UTC(2026, 11, 3); // 3 Dec 2026
  assert.equal(v.ageFromDob('2008-12-03', now), 18, 'turns 18 today');
  assert.equal(v.ageFromDob('2008-12-04', now), 17, 'turns 18 tomorrow');
  assert.equal(v.ageFromDob('2000-02-29', now), 26);
  assert.equal(v.ageFromDob('2001-02-29', now), null, 'impossible date');
  assert.equal(v.ageFromDob('not a date', now), null);
  assert.equal(v.ageFromDob('2027-01-01', now), null, 'future date');
});

test('18+ gate on date of birth', () => {
  const now = Date.UTC(2026, 11, 3);
  assert.equal(v.validateDob('2008-12-03', 18, now).ok, true);
  assert.equal(v.validateDob('2008-12-04', 18, now).ok, false);
  assert.equal(v.validateDob('1900-01-01', 18, now).ok, false);
});

test('gender and language choices', () => {
  assert.equal(v.validateGender('female').ok, true);
  assert.equal(v.validateGender('robot').ok, false);
  assert.equal(v.validateWantGender('any').ok, true);
  assert.equal(v.validateWantGender('other').ok, false, 'cannot filter for Other');
  assert.equal(v.validateWantLanguage('tamil').ok, true);
  assert.equal(v.validateWantLanguage('klingon').ok, false);
});

// ---------- moderation ----------

test('messages are cleaned and masked', () => {
  assert.deepEqual(cleanMessage('  hello    there  '), { ok: true, text: 'hello there' });
  assert.equal(cleanMessage('what the fuck').text, 'what the f***');
  assert.equal(cleanMessage('Sussex is nice').text, 'Sussex is nice', 'no masking inside other words');
  assert.equal(cleanMessage('hel​lo').text, 'hello', 'invisible characters are removed');
});

test('empty, long and link messages are refused', () => {
  assert.equal(cleanMessage('   ').ok, false);
  assert.equal(cleanMessage(42).ok, false);
  assert.equal(cleanMessage('a'.repeat(501)).ok, false);
  assert.equal(cleanMessage('a'.repeat(500)).ok, true);
  for (const bad of ['see https://evil.example', 'go to www.site.in', 'add me t.me/abc', 'mysite.com', 'visit shop dot com']) {
    assert.equal(cleanMessage(bad).ok, false, bad);
  }
  assert.equal(cleanMessage('I like version 2.5 of it').ok, true);
});

test('rate limiter allows N hits per window', () => {
  const rl = new RateLimiter(3, 1000);
  assert.equal(rl.hit('a', 0), true);
  assert.equal(rl.hit('a', 100), true);
  assert.equal(rl.hit('a', 200), true);
  assert.equal(rl.hit('a', 300), false);
  assert.equal(rl.hit('b', 300), true, 'other keys are separate');
  assert.equal(rl.hit('a', 1201), true, 'window moves on');
  rl.reset('a');
  assert.equal(rl.blocked('a', 1300), false);
});

test('repeat guard stops the same line 3 times', () => {
  const g = new RepeatGuard({ maxRepeats: 3, windowMs: 1000 });
  assert.equal(g.check('u', 'hi', 0), true);
  assert.equal(g.check('u', 'HI', 10), true);
  assert.equal(g.check('u', 'hi', 20), false);
  assert.equal(g.check('u', 'something else', 30), true);
  assert.equal(g.check('u', 'hi', 5000), true, 'old repeats expire');
});

// ---------- matcher ----------

const person = (userId, gender, wantGender = 'any', language = 'english', wantLanguage = 'any') => ({
  userId,
  gender,
  language,
  wantGender,
  wantLanguage,
});

test('two people who fit are paired, first one waits', () => {
  const m = new Matcher();
  assert.equal(m.enqueue(person(1, 'male', 'female')).matched, false);
  const r = m.enqueue(person(2, 'female', 'male'));
  assert.equal(r.matched, true);
  assert.deepEqual([r.a.userId, r.b.userId], [2, 1]);
  assert.equal(m.size(), 0);
});

test('gender choice goes both ways', () => {
  const m = new Matcher();
  m.enqueue(person(1, 'male', 'female'));
  assert.equal(m.enqueue(person(2, 'male', 'any')).matched, false, 'male does not fit a "female only" request');
  assert.equal(m.enqueue(person(3, 'female', 'female')).matched, false, 'she wants women, he is a man');
  const r = m.enqueue(person(4, 'female', 'male'));
  assert.equal(r.matched, true);
  assert.equal(r.b.userId, 1);
  assert.equal(m.size(), 2);
});

test('language choice goes both ways', () => {
  const m = new Matcher();
  m.enqueue(person(1, 'male', 'any', 'tamil', 'tamil'));
  assert.equal(m.enqueue(person(2, 'female', 'any', 'hindi', 'any')).matched, false);
  assert.equal(m.enqueue(person(3, 'female', 'any', 'tamil', 'any')).matched, true);
});

test('nobody is paired with themselves and re-queue replaces the old entry', () => {
  const m = new Matcher();
  m.enqueue(person(1, 'male'));
  assert.equal(m.enqueue(person(1, 'male')).matched, false);
  assert.equal(m.size(), 1);
});

test('blocked pairs and just-chatted pairs are skipped', () => {
  let t = 0;
  const blocked = new Set(['1:2']);
  const m = new Matcher({ now: () => t, isBlocked: (a, b) => blocked.has(Matcher.pairKey(a, b)) });
  m.enqueue(person(1, 'male'));
  assert.equal(m.enqueue(person(2, 'female')).matched, false, 'blocked');
  assert.equal(m.enqueue(person(3, 'female')).matched, true);

  m.remove(2);
  m.enqueue(person(4, 'male'));
  m.enqueue(person(5, 'female')); // pairs 4 and 5
  t = 1000;
  m.enqueue(person(4, 'male'));
  assert.equal(m.enqueue(person(5, 'female')).matched, false, 'same pair within 30s');
  t = 40000;
  m.remove(5);
  assert.equal(m.enqueue(person(5, 'female')).matched, true, 'after 30s they can meet again');
});

// ---------- auth helpers ----------

test('password hashes verify and are salted', async () => {
  const a = await auth.hashSecret('correct horse');
  const b = await auth.hashSecret('correct horse');
  assert.notEqual(a, b);
  assert.equal(await auth.verifySecret('correct horse', a), true);
  assert.equal(await auth.verifySecret('wrong', a), false);
  assert.equal(await auth.verifySecret('x', 'garbage'), false);
});

test('recovery codes look right and normalise', () => {
  const code = auth.generateRecoveryCode();
  assert.match(code, /^[A-Z2-9]{4}(-[A-Z2-9]{4}){3}$/);
  assert.equal(auth.normalizeRecoveryCode(code.toLowerCase()), code.replace(/-/g, ''));
  assert.equal(auth.normalizeRecoveryCode(' ab-cd 12 '), 'ABCD12');
});

test('session tokens are signed, expire and resist tampering', () => {
  const secret = 's'.repeat(40);
  const token = auth.signToken({ u: 7, v: 1, e: 5000 }, secret);
  assert.equal(auth.verifyToken(token, secret, 1000).u, 7);
  assert.equal(auth.verifyToken(token, secret, 6000), null, 'expired');
  assert.equal(auth.verifyToken(token, 'other'.repeat(10), 1000), null, 'wrong secret');
  const [body, sig] = token.split('.');
  const forged = Buffer.from(JSON.stringify({ u: 1, v: 1, e: 99999999 })).toString('base64url');
  assert.equal(auth.verifyToken(`${forged}.${sig}`, secret, 1000), null, 'forged body');
  assert.equal(auth.verifyToken(`${body}.`, secret, 1000), null);
  assert.equal(auth.verifyToken(undefined, secret, 1000), null);
});

test('cookie header parsing', () => {
  assert.deepEqual(auth.parseCookies('a=1; si_session=x%20y; b=2'), { a: '1', si_session: 'x y', b: '2' });
  assert.deepEqual(auth.parseCookies(undefined), {});
});

// ---------- database ----------

test('database stores users, blocks, reports and bans', () => {
  const db = openDatabase(':memory:');
  const a = db.createUser({ username: 'Asha', passwordHash: 'h', recoveryHash: 'r', gender: 'female', language: 'tamil' });
  const b = db.createUser({ username: 'Bala', passwordHash: 'h', recoveryHash: 'r', gender: 'male', language: 'tamil' });
  assert.equal(db.getUserByUsername('asha').id, a, 'usernames are case-insensitive');
  assert.throws(() => db.createUser({ username: 'ASHA', passwordHash: 'h', recoveryHash: 'r', gender: 'female', language: 'tamil' }));

  assert.equal(db.isBlocked(a, b), false);
  db.addBlock(a, b);
  assert.equal(db.isBlocked(b, a), true, 'a block works in both directions');

  db.addReport({ reporterId: a, reportedId: b, reason: 'spam' }, 1000);
  db.addReport({ reporterId: a, reportedId: b, reason: 'abuse' }, 2000);
  assert.equal(db.countDistinctReporters(b, 0), 1, 'same person reporting twice counts once');
  assert.equal(db.countDistinctReporters(b, 1500), 1);
  assert.equal(db.listReports('open').length, 2);

  db.banUser(b, { until: 5000, permanent: false, reason: 'test' });
  assert.equal(db.isBanned(db.getUserById(b), 4000), true);
  assert.equal(db.isBanned(db.getUserById(b), 6000), false);
  db.banUser(b, { permanent: true });
  assert.equal(db.isBanned(db.getUserById(b), 9e12), true);
  db.unbanUser(b);
  assert.equal(db.isBanned(db.getUserById(b), 0), false);
  assert.equal(db.stats().users, 2);
  db.close();
});
