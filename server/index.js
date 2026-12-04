'use strict';

const http = require('node:http');
const { loadConfig } = require('./config');
const { openDatabase } = require('./db');
const { createAuth } = require('./auth');
const { createApp } = require('./app');
const { createChat } = require('./chat');

function start(overrides = {}) {
  const config = loadConfig(overrides);
  const db = openDatabase(config.dbPath);
  const auth = createAuth({ db, config });
  const app = createApp({ db, auth, config });
  const server = http.createServer(app.handler);

  let Server;
  try {
    ({ Server } = require('socket.io'));
  } catch {
    console.error('\nsocket.io is not installed. Run "npm install" in this folder, then "npm start".\n');
    process.exit(1);
  }
  const io = new Server(server, { maxHttpBufferSize: 4 * 1024, pingInterval: 20000, pingTimeout: 20000 });
  const chat = createChat({ io, db, auth, config });
  chat.attach();
  app.setChat(chat);

  const timer = setInterval(() => chat.housekeeping(), 60 * 1000);
  timer.unref();

  server.listen(config.port, () => {
    console.log(`\n  ${config.siteName} is running`);
    console.log(`  Open:   http://localhost:${config.port}`);
    console.log(`  Admin:  ${config.adminPassword ? `http://localhost:${config.port}/admin` : 'off (set ADMIN_PASSWORD in .env)'}`);
    console.log(`  Data:   ${config.dbPath}  (sqlite: ${db.driver})\n`);
  });

  const shutdown = () => {
    clearInterval(timer);
    io.close();
    server.close(() => {
      db.close();
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  return { server, io, db, chat, config };
}

if (require.main === module) start();

module.exports = { start };
