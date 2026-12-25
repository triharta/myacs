'use strict';

const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

const DEVICE_UPDATE_FIELDS = new Set([
  'connection_request_url',
  'connection_request_username',
  'connection_request_password',
  'wan_ip',
  'rx_power',
  'tx_power',
  'ssid',
  'rx_power_path',
  'tx_power_path',
  'wan_ip_path',
  'wlan_enable_path',
  'wlan_ssid_path',
  'wlan_password_path',
  'wlan_channel_path',
  'parameters_updated_at',
]);

const TASK_ACTIONS = ['GET_OPTICAL', 'GET_WLAN', 'SET_WLAN', 'REBOOT', 'CUSTOM_GET', 'CUSTOM_SET', 'GET_ALL_PARAMETERS'];

const DEVICE_EXTRA_COLUMNS = [
  ['rx_power_path', 'TEXT'],
  ['tx_power_path', 'TEXT'],
  ['wan_ip_path', 'TEXT'],
  ['wlan_enable_path', 'TEXT'],
  ['wlan_ssid_path', 'TEXT'],
  ['wlan_password_path', 'TEXT'],
  ['wlan_channel_path', 'TEXT'],
  ['parameters_updated_at', 'TEXT'],
];

function nowIso() {
  return new Date().toISOString();
}

function parseJson(value) {
  if (value === null || value === undefined) return null;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function serializeTask(row) {
  if (!row) return null;
  return {
    ...row,
    payload: parseJson(row.payload) || {},
    result: parseJson(row.result),
  };
}

function createDatabase(dbPath) {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new Database(dbPath);
  db.pragma('foreign_keys = ON');
  if (dbPath !== ':memory:') {
    db.pragma('journal_mode = WAL');
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS devices (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      serial_number TEXT NOT NULL UNIQUE,
      oui TEXT,
      manufacturer TEXT,
      product_class TEXT,
      connection_request_url TEXT,
      connection_request_username TEXT,
      connection_request_password TEXT,
      wan_ip TEXT,
      rx_power REAL,
      tx_power REAL,
      ssid TEXT,
      last_inform TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_devices_serial_number ON devices (serial_number);

    CREATE TABLE IF NOT EXISTS tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      serial_number TEXT NOT NULL REFERENCES devices (serial_number) ON DELETE CASCADE,
      action TEXT NOT NULL CHECK (action IN ('GET_OPTICAL', 'GET_WLAN', 'SET_WLAN', 'REBOOT', 'CUSTOM_GET', 'CUSTOM_SET', 'GET_ALL_PARAMETERS')),
      payload TEXT NOT NULL DEFAULT '{}',
      status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'SENT', 'SUCCESS', 'FAILED')),
      result TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_tasks_serial_status ON tasks (serial_number, status);

    CREATE TABLE IF NOT EXISTS device_parameters (
      serial_number TEXT NOT NULL REFERENCES devices (serial_number) ON DELETE CASCADE,
      name TEXT NOT NULL,
      value TEXT,
      writable INTEGER,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (serial_number, name)
    );
  `);

  // Migrate databases created before parameter discovery existed.
  const deviceColumns = new Set(db.prepare('PRAGMA table_info(devices)').all().map((col) => col.name));
  for (const [column, type] of DEVICE_EXTRA_COLUMNS) {
    if (!deviceColumns.has(column)) {
      db.exec(`ALTER TABLE devices ADD COLUMN ${column} ${type}`);
    }
  }

  const tasksSql = (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'tasks'").get() || {}).sql || '';
  if (!tasksSql.includes('GET_ALL_PARAMETERS')) {
    const actionList = TASK_ACTIONS.map((action) => `'${action}'`).join(', ');
    db.exec('PRAGMA foreign_keys = OFF');
    db.transaction(() => {
      db.exec(`
        CREATE TABLE tasks_migrated (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          serial_number TEXT NOT NULL REFERENCES devices (serial_number) ON DELETE CASCADE,
          action TEXT NOT NULL CHECK (action IN (${actionList})),
          payload TEXT NOT NULL DEFAULT '{}',
          status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'SENT', 'SUCCESS', 'FAILED')),
          result TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        INSERT INTO tasks_migrated (id, serial_number, action, payload, status, result, created_at, updated_at)
          SELECT id, serial_number, action, payload, status, result, created_at, updated_at FROM tasks;
        DROP TABLE tasks;
        ALTER TABLE tasks_migrated RENAME TO tasks;
        CREATE INDEX IF NOT EXISTS idx_tasks_serial_status ON tasks (serial_number, status);
      `);
    })();
    db.exec('PRAGMA foreign_keys = ON');
  }

  // A SENT task from a previous process can never receive a response anymore.
  db.prepare("UPDATE tasks SET status = 'FAILED', result = ?, updated_at = ? WHERE status = 'SENT'").run(
    JSON.stringify({ error: 'Server restarted before the device responded' }),
    nowIso()
  );

  const stmt = {
    getDevice: db.prepare('SELECT * FROM devices WHERE serial_number = ?'),
    insertDevice: db.prepare(`
      INSERT INTO devices (
        serial_number, oui, manufacturer, product_class,
        connection_request_url, connection_request_username, connection_request_password,
        wan_ip, ssid, last_inform, created_at, updated_at
      ) VALUES (
        @serial_number, @oui, @manufacturer, @product_class,
        @connection_request_url, @connection_request_username, @connection_request_password,
        @wan_ip, @ssid, @last_inform, @created_at, @updated_at
      )
    `),
    listDevices: db.prepare(`
      SELECT d.*,
        (SELECT COUNT(*) FROM tasks t
          WHERE t.serial_number = d.serial_number AND t.status IN ('PENDING', 'SENT')) AS active_tasks,
        (SELECT t.status FROM tasks t
          WHERE t.serial_number = d.serial_number ORDER BY t.id DESC LIMIT 1) AS last_task_status,
        (SELECT CAST(dp.value AS INTEGER) FROM device_parameters dp
          WHERE dp.serial_number = d.serial_number
            AND dp.name = 'InternetGatewayDevice.DeviceInfo.UpTime') AS uptime_seconds
      FROM devices d
      ORDER BY d.last_inform DESC, d.id DESC
    `),
    insertTask: db.prepare(`
      INSERT INTO tasks (serial_number, action, payload, status, result, created_at, updated_at)
      VALUES (?, ?, ?, 'PENDING', NULL, ?, ?)
    `),
    getTask: db.prepare('SELECT * FROM tasks WHERE id = ?'),
    listTasks: db.prepare('SELECT * FROM tasks WHERE serial_number = ? ORDER BY id DESC LIMIT ?'),
    listAllTasks: db.prepare('SELECT * FROM tasks ORDER BY id DESC LIMIT ?'),
    listTasksByStatus: db.prepare('SELECT * FROM tasks WHERE status = ? ORDER BY id DESC LIMIT ?'),
    nextPendingTask: db.prepare(`
      SELECT * FROM tasks
      WHERE serial_number = ? AND status = 'PENDING'
      ORDER BY id ASC LIMIT 1
    `),
    markTaskSent: db.prepare("UPDATE tasks SET status = 'SENT', updated_at = ? WHERE id = ? AND status = 'PENDING'"),
    completeTask: db.prepare('UPDATE tasks SET status = ?, result = ?, updated_at = ? WHERE id = ?'),
    failSerialSent: db.prepare("UPDATE tasks SET status = 'FAILED', result = ?, updated_at = ? WHERE serial_number = ? AND status = 'SENT'"),
    upsertParameter: db.prepare(`
      INSERT INTO device_parameters (serial_number, name, value, writable, updated_at)
      VALUES (@serial_number, @name, @value, @writable, @updated_at)
      ON CONFLICT (serial_number, name) DO UPDATE SET
        value = COALESCE(excluded.value, device_parameters.value),
        writable = COALESCE(excluded.writable, device_parameters.writable),
        updated_at = excluded.updated_at
    `),
    listParameters: db.prepare('SELECT name, value, writable, updated_at FROM device_parameters WHERE serial_number = ? ORDER BY name'),
    countParameters: db.prepare('SELECT COUNT(*) AS count FROM device_parameters WHERE serial_number = ?'),
    getParameter: db.prepare('SELECT name, value, writable FROM device_parameters WHERE serial_number = ? AND name = ?'),
    hasTaskAction: db.prepare('SELECT 1 AS found FROM tasks WHERE serial_number = ? AND action = ? LIMIT 1'),
  };

  function getDeviceBySerial(serialNumber) {
    return stmt.getDevice.get(serialNumber) || null;
  }

  function updateDeviceFields(serialNumber, fields) {
    const keys = Object.keys(fields || {}).filter((key) => DEVICE_UPDATE_FIELDS.has(key) && fields[key] !== undefined);
    if (!keys.length) return getDeviceBySerial(serialNumber);
    const sets = keys.map((key) => `${key} = @${key}`).join(', ');
    const params = { serial_number: serialNumber, updated_at: nowIso() };
    for (const key of keys) params[key] = fields[key];
    db.prepare(`UPDATE devices SET ${sets}, updated_at = @updated_at WHERE serial_number = @serial_number`).run(params);
    return getDeviceBySerial(serialNumber);
  }

  function upsertDeviceFromInform(info) {
    const serialNumber = info.serialNumber;
    const now = nowIso();
    const existing = getDeviceBySerial(serialNumber);
    const values = {
      oui: info.oui ?? null,
      manufacturer: info.manufacturer ?? null,
      product_class: info.productClass ?? null,
      connection_request_url: info.connectionRequestUrl ?? null,
      connection_request_username: info.connectionRequestUsername ?? null,
      connection_request_password: info.connectionRequestPassword ?? null,
      wan_ip: info.wanIp ?? null,
      ssid: info.ssid ?? null,
    };

    if (!existing) {
      stmt.insertDevice.run({
        serial_number: serialNumber,
        ...values,
        last_inform: now,
        created_at: now,
        updated_at: now,
      });
      return getDeviceBySerial(serialNumber);
    }

    const updates = { last_inform: now, updated_at: now };
    for (const [key, value] of Object.entries(values)) {
      if (value !== null && value !== undefined && value !== '') updates[key] = value;
    }
    const keys = Object.keys(updates);
    const sets = keys.map((key) => `${key} = @${key}`).join(', ');
    db.prepare(`UPDATE devices SET ${sets} WHERE serial_number = @serial_number`).run({
      ...updates,
      serial_number: serialNumber,
    });
    return getDeviceBySerial(serialNumber);
  }

  function createTask(serialNumber, action, payload = {}) {
    const now = nowIso();
    const info = stmt.insertTask.run(serialNumber, action, JSON.stringify(payload || {}), now, now);
    return serializeTask(stmt.getTask.get(info.lastInsertRowid));
  }

  function getTaskById(taskId) {
    return serializeTask(stmt.getTask.get(taskId));
  }

  function listTasksBySerial(serialNumber, limit = 100) {
    return stmt.listTasks.all(serialNumber, limit).map(serializeTask);
  }

  function listTasks({ serialNumber, status, limit = 100 } = {}) {
    if (serialNumber) return listTasksBySerial(serialNumber, limit);
    if (status) return stmt.listTasksByStatus.all(status, limit).map(serializeTask);
    return stmt.listAllTasks.all(limit).map(serializeTask);
  }

  function getNextPendingTask(serialNumber) {
    return serializeTask(stmt.nextPendingTask.get(serialNumber));
  }

  function markTaskSent(taskId) {
    return stmt.markTaskSent.run(nowIso(), taskId).changes > 0;
  }

  function markTaskCompleted(taskId, status, result) {
    const serialized = result === undefined || result === null ? null : JSON.stringify(result);
    stmt.completeTask.run(status, serialized, nowIso(), taskId);
    return getTaskById(taskId);
  }

  function failSentTasksForSerial(serialNumber, reason) {
    stmt.failSerialSent.run(JSON.stringify({ error: reason }), nowIso(), serialNumber);
  }

  function upsertParameters(serialNumber, entries) {
    if (!entries || !entries.length) return 0;
    const now = nowIso();
    const run = db.transaction((rows) => {
      for (const row of rows) {
        stmt.upsertParameter.run({
          serial_number: serialNumber,
          name: row.name,
          value: row.value === undefined ? null : row.value,
          writable: row.writable === undefined || row.writable === null ? null : (row.writable ? 1 : 0),
          updated_at: now,
        });
      }
    });
    run(entries);
    return entries.length;
  }

  function listParameters(serialNumber) {
    return stmt.listParameters.all(serialNumber);
  }

  function countParameters(serialNumber) {
    return stmt.countParameters.get(serialNumber).count;
  }

  function getParameter(serialNumber, name) {
    return stmt.getParameter.get(serialNumber, name) || null;
  }

  function hasTaskAction(serialNumber, action) {
    return Boolean(stmt.hasTaskAction.get(serialNumber, action));
  }

  function deleteDevice(serialNumber) {
    const existing = getDeviceBySerial(serialNumber);
    if (!existing) return false;
    const run = db.transaction(() => {
      db.prepare('DELETE FROM tasks WHERE serial_number = ?').run(serialNumber);
      db.prepare('DELETE FROM device_parameters WHERE serial_number = ?').run(serialNumber);
      db.prepare('DELETE FROM devices WHERE serial_number = ?').run(serialNumber);
    });
    run();
    return true;
  }

  return {
    db,
    getDeviceBySerial,
    listDevices: () => stmt.listDevices.all(),
    upsertDeviceFromInform,
    updateDeviceFields,
    createTask,
    getTaskById,
    listTasksBySerial,
    listTasks,
    getNextPendingTask,
    markTaskSent,
    markTaskCompleted,
    failSentTasksForSerial,
    upsertParameters,
    listParameters,
    countParameters,
    getParameter,
    hasTaskAction,
    deleteDevice,
    close: () => db.close(),
  };
}

module.exports = { createDatabase, serializeTask, parseJson };
