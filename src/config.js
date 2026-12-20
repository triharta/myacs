'use strict';

const path = require('path');

function loadConfig(env = process.env) {
  return {
    cwmpPort: parseInt(env.CWMP_PORT || '7547', 10),
    apiPort: parseInt(env.API_PORT || '3000', 10),
    dbPath: env.DB_PATH || path.join(__dirname, '..', 'data', 'acs.sqlite'),
    connectionRequestTimeoutMs: parseInt(env.CONNECTION_REQUEST_TIMEOUT_MS || '4000', 10),
    defaultCrUsername: env.CONNECTION_REQUEST_USERNAME || '',
    defaultCrPassword: env.CONNECTION_REQUEST_PASSWORD || '',
    sessionTtlMs: parseInt(env.SESSION_TTL_MS || String(10 * 60 * 1000), 10),
    autoReadParameters: String(env.AUTO_READ_PARAMETERS || 'true').toLowerCase() !== 'false',
    parameterBatchSize: Math.max(1, parseInt(env.PARAMETER_BATCH_SIZE || '64', 10) || 64),
    traceCwmp: String(env.CWMP_TRACE || 'false').toLowerCase() === 'true',
    logLevel: env.LOG_LEVEL || 'info',
  };
}

module.exports = { loadConfig };
