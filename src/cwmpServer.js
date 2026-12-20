'use strict';

const crypto = require('crypto');
const express = require('express');
const soap = require('./soap');
const vendor = require('./vendor');

const SESSION_COOKIE = 'acs_session';

function parseCookies(header) {
  const cookies = {};
  if (!header) return cookies;
  for (const part of String(header).split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    const name = part.slice(0, index).trim();
    const rawValue = part.slice(index + 1).trim();
    if (!name) continue;
    try {
      cookies[name] = decodeURIComponent(rawValue);
    } catch {
      cookies[name] = rawValue;
    }
  }
  return cookies;
}

function createSessionStore(ttlMs) {
  const sessions = new Map();

  function create(serialNumber) {
    const id = crypto.randomUUID();
    const session = {
      id,
      serialNumber,
      currentTaskId: null,
      createdAt: Date.now(),
      lastActivity: Date.now(),
    };
    sessions.set(id, session);
    return session;
  }

  function get(id) {
    const session = sessions.get(id);
    if (!session) return null;
    if (Date.now() - session.lastActivity > ttlMs) {
      sessions.delete(id);
      return null;
    }
    session.lastActivity = Date.now();
    return session;
  }

  function remove(id) {
    sessions.delete(id);
  }

  function cleanup() {
    const now = Date.now();
    for (const [id, session] of sessions) {
      if (now - session.lastActivity > ttlMs) sessions.delete(id);
    }
  }

  const timer = setInterval(cleanup, Math.max(1000, Math.min(ttlMs, 60000)));
  timer.unref();

  return { create, get, remove, cleanup, stop: () => clearInterval(timer), sessions };
}

function createCwmpApp({ db, config, logger, sessionStore }) {
  const app = express();
  const store = sessionStore || createSessionStore(config.sessionTtlMs);

  app.use(express.text({ type: () => true, limit: '2mb' }));

  function trace(direction, body) {
    if (config.traceCwmp) {
      logger.info(`CWMP ${direction}\n${body}`);
    }
  }

  app.use((req, res, next) => {
    if (!config.traceCwmp) return next();
    const originalSend = res.send.bind(res);
    res.send = (payload) => {
      if (typeof payload === 'string' && payload.includes('<soap-env:Envelope')) {
        trace('>>', payload);
      }
      return originalSend(payload);
    };
    return next();
  });

  function devicePaths(device) {
    return vendor.resolveDevicePaths(device || {}, []);
  }

  function wlanPathsFor(device, wlanIndex) {
    const paths = devicePaths(device);
    if (wlanIndex === undefined || wlanIndex === null || wlanIndex === '') return paths.wlan;
    if (!device) return paths.wlan;
    const instances = vendor.resolveWlanInstances(device, db.listParameters(device.serial_number));
    const match = instances.find((instance) => String(instance.index) === String(wlanIndex));
    return match ? match.paths : paths.wlan;
  }

  function buildRpcForTask(task, id) {
    const payload = task.payload || {};
    const device = db.getDeviceBySerial(task.serial_number);
    const paths = devicePaths(device);
    switch (task.action) {
      case 'GET_OPTICAL': {
        const parameters = Array.isArray(payload.parameters) && payload.parameters.length
          ? payload.parameters
          : [payload.rx_path || paths.optical.rx, payload.tx_path || paths.optical.tx];
        return soap.buildGetParameterValues(id, parameters);
      }
      case 'GET_WLAN': {
        if (Array.isArray(payload.parameters) && payload.parameters.length) {
          return soap.buildGetParameterValues(id, payload.parameters);
        }
        if (payload.wlan_index !== undefined && payload.wlan_index !== null && payload.wlan_index !== '') {
          const wlanPaths = wlanPathsFor(device, payload.wlan_index);
          return soap.buildGetParameterValues(id, [wlanPaths.enable, wlanPaths.ssid, wlanPaths.password, wlanPaths.channel]);
        }
        const instances = device ? vendor.resolveWlanInstances(device, db.listParameters(device.serial_number)) : [];
        const parameters = [];
        const seen = new Set();
        for (const instance of instances) {
          for (const path of [instance.paths.enable, instance.paths.ssid, instance.paths.password, instance.paths.channel]) {
            if (path && !seen.has(path)) {
              seen.add(path);
              parameters.push(path);
            }
          }
        }
        if (!parameters.length) {
          parameters.push(paths.wlan.enable, paths.wlan.ssid, paths.wlan.password, paths.wlan.channel);
        }
        return soap.buildGetParameterValues(id, parameters);
      }
      case 'SET_WLAN': {
        const wlanPaths = wlanPathsFor(device, payload.wlan_index);
        const parameters = vendor.buildWlanParameters(payload, wlanPaths);
        if (!parameters.length) return null;
        return soap.buildSetParameterValues(id, parameters, payload.parameter_key || '');
      }
      case 'REBOOT':
        return soap.buildReboot(id, payload.command_key || '');
      case 'CUSTOM_GET': {
        const parameters = Array.isArray(payload.parameters) ? payload.parameters : [];
        if (!parameters.length) return null;
        return soap.buildGetParameterValues(id, parameters);
      }
      case 'CUSTOM_SET': {
        const parameters = Array.isArray(payload.parameters) ? payload.parameters : [];
        if (!parameters.length) return null;
        return soap.buildSetParameterValues(id, parameters, payload.parameter_key || '');
      }
      default:
        return null;
    }
  }

  function sendNextTaskOrEnd(res, session, id) {
    const task = db.getNextPendingTask(session.serialNumber);
    if (!task) {
      store.remove(session.id);
      return res.status(204).end();
    }
    if (!db.markTaskSent(task.id)) {
      return sendNextTaskOrEnd(res, session, id);
    }
    session.currentTaskId = task.id;

    if (task.action === 'GET_ALL_PARAMETERS') {
      const path = (task.payload && task.payload.path) || 'InternetGatewayDevice.';
      session.taskState = {
        taskId: task.id,
        phase: 'names',
        path,
        names: [],
        writable: {},
        values: {},
        failed: {},
        batchIndex: 0,
        currentBatch: [],
        singleMode: false,
        singleQueue: [],
      };
      logger.debug(`Sending GetParameterNames (task #${task.id}) to ${session.serialNumber}`);
      return res.status(200).type('text/xml').send(soap.buildGetParameterNames(id, path, false));
    }

    const xml = buildRpcForTask(task, id);
    if (!xml) {
      db.markTaskCompleted(task.id, 'FAILED', { error: `Unsupported or incomplete ${task.action} payload` });
      session.currentTaskId = null;
      return sendNextTaskOrEnd(res, session, id);
    }
    logger.debug(`Sending ${task.action} (task #${task.id}) to ${session.serialNumber}`);
    return res.status(200).type('text/xml').send(xml);
  }

  function sendNextParameterBatch(res, session, id) {
    const state = session.taskState;
    if (state.singleMode) {
      if (!state.singleQueue.length) {
        state.singleMode = false;
        state.batchIndex += 1;
      } else {
        const name = state.singleQueue.shift();
        state.currentBatch = [name];
        return res.status(200).type('text/xml').send(soap.buildGetParameterValues(id, [name]));
      }
    }
    const batchSize = config.parameterBatchSize || 64;
    const start = state.batchIndex * batchSize;
    const batch = state.names.slice(start, start + batchSize);
    if (!batch.length) return finalizeParameterDump(res, session, id);
    state.currentBatch = batch;
    return res.status(200).type('text/xml').send(soap.buildGetParameterValues(id, batch));
  }

  function finalizeParameterDump(res, session, id) {
    const state = session.taskState;
    const task = db.getTaskById(state.taskId);
    session.taskState = null;
    session.currentTaskId = null;

    const entries = state.names
      .filter((name) => state.failed[name] === undefined)
      .map((name) => ({
        name,
        value: state.values[name] === undefined ? null : state.values[name],
        writable: state.writable[name] === undefined ? null : state.writable[name],
      }));
    db.upsertParameters(task.serial_number, entries);

    const discovered = vendor.discoverDevicePaths(state.names);
    const optical = vendor.findOpticalValues(state.values);
    const rx = vendor.normalizeOpticalValue(optical.rxRaw, 'rx');
    const tx = vendor.normalizeOpticalValue(optical.txRaw, 'tx');

    const update = { parameters_updated_at: new Date().toISOString() };
    if (discovered.optical.rx) update.rx_power_path = discovered.optical.rx;
    if (discovered.optical.tx) update.tx_power_path = discovered.optical.tx;
    if (discovered.wanIp) update.wan_ip_path = discovered.wanIp;
    if (discovered.wlan.enable) update.wlan_enable_path = discovered.wlan.enable;
    if (discovered.wlan.ssid) update.wlan_ssid_path = discovered.wlan.ssid;
    if (discovered.wlan.password) update.wlan_password_path = discovered.wlan.password;
    if (discovered.wlan.channel) update.wlan_channel_path = discovered.wlan.channel;
    if (rx !== null) update.rx_power = rx;
    if (tx !== null) update.tx_power = tx;
    if (discovered.wlan.ssid && state.values[discovered.wlan.ssid] !== undefined) {
      update.ssid = state.values[discovered.wlan.ssid];
    }
    if (discovered.wanIp && state.values[discovered.wanIp]) update.wan_ip = state.values[discovered.wanIp];
    db.updateDeviceFields(task.serial_number, update);

    const failedNames = Object.keys(state.failed);
    const result = {
      rpc: 'GetParameterNamesResponse',
      total: state.names.length,
      failed_count: failedNames.length,
      failed_names: failedNames,
      rx_power: rx,
      tx_power: tx,
      rx_path: discovered.optical.rx,
      tx_path: discovered.optical.tx,
      wlan_paths: discovered.wlan,
      wlan_instances: vendor.discoverWlanInstancesFromNames(state.names, state.values).map((instance) => ({
        index: instance.index,
        band: instance.band,
        paths: instance.paths,
        current: instance.current,
        enabled: instance.enabled,
      })),
      wan_ip_path: discovered.wanIp,
    };
    db.markTaskCompleted(task.id, 'SUCCESS', result);
    logger.info(`Task #${task.id} GET_ALL_PARAMETERS for ${task.serial_number}: ${state.names.length} parameters (${result.failed_count} failed), rx=${discovered.optical.rx || '-'} tx=${discovered.optical.tx || '-'}`);
    return sendNextTaskOrEnd(res, session, id);
  }

  function handleParameterDumpResponse(res, session, message, task) {
    const state = session.taskState;
    if (message.rpc === 'GetParameterNamesResponse') {
      const infos = soap.extractGetParameterNamesResponse(message.payload);
      // Object nodes end with "." (e.g. "InternetGatewayDevice.DeviceInfo.") and are not valid
      // GetParameterValues targets; a single object name can make the device reject the whole batch.
      const leafInfos = infos.filter((info) => info.name && !info.name.endsWith('.'));
      if (!leafInfos.length) {
        session.taskState = null;
        session.currentTaskId = null;
        db.markTaskCompleted(task.id, 'FAILED', { error: 'Device returned no parameter names' });
        return sendNextTaskOrEnd(res, session, message.id || '1');
      }
      state.names = Array.from(new Set(leafInfos.map((info) => info.name)));
      state.writable = Object.fromEntries(leafInfos.map((info) => [info.name, info.writable]));
      state.phase = 'values';
      state.batchIndex = 0;
      state.singleMode = false;
      state.singleQueue = [];
      return sendNextParameterBatch(res, session, message.id || '1');
    }
    if (message.rpc === 'GetParameterValuesResponse') {
      const values = soap.extractGetParameterValuesResponse(message.payload);
      Object.assign(state.values, values);
      if (!state.singleMode) state.batchIndex += 1;
      state.currentBatch = [];
      return sendNextParameterBatch(res, session, message.id || '1');
    }
    session.taskState = null;
    session.currentTaskId = null;
    db.markTaskCompleted(task.id, 'FAILED', { error: `Unexpected RPC ${message.rpc} during parameter dump` });
    return sendNextTaskOrEnd(res, session, message.id || '1');
  }

  function handleParameterDumpFault(res, session, message, task, fault) {
    const state = session.taskState;
    const id = message.id || '1';
    const code = String(fault.detailCode || fault.code || '');
    const text = String(fault.detailString || fault.string || '');
    const isInvalidParam = code === '9005' || /invalid parameter/i.test(text);

    if (state.phase === 'names') {
      session.taskState = null;
      session.currentTaskId = null;
      db.markTaskCompleted(task.id, 'FAILED', { fault });
      logger.warn(`Task #${task.id} GET_ALL_PARAMETERS for ${task.serial_number} failed on GetParameterNames: ${code} ${text}`);
      return sendNextTaskOrEnd(res, session, id);
    }

    const batch = state.currentBatch || [];
    if (isInvalidParam && !state.singleMode && batch.length > 1) {
      // One bad name rejects the entire batch; retry the batch one parameter at a time.
      state.singleMode = true;
      state.singleQueue = batch.slice();
      state.currentBatch = [];
      logger.debug(`Batch of ${batch.length} rejected with ${code}; falling back to single-parameter reads`);
      return sendNextParameterBatch(res, session, id);
    }

    for (const name of batch) {
      state.failed[name] = text || code || 'Fault';
    }
    state.currentBatch = [];
    if (state.singleMode) {
      return sendNextParameterBatch(res, session, id);
    }
    state.batchIndex += 1;
    return sendNextParameterBatch(res, session, id);
  }

  function applyGetResult(task, values, result) {
    if (task.action === 'GET_OPTICAL') {
      const payload = task.payload || {};
      const found = vendor.findOpticalValues(values);
      const rxRaw = found.rxRaw !== undefined ? found.rxRaw : (payload.rx_path ? values[payload.rx_path] : undefined);
      const txRaw = found.txRaw !== undefined ? found.txRaw : (payload.tx_path ? values[payload.tx_path] : undefined);
      const rx = vendor.normalizeOpticalValue(rxRaw, 'rx');
      const tx = vendor.normalizeOpticalValue(txRaw, 'tx');
      result.rx_raw = rxRaw === undefined ? null : rxRaw;
      result.tx_raw = txRaw === undefined ? null : txRaw;
      result.rx_power = rx;
      result.tx_power = tx;
      result.rx_path = found.rxPath || payload.rx_path || null;
      result.tx_path = found.txPath || payload.tx_path || null;
      const update = {};
      if (rx !== null) update.rx_power = rx;
      if (tx !== null) update.tx_power = tx;
      if (found.rxPath) update.rx_power_path = found.rxPath;
      if (found.txPath) update.tx_power_path = found.txPath;
      if (Object.keys(update).length) db.updateDeviceFields(task.serial_number, update);
    } else if (task.action === 'GET_WLAN') {
      const device = db.getDeviceBySerial(task.serial_number);
      const payload = task.payload || {};
      const ssidPath = (device && device.wlan_ssid_path)
        || Object.keys(values).find((name) => /WLANConfiguration\.1\.SSID$/i.test(name))
        || Object.keys(values).find((name) => /WLANConfiguration\.\d+\.SSID$/i.test(name));
      const isPrimary = !payload.wlan_index || String(payload.wlan_index) === '1';
      if (isPrimary && ssidPath && values[ssidPath] !== undefined) {
        db.updateDeviceFields(task.serial_number, { ssid: values[ssidPath] });
      }
    }
  }

  function applySetResult(task) {
    if (task.action === 'SET_WLAN') {
      const payload = task.payload || {};
      const isPrimary = !payload.wlan_index || String(payload.wlan_index) === '1';
      if (isPrimary && payload.ssid !== undefined) db.updateDeviceFields(task.serial_number, { ssid: payload.ssid });
    }
  }

  function handleInform(req, res, message, existingSession) {
    const inform = soap.extractInform(message.payload);
    if (!inform || !inform.serialNumber) {
      logger.warn('Inform without SerialNumber');
      return res.status(400).type('text/xml').send(soap.buildFault(message.id, '9003', 'Invalid arguments'));
    }

    const params = inform.parameterValues;
    const existing = db.getDeviceBySerial(inform.serialNumber);
    const paths = vendor.resolveDevicePaths(existing || {}, Object.keys(params));
    const wanIp = (paths.wanIp && params[paths.wanIp])
      || params['InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANPPPConnection.1.ExternalIPAddress']
      || params['InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANIPConnection.1.ExternalIPAddress']
      || null;

    db.upsertDeviceFromInform({
      serialNumber: inform.serialNumber,
      oui: inform.oui,
      manufacturer: inform.manufacturer,
      productClass: inform.productClass,
      connectionRequestUrl: params['InternetGatewayDevice.ManagementServer.ConnectionRequestURL'] || null,
      connectionRequestUsername: params['InternetGatewayDevice.ManagementServer.ConnectionRequestUsername'] || null,
      connectionRequestPassword: params['InternetGatewayDevice.ManagementServer.ConnectionRequestPassword'] || null,
      wanIp,
      ssid: params[paths.wlan.ssid] || null,
    });

    const opticalUpdate = {};
    const rxRaw = params[paths.optical.rx];
    const txRaw = params[paths.optical.tx];
    if (rxRaw !== undefined) {
      const rx = vendor.normalizeOpticalValue(rxRaw, 'rx');
      if (rx !== null) opticalUpdate.rx_power = rx;
    }
    if (txRaw !== undefined) {
      const tx = vendor.normalizeOpticalValue(txRaw, 'tx');
      if (tx !== null) opticalUpdate.tx_power = tx;
    }
    if (Object.keys(opticalUpdate).length) db.updateDeviceFields(inform.serialNumber, opticalUpdate);

    // A new Inform means any task still marked SENT from an older session will never be answered.
    db.failSentTasksForSerial(inform.serialNumber, 'Device re-informed before responding');
    if (existingSession) store.remove(existingSession.id);

    const session = store.create(inform.serialNumber);
    res.setHeader('Set-Cookie', `${SESSION_COOKIE}=${session.id}; Path=/; HttpOnly`);
    res.status(200).type('text/xml').send(soap.buildInformResponse(message.id));
    logger.info(`Inform from ${inform.serialNumber} (${inform.manufacturer || '?'} ${inform.productClass || '?'}) events=[${inform.events.join(', ')}]`);

    // First contact: queue a full parameter dump so vendor-specific paths are discovered automatically.
    if (config.autoReadParameters !== false && !db.hasTaskAction(inform.serialNumber, 'GET_ALL_PARAMETERS')) {
      db.createTask(inform.serialNumber, 'GET_ALL_PARAMETERS', { path: 'InternetGatewayDevice.' });
      logger.info(`Queued initial GET_ALL_PARAMETERS for ${inform.serialNumber}`);
    }
  }

  function handleEmptyPost(req, res, session) {
    if (!session) return res.status(204).end();
    return sendNextTaskOrEnd(res, session, '1');
  }

  function handleRpcResponse(req, res, message, session) {
    if (!session) return res.status(204).end();

    const task = session.currentTaskId ? db.getTaskById(session.currentTaskId) : null;
    if (!task) {
      return sendNextTaskOrEnd(res, session, message.id || '1');
    }

    if (task.action === 'GET_ALL_PARAMETERS' && session.taskState) {
      return handleParameterDumpResponse(res, session, message, task);
    }

    session.currentTaskId = null;

    let status = 'SUCCESS';
    const result = { rpc: message.rpc };

    if (message.rpc === 'GetParameterValuesResponse') {
      const values = soap.extractGetParameterValuesResponse(message.payload);
      result.parameters = values;
      applyGetResult(task, values, result);
    } else if (message.rpc === 'SetParameterValuesResponse') {
      const { status: setStatus } = soap.extractSetParameterValuesResponse(message.payload);
      result.status = setStatus;
      if (setStatus === 0) {
        applySetResult(task);
      } else {
        status = 'FAILED';
        result.error = `SetParameterValues returned status ${setStatus}`;
      }
    } else if (message.rpc === 'RebootResponse') {
      result.reboot = true;
    } else {
      result.payload = message.payload;
    }

    db.markTaskCompleted(task.id, status, result);
    logger.info(`Task #${task.id} ${task.action} for ${task.serial_number}: ${status}`);

    if (task.action === 'REBOOT' && status === 'SUCCESS') {
      store.remove(session.id);
      return res.status(204).end();
    }
    return sendNextTaskOrEnd(res, session, message.id || '1');
  }

  function handleFault(req, res, message, session) {
    const fault = soap.extractFault(message.payload);
    if (session && session.currentTaskId) {
      const task = db.getTaskById(session.currentTaskId);
      if (task && task.action === 'GET_ALL_PARAMETERS' && session.taskState) {
        return handleParameterDumpFault(res, session, message, task, fault);
      }
      session.currentTaskId = null;
      session.taskState = null;
      if (task) {
        db.markTaskCompleted(task.id, 'FAILED', { fault });
        logger.warn(`Task #${task.id} ${task.action} for ${task.serial_number} failed: ${fault.detailCode || fault.code || '?'} ${fault.detailString || fault.string || ''}`);
      }
    }
    if (session) store.remove(session.id);
    return res.status(204).end();
  }

  app.get('/', (req, res) => res.status(200).type('text/plain').send('TR-069 ACS CWMP endpoint'));

  app.post(/.*/, (req, res) => {
    try {
      const body = typeof req.body === 'string' ? req.body : '';
      if (body.trim()) trace('<<', body);
      const cookies = parseCookies(req.headers.cookie);
      const sessionId = cookies[SESSION_COOKIE];
      const session = sessionId ? store.get(sessionId) : null;

      if (!body.trim()) {
        return handleEmptyPost(req, res, session);
      }

      const message = soap.parseCwmpXml(body);
      if (!message) {
        logger.warn('Unparseable CWMP request body');
        return res.status(400).type('text/xml').send('');
      }

      if (message.rpc === 'Inform') return handleInform(req, res, message, session);
      if (message.rpc === 'Fault') return handleFault(req, res, message, session);
      if (message.rpc && message.rpc.endsWith('Response')) return handleRpcResponse(req, res, message, session);
      return res.status(204).end();
    } catch (error) {
      logger.error('CWMP request failed', error);
      if (!res.headersSent) res.status(500).end();
    }
  });

  app.locals.sessionStore = store;
  return app;
}

module.exports = { createCwmpApp, createSessionStore, parseCookies, SESSION_COOKIE };
