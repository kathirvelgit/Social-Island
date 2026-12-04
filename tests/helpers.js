'use strict';

const { loadConfig } = require('../server/config');
const { openDatabase } = require('../server/db');
const { createAuth } = require('../server/auth');
const { createApp } = require('../server/app');
const { createChat } = require('../server/chat');

let counter = 0;

function makeEnv(extra = {}) {
  const clock = { t: Date.UTC(2026, 11, 3, 10, 0, 0) };
  const now = () => clock.t;
  const config = loadConfig({
    dbPath: ':memory:',
    secret: 'test-secret-'.repeat(4),
    adminPassword: 'admin-pass',
    cookieSecure: false,
    ...extra,
  });
  const db = openDatabase(':memory:');
  const auth = createAuth({ db, config, now });
  const app = createApp({ db, auth, config, now });
  const io = { use() {}, on() {}, emit() {} };
  const chat = createChat({ io, db, auth, config, now });
  app.setChat(chat);
  return { clock, now, config, db, auth, app, chat, io };
}

function addUser(db, { username, gender = 'male', language = 'english' } = {}) {
  counter += 1;
  const name = username || `user${counter}`;
  const id = db.createUser({ username: name, passwordHash: 'x', recoveryHash: 'y', gender, language });
  return db.getUserById(id);
}

class FakeSocket {
  constructor(user) {
    counter += 1;
    this.id = `sock${counter}`;
    this.data = { user };
    this.handlers = {};
    this.sent = [];
    this.disconnected = false;
  }
  on(event, fn) {
    this.handlers[event] = fn;
  }
  emit(event, payload) {
    this.sent.push({ event, payload });
  }
  disconnect() {
    if (this.disconnected) return;
    this.disconnected = true;
    if (this.handlers.disconnect) this.handlers.disconnect('server namespace disconnect');
  }
  /** Simulates the browser sending an event and returns the ack answer. */
  call(event, payload) {
    let answer;
    this.handlers[event](payload, (a) => {
      answer = a;
    });
    return answer;
  }
  events(name) {
    return this.sent.filter((s) => s.event === name).map((s) => s.payload);
  }
  last(name) {
    const list = this.events(name);
    return list[list.length - 1];
  }
}

function connect(chat, user) {
  const socket = new FakeSocket(user);
  chat.connect(socket);
  return socket;
}

module.exports = { makeEnv, addUser, FakeSocket, connect };
