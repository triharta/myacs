'use strict';

const LEVELS = { silent: -1, error: 0, warn: 1, info: 2, debug: 3 };

function createLogger(level = 'info') {
  const threshold = LEVELS[level] === undefined ? LEVELS.info : LEVELS[level];

  function write(method, levelName, message, meta) {
    if (threshold < LEVELS[levelName]) return;
    const line = `[${new Date().toISOString()}] ${levelName.toUpperCase()} ${message}`;
    if (meta === undefined) console[method](line);
    else console[method](line, meta);
  }

  return {
    error: (message, meta) => write('error', 'error', message, meta),
    warn: (message, meta) => write('warn', 'warn', message, meta),
    info: (message, meta) => write('log', 'info', message, meta),
    debug: (message, meta) => write('log', 'debug', message, meta),
  };
}

module.exports = { createLogger };
