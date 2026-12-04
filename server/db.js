'use strict';

// Uses Node's built-in SQLite (Node 22.13+) when available, otherwise the
// better-sqlite3 package. Both have the same prepare/run/get/all API, and we only
// use positional "?" parameters so the code below works with either one.

function openRaw(file) {
  try {
    const { DatabaseSync } = require('node:sqlite');
    return { db: new DatabaseSync(file), driver: 'node:sqlite' };
  } catch {
    /* fall through */
  }
  try {
    const Database = require('better-sqlite3');
    return { db: new Database(file), driver: 'better-sqlite3' };
  } catch {
    throw new Error(
      'No SQLite driver found. Use Node.js 22.13 or newer, or run "npm install" so better-sqlite3 gets installed.'
    );
  }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  username        TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash   TEXT NOT NULL,
  recovery_hash   TEXT NOT NULL,
  gender          TEXT NOT NULL,
  language        TEXT NOT NULL,
  session_version INTEGER NOT NULL DEFAULT 1,
  created_at      INTEGER NOT NULL,
  last_seen       INTEGER NOT NULL,
  banned_until    INTEGER NOT NULL DEFAULT 0,
  perma_banned    INTEGER NOT NULL DEFAULT 0,
  ban_reason      TEXT
);

CREATE TABLE IF NOT EXISTS reports (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  reporter_id INTEGER NOT NULL,
  reported_id INTEGER NOT NULL,
  reason      TEXT NOT NULL,
  details     TEXT,
  status      TEXT NOT NULL DEFAULT 'open',
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_reports_reported ON reports (reported_id, created_at);
CREATE INDEX IF NOT EXISTS idx_reports_status ON reports (status, created_at);

CREATE TABLE IF NOT EXISTS blocks (
  blocker_id INTEGER NOT NULL,
  blocked_id INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (blocker_id, blocked_id)
);
CREATE INDEX IF NOT EXISTS idx_blocks_blocked ON blocks (blocked_id);
`;

const plain = (row) => (row ? { ...row } : null);

function openDatabase(file) {
  const { db, driver } = openRaw(file);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec(SCHEMA);

  const q = {
    insertUser: db.prepare(
      'INSERT INTO users (username, password_hash, recovery_hash, gender, language, created_at, last_seen) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ),
    userById: db.prepare('SELECT * FROM users WHERE id = ?'),
    userByName: db.prepare('SELECT * FROM users WHERE username = ?'),
    touch: db.prepare('UPDATE users SET last_seen = ? WHERE id = ?'),
    setCreds: db.prepare(
      'UPDATE users SET password_hash = ?, recovery_hash = ?, session_version = session_version + 1 WHERE id = ?'
    ),
    ban: db.prepare('UPDATE users SET banned_until = ?, perma_banned = ?, ban_reason = ? WHERE id = ?'),
    unban: db.prepare("UPDATE users SET banned_until = 0, perma_banned = 0, ban_reason = NULL WHERE id = ?"),
    insertReport: db.prepare(
      'INSERT INTO reports (reporter_id, reported_id, reason, details, created_at) VALUES (?, ?, ?, ?, ?)'
    ),
    distinctReporters: db.prepare(
      "SELECT COUNT(DISTINCT reporter_id) AS c FROM reports WHERE reported_id = ? AND created_at >= ? AND status != 'dismissed'"
    ),
    insertBlock: db.prepare('INSERT OR IGNORE INTO blocks (blocker_id, blocked_id, created_at) VALUES (?, ?, ?)'),
    isBlocked: db.prepare(
      'SELECT 1 AS x FROM blocks WHERE (blocker_id = ? AND blocked_id = ?) OR (blocker_id = ? AND blocked_id = ?) LIMIT 1'
    ),
    reportsByStatus: db.prepare(
      `SELECT r.id, r.reason, r.details, r.status, r.created_at,
              r.reporter_id, ru.username AS reporter_name,
              r.reported_id, tu.username AS reported_name,
              tu.banned_until, tu.perma_banned
         FROM reports r
         LEFT JOIN users ru ON ru.id = r.reporter_id
         LEFT JOIN users tu ON tu.id = r.reported_id
        WHERE r.status = ?
        ORDER BY r.created_at DESC LIMIT ?`
    ),
    reportsAll: db.prepare(
      `SELECT r.id, r.reason, r.details, r.status, r.created_at,
              r.reporter_id, ru.username AS reporter_name,
              r.reported_id, tu.username AS reported_name,
              tu.banned_until, tu.perma_banned
         FROM reports r
         LEFT JOIN users ru ON ru.id = r.reporter_id
         LEFT JOIN users tu ON tu.id = r.reported_id
        ORDER BY r.created_at DESC LIMIT ?`
    ),
    setReportStatus: db.prepare('UPDATE reports SET status = ? WHERE id = ?'),
    searchUsers: db.prepare(
      `SELECT id, username, gender, language, created_at, last_seen, banned_until, perma_banned, ban_reason
         FROM users WHERE username LIKE ? ORDER BY last_seen DESC LIMIT ?`
    ),
    countUsers: db.prepare('SELECT COUNT(*) AS c FROM users'),
    countOpenReports: db.prepare("SELECT COUNT(*) AS c FROM reports WHERE status = 'open'"),
    countBanned: db.prepare('SELECT COUNT(*) AS c FROM users WHERE perma_banned = 1 OR banned_until > ?'),
  };

  return {
    driver,
    raw: db,

    createUser({ username, passwordHash, recoveryHash, gender, language }, now = Date.now()) {
      const res = q.insertUser.run(username, passwordHash, recoveryHash, gender, language, now, now);
      return Number(res.lastInsertRowid);
    },
    getUserById: (id) => plain(q.userById.get(id)),
    getUserByUsername: (name) => plain(q.userByName.get(name)),
    touchUser: (id, now = Date.now()) => void q.touch.run(now, id),
    setCredentials: (id, passwordHash, recoveryHash) => void q.setCreds.run(passwordHash, recoveryHash, id),

    banUser(id, { until = 0, permanent = false, reason = null }) {
      q.ban.run(until, permanent ? 1 : 0, reason, id);
    },
    unbanUser: (id) => void q.unban.run(id),
    isBanned(user, now = Date.now()) {
      return Boolean(user && (user.perma_banned || user.banned_until > now));
    },

    addReport({ reporterId, reportedId, reason, details }, now = Date.now()) {
      const res = q.insertReport.run(reporterId, reportedId, reason, details || null, now);
      return Number(res.lastInsertRowid);
    },
    countDistinctReporters: (reportedId, sinceMs) => Number(q.distinctReporters.get(reportedId, sinceMs).c),
    setReportStatus: (id, status) => void q.setReportStatus.run(status, id),
    listReports(status = 'open', limit = 100) {
      const rows = status === 'all' ? q.reportsAll.all(limit) : q.reportsByStatus.all(status, limit);
      return rows.map(plain);
    },

    addBlock: (blockerId, blockedId, now = Date.now()) => void q.insertBlock.run(blockerId, blockedId, now),
    isBlocked: (a, b) => Boolean(q.isBlocked.get(a, b, b, a)),

    searchUsers: (text = '', limit = 50) =>
      q.searchUsers.all(`%${String(text).replace(/[%_]/g, '')}%`, limit).map(plain),
    stats(now = Date.now()) {
      return {
        users: Number(q.countUsers.get().c),
        openReports: Number(q.countOpenReports.get().c),
        banned: Number(q.countBanned.get(now).c),
      };
    },

    close: () => db.close(),
  };
}

module.exports = { openDatabase };
