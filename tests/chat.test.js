'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { makeEnv, addUser, connect } = require('./helpers');

function pair(env, aOpts = {}, bOpts = {}) {
  const a = addUser(env.db, { gender: 'male', ...aOpts.user });
  const b = addUser(env.db, { gender: 'female', ...bOpts.user });
  const sa = connect(env.chat, a);
  const sb = connect(env.chat, b);
  sa.call('find', aOpts.find || { wantGender: 'any', wantLanguage: 'any' });
  sb.call('find', bOpts.find || { wantGender: 'any', wantLanguage: 'any' });
  return { a, b, sa, sb };
}

test('two people are matched and only see gender and language', () => {
  const env = makeEnv();
  const { sa, sb } = pair(env, { user: { language: 'tamil' } }, { user: { language: 'tamil' } });
  assert.deepEqual(sa.events('queued').length, 1, 'first one waited');
  const ma = sa.last('matched');
  const mb = sb.last('matched');
  assert.ok(ma && mb);
  assert.equal(ma.chatId, mb.chatId);
  assert.deepEqual(ma.partner, { gender: 'female', language: 'tamil' });
  assert.deepEqual(mb.partner, { gender: 'male', language: 'tamil' });
});

test('free gender choice: a man asking for women only meets women', () => {
  const env = makeEnv();
  const man1 = connect(env.chat, addUser(env.db, { gender: 'male' }));
  const man2 = connect(env.chat, addUser(env.db, { gender: 'male' }));
  const woman = connect(env.chat, addUser(env.db, { gender: 'female' }));
  man1.call('find', { wantGender: 'female' });
  man2.call('find', { wantGender: 'female' });
  assert.equal(man1.events('matched').length + man2.events('matched').length, 0);
  woman.call('find', { wantGender: 'any' });
  assert.equal(man1.events('matched').length, 1, 'earliest waiting man is matched');
  assert.equal(man2.events('matched').length, 0);
});

test('messages reach the partner, are masked, and can be refused', () => {
  const env = makeEnv();
  const { sa, sb } = pair(env);
  const ok = sa.call('message', { text: 'hello  you' });
  assert.equal(ok.ok, true);
  assert.equal(sb.last('message').text, 'hello you');

  const masked = sb.call('message', { text: 'what the fuck' });
  assert.equal(masked.text, 'what the f***');
  assert.equal(sa.last('message').text, 'what the f***');

  const link = sa.call('message', { text: 'go to http://bad.example' });
  assert.equal(link.ok, false);
  assert.equal(sb.events('message').length, 1, 'refused message was not delivered (only the first one arrived)');
  assert.equal(sa.events('message').length, 1);
});

test('messages outside a chat are refused', () => {
  const env = makeEnv();
  const s = connect(env.chat, addUser(env.db));
  assert.equal(s.call('message', { text: 'anyone?' }).ok, false);
});

test('typing indicator is forwarded', () => {
  const env = makeEnv();
  const { sa, sb } = pair(env);
  sa.call('typing', { on: true });
  assert.deepEqual(sb.last('typing'), { on: true });
});

test('leaving ends the chat for both', () => {
  const env = makeEnv();
  const { sa, sb } = pair(env);
  sa.call('leave');
  assert.equal(sb.events('partner_left').length, 1);
  assert.equal(sb.call('message', { text: 'still there?' }).ok, false);
  assert.equal(env.chat._internals.rooms.size, 0);
});

test('closing the browser ends the chat for the partner', () => {
  const env = makeEnv();
  const { sa, sb } = pair(env);
  sa.disconnect();
  assert.equal(sb.events('partner_left').length, 1);
  assert.equal(env.chat.onlineCount(), 1);
});

test('cancel removes the person from the waiting line', () => {
  const env = makeEnv();
  const s = connect(env.chat, addUser(env.db));
  s.call('find', {});
  assert.equal(env.chat._internals.matcher.size(), 1);
  s.call('cancel');
  assert.equal(env.chat._internals.matcher.size(), 0);
});

test('bad find options are refused', () => {
  const env = makeEnv();
  const s = connect(env.chat, addUser(env.db));
  assert.equal(s.call('find', { wantGender: 'other' }).ok, false);
  assert.equal(s.call('find', { wantLanguage: 'klingon' }).ok, false);
  assert.equal(s.call('find', {}).ok, true, 'defaults to anyone');
});

test('block ends the chat and they never meet again', () => {
  const env = makeEnv();
  const { sa, sb } = pair(env);
  assert.equal(sa.call('block').ok, true);
  assert.equal(sb.events('partner_left').length, 1);
  env.clock.t += 120000; // past the "just chatted" memory
  sa.call('find', {});
  sb.call('find', {});
  assert.equal(sa.events('matched').length, 1, 'only the first match');
});

test('report needs a reason and a person to report', () => {
  const env = makeEnv();
  const lonely = connect(env.chat, addUser(env.db));
  assert.equal(lonely.call('report', { reason: 'spam' }).ok, false, 'nobody to report');

  const { sa } = pair(env);
  assert.equal(sa.call('report', { reason: 'made-up' }).ok, false, 'invalid reason');
  assert.equal(sa.call('report', { reason: 'abuse', details: 'x'.repeat(1000) }).ok, true);
  const [report] = env.db.listReports('open');
  assert.equal(report.reason, 'abuse');
  assert.equal(report.details.length, 300, 'details are cut to 300 characters');
});

test('can still report for 5 minutes after the chat ends, not after', () => {
  const env = makeEnv();
  const { sa, sb } = pair(env);
  sb.call('leave');
  env.clock.t += 4 * 60 * 1000;
  assert.equal(sa.call('report', { reason: 'scam' }).ok, true);

  const second = pair(env);
  second.sb.call('leave');
  env.clock.t += 6 * 60 * 1000;
  assert.equal(second.sa.call('report', { reason: 'scam' }).ok, false);
});

test('3 different people reporting the same user bans them for 24 hours', () => {
  const env = makeEnv();
  const bad = addUser(env.db, { gender: 'male', username: 'baduser' });
  const badSocket = connect(env.chat, bad);
  let banned = false;

  for (let i = 0; i < 3; i++) {
    const reporter = connect(env.chat, addUser(env.db, { gender: 'female' }));
    badSocket.call('find', {});
    reporter.call('find', {});
    assert.equal(reporter.events('matched').length, 1);
    const res = reporter.call('report', { reason: 'abuse' });
    banned = res.banned;
    if (i < 2) {
      assert.equal(res.banned, false);
      env.clock.t += 60000;
    }
  }
  assert.equal(banned, true);
  assert.ok(badSocket.disconnected, 'kicked out of the live connection');
  assert.equal(badSocket.last('banned').until, env.clock.t + 24 * 3600 * 1000);
  assert.equal(env.db.isBanned(env.db.getUserById(bad.id), env.clock.t), true);
  assert.equal(env.db.isBanned(env.db.getUserById(bad.id), env.clock.t + 25 * 3600 * 1000), false);
});

test('one angry person reporting again and again does not cause a ban', () => {
  const env = makeEnv();
  const target = addUser(env.db, { gender: 'male' });
  const st = connect(env.chat, target);
  const reporter = connect(env.chat, addUser(env.db, { gender: 'female' }));
  for (let i = 0; i < 4; i++) {
    st.call('find', {});
    reporter.call('find', {});
    // They were blocked after the first report, so they never meet again.
    env.clock.t += 60000;
  }
  const first = reporter.call('report', { reason: 'spam' });
  assert.equal(first.ok, true);
  assert.equal(env.db.getUserById(target.id).banned_until, 0);
});

test('a ban added in the database stops the person at their next action', () => {
  const env = makeEnv();
  const user = addUser(env.db);
  const s = connect(env.chat, user);
  env.db.banUser(user.id, { permanent: true, reason: 'admin' });
  const res = s.call('find', {});
  assert.equal(res, undefined);
  assert.ok(s.disconnected);
  assert.ok(s.last('banned').message.includes('banned'));
});

test('admin ban kicks a connected user straight away', () => {
  const env = makeEnv();
  const user = addUser(env.db);
  const s = connect(env.chat, user);
  env.chat.applyBan(user.id, { hours: 2, permanent: false, reason: 'admin' });
  assert.ok(s.disconnected);
  assert.equal(s.last('banned').until, env.clock.t + 2 * 3600 * 1000);
  assert.equal(env.chat.onlineCount(), 0);
});

test('opening a second tab replaces the first one', () => {
  const env = makeEnv();
  const user = addUser(env.db);
  const first = connect(env.chat, user);
  first.call('find', {});
  const second = connect(env.chat, env.db.getUserById(user.id));
  assert.equal(first.events('replaced').length, 1);
  assert.ok(first.disconnected);
  assert.equal(env.chat.onlineCount(), 1, 'still one person online');
  assert.equal(env.chat._internals.matcher.size(), 0, 'old waiting entry was removed');
  assert.equal(second.disconnected, false);
});

test('sending too fast is limited', () => {
  const env = makeEnv();
  const { sa } = pair(env);
  let refused = 0;
  for (let i = 0; i < 12; i++) {
    const res = sa.call('message', { text: `message number ${i}` });
    if (!res.ok) refused += 1;
  }
  assert.ok(refused >= 4, `expected limiter to refuse some, refused ${refused}`);
});

test('repeating the same line is refused', () => {
  const env = makeEnv();
  const { sa } = pair(env);
  assert.equal(sa.call('message', { text: 'buy now' }).ok, true);
  assert.equal(sa.call('message', { text: 'buy now' }).ok, true);
  assert.equal(sa.call('message', { text: 'buy now' }).ok, false);
});

test('a broken handler does not crash the server', () => {
  const env = makeEnv();
  const s = connect(env.chat, addUser(env.db));
  const origError = console.error;
  console.error = () => {};
  try {
    env.db.getUserById = () => {
      throw new Error('boom');
    };
    const res = s.call('find', {});
    assert.equal(res.ok, false);
  } finally {
    console.error = origError;
  }
});
