'use strict';

const express = require('express');
const vendor = require('./vendor');
const { sendConnectionRequestWithFallback } = require('./connectionRequest');

function createApiApp({ db, config, logger }) {
  const app = express();
  app.use(express.json({ limit: '1mb' }));

  function deviceNotFound(res, sn) {
    return res.status(404).json({ error: `Device ${sn} not found` });
  }

  function buildCrCandidates(device) {
    const candidates = [];
    const seen = new Set();
    const add = (username, password, source) => {
      const user = username === null || username === undefined ? '' : String(username);
      const pass = password === null || password === undefined ? '' : String(password);
      const key = `${user}\u0000${pass}`;
      if (seen.has(key)) return;
      seen.add(key);
      candidates.push({ username: user, password: pass, source });
    };

    if (device.connection_request_username || device.connection_request_password) {
      add(device.connection_request_username, device.connection_request_password, 'device');
    }
    const discoveredUser = db.getParameter(device.serial_number, 'InternetGatewayDevice.ManagementServer.ConnectionRequestUsername');
    const discoveredPass = db.getParameter(device.serial_number, 'InternetGatewayDevice.ManagementServer.ConnectionRequestPassword');
    if (discoveredUser || discoveredPass) {
      add(discoveredUser && discoveredUser.value, discoveredPass && discoveredPass.value, 'discovered');
    }
    if (config.defaultCrUsername || config.defaultCrPassword) {
      add(config.defaultCrUsername, config.defaultCrPassword, 'config');
    }
    const username = (discoveredUser && discoveredUser.value)
      || device.connection_request_username
      || config.defaultCrUsername
      || '';
    if (username) add(username, '', 'empty-password');
    add('', '', 'no-auth');
    return candidates;
  }

  async function enqueueAndTrigger(sn, action, payload) {
    const device = db.getDeviceBySerial(sn);
    if (!device) return { error: 'not_found' };

    const task = db.createTask(sn, action, payload);
    let connectionRequest = { attempted: false, ok: false, error: null };

    if (device.connection_request_url) {
      const result = await sendConnectionRequestWithFallback({
        url: device.connection_request_url,
        candidates: buildCrCandidates(device),
        timeoutMs: config.connectionRequestTimeoutMs,
        logger,
      });
      connectionRequest = { attempted: true, ok: result.ok, status: result.status, error: result.error };
      if (result.ok && result.credential) {
        const { username, password, source } = result.credential;
        const changed = username !== (device.connection_request_username || '')
          || password !== (device.connection_request_password || '');
        if (changed) {
          db.updateDeviceFields(sn, {
            connection_request_username: username,
            connection_request_password: password,
          });
          logger.info(`Stored working Connection Request credentials for ${sn} (source: ${source})`);
        }
      }
      if (!result.ok) {
        logger.warn(`Connection Request to ${sn} failed (${result.error}); task #${task.id} stays PENDING until next Inform`);
      }
    } else {
      connectionRequest.error = 'Device has no ConnectionRequestURL; task stays PENDING until next Inform';
    }

    return { task, connectionRequest };
  }

  function respondTask(res, outcome) {
    if (outcome.error === 'not_found') return res.status(404).json({ error: 'Device not found' });
    return res.status(202).json({
      task: outcome.task,
      connection_request: outcome.connectionRequest,
    });
  }

  app.get('/api/devices', (req, res) => {
    res.json({ devices: db.listDevices() });
  });

  app.get('/api/devices/:sn', (req, res) => {
    const device = db.getDeviceBySerial(req.params.sn);
    if (!device) return deviceNotFound(res, req.params.sn);
    const paths = vendor.resolveDevicePaths(device, []);
    const parameters = db.listParameters(req.params.sn);
    res.json({
      device,
      vendor: vendor.detectVendor(device.manufacturer, device.product_class),
      optical_paths: paths.optical,
      wlan_paths: paths.wlan,
      wlan_instances: vendor.resolveWlanInstances(device, parameters),
      parameter_count: db.countParameters(req.params.sn),
      parameters,
      tasks: db.listTasksBySerial(req.params.sn, 50),
    });
  });

  app.delete('/api/devices/:sn', (req, res) => {
    const device = db.getDeviceBySerial(req.params.sn);
    if (!device) return deviceNotFound(res, req.params.sn);
    db.deleteDevice(req.params.sn);
    logger.info(`Deleted device ${req.params.sn} from ACS database`);
    res.json({ deleted: true, serial_number: req.params.sn });
  });

  app.get('/api/devices/:sn/parameters', (req, res) => {
    const device = db.getDeviceBySerial(req.params.sn);
    if (!device) return deviceNotFound(res, req.params.sn);
    const query = String(req.query.q || '').toLowerCase();
    let parameters = db.listParameters(req.params.sn);
    if (query) {
      parameters = parameters.filter((param) => param.name.toLowerCase().includes(query));
    }
    res.json({ serial_number: req.params.sn, count: parameters.length, parameters });
  });

  app.post('/api/devices/:sn/parameters/read-all', async (req, res, next) => {
    try {
      const body = req.body || {};
      const payload = {};
      if (body.path) payload.path = String(body.path);
      respondTask(res, await enqueueAndTrigger(req.params.sn, 'GET_ALL_PARAMETERS', payload));
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/devices/read-all-parameters', async (req, res, next) => {
    try {
      const devices = db.listDevices();
      const results = [];
      for (const device of devices) {
        const outcome = await enqueueAndTrigger(device.serial_number, 'GET_ALL_PARAMETERS', {});
        results.push({
          serial_number: device.serial_number,
          task: outcome.task || null,
          connection_request: outcome.connectionRequest || null,
          error: outcome.error || null,
        });
      }
      res.status(202).json({ count: results.length, results });
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/devices/:sn/optical', async (req, res, next) => {
    try {
      const body = req.body || {};
      const payload = {};
      if (body.rx_path) payload.rx_path = String(body.rx_path);
      if (body.tx_path) payload.tx_path = String(body.tx_path);
      if (Array.isArray(body.parameters) && body.parameters.length) {
        payload.parameters = body.parameters.map(String);
      }
      respondTask(res, await enqueueAndTrigger(req.params.sn, 'GET_OPTICAL', payload));
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/devices/:sn/wlan', async (req, res, next) => {
    try {
      const validationError = vendor.validateWlanPayload(req.body);
      if (validationError) return res.status(400).json({ error: validationError });
      const body = req.body;
      const payload = {};
      if (body.ssid !== undefined) payload.ssid = body.ssid;
      if (body.password !== undefined) payload.password = body.password;
      if (body.enable !== undefined) payload.enable = vendor.parseBoolean(body.enable);
      if (body.channel !== undefined) payload.channel = body.channel;
      if (body.password_path) payload.password_path = String(body.password_path);
      if (body.wlan_index !== undefined && body.wlan_index !== null && body.wlan_index !== '') {
        payload.wlan_index = String(body.wlan_index);
      }
      respondTask(res, await enqueueAndTrigger(req.params.sn, 'SET_WLAN', payload));
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/devices/:sn/wlan/read', async (req, res, next) => {
    try {
      const body = req.body || {};
      const payload = {};
      if (body.wlan_index !== undefined && body.wlan_index !== null && body.wlan_index !== '') {
        payload.wlan_index = String(body.wlan_index);
      }
      respondTask(res, await enqueueAndTrigger(req.params.sn, 'GET_WLAN', payload));
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/devices/:sn/reboot', async (req, res, next) => {
    try {
      const body = req.body || {};
      const payload = body.command_key ? { command_key: String(body.command_key) } : {};
      respondTask(res, await enqueueAndTrigger(req.params.sn, 'REBOOT', payload));
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/devices/:sn/parameters/get', async (req, res, next) => {
    try {
      const parameters = req.body && req.body.parameters;
      if (!Array.isArray(parameters) || !parameters.length) {
        return res.status(400).json({ error: 'parameters must be a non-empty array of parameter paths' });
      }
      respondTask(res, await enqueueAndTrigger(req.params.sn, 'CUSTOM_GET', { parameters: parameters.map(String) }));
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/devices/:sn/parameters/set', async (req, res, next) => {
    try {
      const parameters = req.body && req.body.parameters;
      if (!Array.isArray(parameters) || !parameters.length) {
        return res.status(400).json({ error: 'parameters must be a non-empty array of { name, value, type? }' });
      }
      const normalized = parameters.map((param) => {
        if (!param || typeof param.name !== 'string' || !param.name) return null;
        return {
          name: param.name,
          value: param.value === undefined || param.value === null ? '' : String(param.value),
          type: param.type || 'xsd:string',
        };
      });
      if (normalized.some((param) => param === null)) {
        return res.status(400).json({ error: 'Each parameter requires a non-empty name' });
      }
      const payload = { parameters: normalized };
      if (req.body.parameter_key) payload.parameter_key = String(req.body.parameter_key);
      respondTask(res, await enqueueAndTrigger(req.params.sn, 'CUSTOM_SET', payload));
    } catch (error) {
      next(error);
    }
  });

  app.get('/api/tasks', (req, res) => {
    const limit = Math.min(parseInt(req.query.limit || '100', 10) || 100, 500);
    res.json({
      tasks: db.listTasks({
        serialNumber: req.query.sn ? String(req.query.sn) : undefined,
        status: req.query.status ? String(req.query.status).toUpperCase() : undefined,
        limit,
      }),
    });
  });

  app.get('/api/tasks/:taskId', (req, res) => {
    const taskId = parseInt(req.params.taskId, 10);
    if (!Number.isInteger(taskId)) return res.status(400).json({ error: 'Invalid task id' });
    const task = db.getTaskById(taskId);
    if (!task) return res.status(404).json({ error: `Task ${taskId} not found` });
    res.json({ task });
  });

  app.use((error, req, res, next) => {
    logger.error('REST API error', error);
    if (res.headersSent) return next(error);
    res.status(500).json({ error: 'Internal server error' });
  });

  return app;
}

module.exports = { createApiApp };
