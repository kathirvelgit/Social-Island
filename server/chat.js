'use strict';

const crypto = require('node:crypto');
const { Matcher } = require('./matcher');
const { cleanMessage, RateLimiter, RepeatGuard } = require('./moderation');
const { validateWantGender, validateWantLanguage, REASON_IDS } = require('./validators');

/**
 * All realtime chat behaviour. It only needs a Socket.IO-like `io` (use + on)
 * and sockets with id / emit / on / disconnect, so tests can drive it with fakes.
 *
 * Server -> client events:
 *   online {count}            queued {online}          idle
 *   matched {chatId, partner:{gender, language}}
 *   message {text, at}        typing {on}              partner_left {}
 *   banned {message, until}   replaced {}              notice {message}
 */
function createChat({ io, db, auth, config, now = Date.now }) {
  const sessions = new Map(); // userId -> session
  const rooms = new Map(); // chatId -> { id, members: [userId, userId] }
  const matcher = new Matcher({ isBlocked: (a, b) => db.isBlocked(a, b), now });

  const msgLimiter = new RateLimiter(8, 10 * 1000);
  const typingLimiter = new RateLimiter(30, 10 * 1000);
  const findLimiter = new RateLimiter(20, 60 * 1000);
  const reportLimiter = new RateLimiter(10, 60 * 60 * 1000);
  const repeatGuard = new RepeatGuard({ maxRepeats: 3, windowMs: 30 * 1000 });

  const online = () => sessions.size;
  const broadcastOnline = () => io.emit('online', { count: online() });

  function partnerSession(session) {
    const room = rooms.get(session.chatId);
    if (!room) return null;
    const otherId = room.members.find((id) => id !== session.user.id);
    return sessions.get(otherId) || null;
  }

  function remember(session, otherUserId) {
    session.lastPartner = { id: otherUserId, at: now() };
  }

  /** Ends the chat the session is in. The other person is told. */
  function endChat(session, { notify = true } = {}) {
    const room = rooms.get(session.chatId);
    if (!room) return;
    rooms.delete(room.id);
    for (const userId of room.members) {
      const s = sessions.get(userId);
      if (!s) continue;
      const otherId = room.members.find((id) => id !== userId);
      remember(s, otherId);
      s.chatId = null;
      repeatGuard.forget(userId);
      if (s !== session && notify) s.socket.emit('partner_left', {});
    }
    session.chatId = null;
  }

  function startChat(a, b) {
    const id = crypto.randomBytes(6).toString('hex');
    rooms.set(id, { id, members: [a.userId, b.userId] });
    for (const [mine, other] of [
      [a, b],
      [b, a],
    ]) {
      const s = sessions.get(mine.userId);
      s.chatId = id;
      s.searching = false;
      s.socket.emit('matched', { chatId: id, partner: { gender: other.gender, language: other.language } });
    }
  }

  /** Removes the person from queue and chat (used for ban / disconnect). */
  function dropSession(session) {
    matcher.remove(session.user.id);
    session.searching = false;
    endChat(session);
  }

  function kickUser(userId, info) {
    const session = sessions.get(userId);
    if (!session) return false;
    dropSession(session);
    session.socket.emit('banned', info);
    sessions.delete(userId);
    session.socket.disconnect(true);
    broadcastOnline();
    return true;
  }

  function banNotice(user) {
    const info = auth.banInfo(user);
    return { message: info.message, until: info.until };
  }

  function applyBan(userId, { hours, permanent, reason }) {
    const until = permanent ? 0 : now() + hours * 3600 * 1000;
    db.banUser(userId, { until, permanent, reason });
    kickUser(userId, banNotice(db.getUserById(userId)));
  }

  /** Checks if enough different people reported this user, then bans. */
  function maybeAutoBan(reportedId) {
    const since = now() - config.reportWindowMs;
    const count = db.countDistinctReporters(reportedId, since);
    if (count >= config.reportsToBan) {
      const user = db.getUserById(reportedId);
      if (user && !db.isBanned(user, now())) {
        applyBan(reportedId, { hours: config.autoBanHours, reason: 'auto: reports' });
        return true;
      }
    }
    return false;
  }

  function reportTarget(session) {
    const room = rooms.get(session.chatId);
    if (room) return room.members.find((id) => id !== session.user.id);
    const last = session.lastPartner;
    if (last && now() - last.at <= config.reportableWindowMs) return last.id;
    return null;
  }

  function handlersFor(session) {
    const { socket } = session;
    const reply = (ack, payload) => {
      if (typeof ack === 'function') ack(payload);
    };
    const me = () => session.user.id;

    // Re-checks the database so a fresh ban stops the user immediately.
    function stillAllowed() {
      const fresh = db.getUserById(me());
      if (!fresh || db.isBanned(fresh, now())) {
        if (fresh) kickUser(me(), banNotice(fresh));
        return false;
      }
      session.user = fresh;
      return true;
    }

    return {
      find(payload, ack) {
        if (!findLimiter.hit(me(), now())) return reply(ack, { ok: false, error: 'Slow down a little.' });
        if (!stillAllowed()) return;
        const p = payload || {};
        const wantGender = validateWantGender(p.wantGender || 'any');
        const wantLanguage = validateWantLanguage(p.wantLanguage || 'any');
        if (!wantGender.ok) return reply(ack, { ok: false, error: wantGender.error });
        if (!wantLanguage.ok) return reply(ack, { ok: false, error: wantLanguage.error });

        if (session.chatId) endChat(session);
        const result = matcher.enqueue({
          userId: me(),
          gender: session.user.gender,
          language: session.user.language,
          wantGender: wantGender.value,
          wantLanguage: wantLanguage.value,
        });
        if (result.matched) {
          startChat(result.a, result.b);
        } else {
          session.searching = true;
          socket.emit('queued', { online: online() });
        }
        reply(ack, { ok: true });
      },

      cancel(_payload, ack) {
        matcher.remove(me());
        session.searching = false;
        socket.emit('idle', {});
        reply(ack, { ok: true });
      },

      leave(_payload, ack) {
        matcher.remove(me());
        session.searching = false;
        endChat(session);
        socket.emit('idle', {});
        reply(ack, { ok: true });
      },

      message(payload, ack) {
        const partner = partnerSession(session);
        if (!session.chatId || !partner) return reply(ack, { ok: false, error: 'You are not in a chat.' });
        if (!msgLimiter.hit(me(), now())) return reply(ack, { ok: false, error: 'You are sending too fast.' });
        if (!stillAllowed()) return;

        const cleaned = cleanMessage(payload && payload.text);
        if (!cleaned.ok) return reply(ack, { ok: false, error: cleaned.error });
        if (!repeatGuard.check(me(), cleaned.text, now())) {
          return reply(ack, { ok: false, error: 'Please do not repeat the same message.' });
        }
        const at = now();
        partner.socket.emit('message', { text: cleaned.text, at });
        reply(ack, { ok: true, text: cleaned.text, at });
      },

      typing(payload) {
        const partner = partnerSession(session);
        if (!partner || !typingLimiter.hit(me(), now())) return;
        partner.socket.emit('typing', { on: Boolean(payload && payload.on) });
      },

      report(payload, ack) {
        if (!reportLimiter.hit(me(), now())) {
          return reply(ack, { ok: false, error: 'You have sent many reports. Try again later.' });
        }
        const p = payload || {};
        if (!REASON_IDS.includes(p.reason)) return reply(ack, { ok: false, error: 'Choose a reason for the report.' });
        const targetId = reportTarget(session);
        if (!targetId) {
          return reply(ack, { ok: false, error: 'There is nobody to report. You can report for 5 minutes after a chat.' });
        }
        const details = typeof p.details === 'string' ? p.details.trim().slice(0, 300) : '';
        db.addReport({ reporterId: me(), reportedId: targetId, reason: p.reason, details }, now());
        db.addBlock(me(), targetId, now());
        const banned = maybeAutoBan(targetId);
        if (session.chatId) endChat(session);
        session.lastPartner = null;
        socket.emit('idle', {});
        reply(ack, { ok: true, banned });
      },

      block(_payload, ack) {
        const targetId = reportTarget(session);
        if (!targetId) return reply(ack, { ok: false, error: 'There is nobody to block.' });
        db.addBlock(me(), targetId, now());
        if (session.chatId) endChat(session);
        session.lastPartner = null;
        socket.emit('idle', {});
        reply(ack, { ok: true });
      },
    };
  }

  function connect(socket) {
    const user = socket.data && socket.data.user;
    if (!user) return socket.disconnect(true);

    const old = sessions.get(user.id);
    if (old) {
      dropSession(old);
      old.socket.emit('replaced', {});
      sessions.delete(user.id);
      old.socket.disconnect(true);
    }

    const session = { user, socket, chatId: null, searching: false, lastPartner: null };
    sessions.set(user.id, session);
    db.touchUser(user.id, now());

    const handlers = handlersFor(session);
    for (const [event, fn] of Object.entries(handlers)) {
      socket.on(event, (payload, ack) => {
        try {
          fn(payload, ack);
        } catch (err) {
          console.error(`[chat] ${event} failed:`, err);
          if (typeof ack === 'function') ack({ ok: false, error: 'Something went wrong. Try again.' });
        }
      });
    }
    socket.on('disconnect', () => {
      if (sessions.get(user.id) !== session) return; // replaced by a newer tab
      dropSession(session);
      sessions.delete(user.id);
      broadcastOnline();
    });

    socket.emit('online', { count: online() });
    broadcastOnline();
  }

  function attach() {
    io.use((socket, next) => {
      const user = auth.userFromCookieHeader(socket.handshake.headers.cookie);
      if (!user) return next(new Error('unauthorized'));
      if (db.isBanned(user, now())) return next(new Error('banned'));
      socket.data.user = user;
      next();
    });
    io.on('connection', connect);
  }

  function housekeeping() {
    matcher.prune();
    for (const l of [msgLimiter, typingLimiter, findLimiter, reportLimiter]) l.prune(now());
  }

  return {
    attach,
    connect,
    kickUser,
    applyBan,
    housekeeping,
    onlineCount: online,
    _internals: { sessions, rooms, matcher },
  };
}

module.exports = { createChat };
