'use strict';

require('dotenv').config();

const { loadConfig } = require('./config');
const { createLogger } = require('./logger');
const { createDatabase } = require('./db');
const { createCwmpApp, createSessionStore } = require('./cwmpServer');
const { createApiApp } = require('./api');

function start() {
  const config = loadConfig();
  const logger = createLogger(config.logLevel);
  const db = createDatabase(config.dbPath);
  const sessionStore = createSessionStore(config.sessionTtlMs);

  const cwmpApp = createCwmpApp({ db, config, logger, sessionStore });
  const apiApp = createApiApp({ db, config, logger });

  const cwmpServer = cwmpApp.listen(config.cwmpPort, () => {
    logger.info(`CWMP server listening on port ${config.cwmpPort}`);
  });
  const apiServer = apiApp.listen(config.apiPort, () => {
    logger.info(`REST API listening on port ${config.apiPort}`);
  });

  function shutdown(signal) {
    logger.info(`Received ${signal}, shutting down`);
    sessionStore.stop();
    cwmpServer.close();
    apiServer.close(() => {
      db.close();
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 5000).unref();
  }

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  return { cwmpServer, apiServer, db, sessionStore, config, logger };
}

if (require.main === module) {
  start();
}

module.exports = { start };
