'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createDatabase } = require('../src/db');
const { createLogger } = require('../src/logger');
const { createCwmpApp, createSessionStore } = require('../src/cwmpServer');
const { createApiApp } = require('../src/api');
const soap = require('../src/soap');
const { WLAN_PATHS } = require('../src/vendor');

const logger = createLogger('silent');

function listen(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function postXml(url, xml, cookie) {
  const headers = { 'Content-Type': 'text/xml' };
  if (cookie) headers.Cookie = cookie;
  return fetch(url, { method: 'POST', headers, body: xml || '' });
}

function buildInformXml({ serial, manufacturer = 'ZTE', productClass = 'F609', crUrl, id = '100', params = {} }) {
  const parameterItems = Object.entries({
    'InternetGatewayDevice.ManagementServer.ConnectionRequestURL': crUrl,
    'InternetGatewayDevice.ManagementServer.ConnectionRequestUsername': 'admin',
    'InternetGatewayDevice.ManagementServer.ConnectionRequestPassword': 'admin',
    ...params,
  })
    .map(
      ([name, value]) =>
        `<cwmp:ParameterValueStruct><cwmp:Name>${name}</cwmp:Name><cwmp:Value xsi:type="xsd:string">${value}</cwmp:Value></cwmp:ParameterValueStruct>`
    )
    .join('');

  return `<?xml version="1.0"?>
<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:cwmp="urn:dslforum-org:cwmp-1-0" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <soap:Header><cwmp:ID soap:mustUnderstand="1">${id}</cwmp:ID></soap:Header>
  <soap:Body>
    <cwmp:Inform>
      <cwmp:DeviceId>
        <cwmp:Manufacturer>${manufacturer}</cwmp:Manufacturer>
        <cwmp:OUI>001E10</cwmp:OUI>
        <cwmp:ProductClass>${productClass}</cwmp:ProductClass>
        <cwmp:SerialNumber>${serial}</cwmp:SerialNumber>
      </cwmp:DeviceId>
      <cwmp:Event><cwmp:EventStruct><cwmp:EventCode>2 PERIODIC</cwmp:EventCode></cwmp:EventStruct></cwmp:Event>
      <cwmp:MaxEnvelopes>1</cwmp:MaxEnvelopes>
      <cwmp:ParameterList>${parameterItems}</cwmp:ParameterList>
    </cwmp:Inform>
  </soap:Body>
</soap:Envelope>`;
}

function buildGetParameterValuesResponse(id, values) {
  const items = Object.entries(values)
    .map(
      ([name, value]) =>
        `<cwmp:ParameterValueStruct><cwmp:Name>${name}</cwmp:Name><cwmp:Value xsi:type="xsd:string">${value}</cwmp:Value></cwmp:ParameterValueStruct>`
    )
    .join('');
  return `<?xml version="1.0"?>
<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:cwmp="urn:dslforum-org:cwmp-1-0" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <soap:Header><cwmp:ID>${id}</cwmp:ID></soap:Header>
  <soap:Body><cwmp:GetParameterValuesResponse><cwmp:ParameterList>${items}</cwmp:ParameterList></cwmp:GetParameterValuesResponse></soap:Body>
</soap:Envelope>`;
}

function buildSetParameterValuesResponse(id, status = 0) {
  return `<?xml version="1.0"?>
<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:cwmp="urn:dslforum-org:cwmp-1-0">
  <soap:Header><cwmp:ID>${id}</cwmp:ID></soap:Header>
  <soap:Body><cwmp:SetParameterValuesResponse><cwmp:Status>${status}</cwmp:Status></cwmp:SetParameterValuesResponse></soap:Body>
</soap:Envelope>`;
}

function buildRebootResponse(id) {
  return `<?xml version="1.0"?>
<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:cwmp="urn:dslforum-org:cwmp-1-0">
  <soap:Header><cwmp:ID>${id}</cwmp:ID></soap:Header>
  <soap:Body><cwmp:RebootResponse/></soap:Body>
</soap:Envelope>`;
}

function buildGetParameterNamesResponse(id, infos) {
  const items = infos
    .map(
      ({ name, writable = false }) =>
        `<cwmp:ParameterInfoStruct><cwmp:Name>${name}</cwmp:Name><cwmp:Writable>${writable ? 1 : 0}</cwmp:Writable></cwmp:ParameterInfoStruct>`
    )
    .join('');
  return `<?xml version="1.0"?>
<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:cwmp="urn:dslforum-org:cwmp-1-0">
  <soap:Header><cwmp:ID>${id}</cwmp:ID></soap:Header>
  <soap:Body><cwmp:GetParameterNamesResponse><cwmp:ParameterList>${items}</cwmp:ParameterList></cwmp:GetParameterNamesResponse></soap:Body>
</soap:Envelope>`;
}

function buildFaultXml(id, code, message) {
  return `<?xml version="1.0"?>
<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:cwmp="urn:dslforum-org:cwmp-1-0">
  <soap:Header><cwmp:ID>${id}</cwmp:ID></soap:Header>
  <soap:Body>
    <soap:Fault>
      <faultcode>Client</faultcode>
      <faultstring>CWMP fault</faultstring>
      <detail><cwmp:Fault><cwmp:FaultCode>${code}</cwmp:FaultCode><cwmp:FaultString>${message}</cwmp:FaultString></cwmp:Fault></detail>
    </soap:Fault>
  </soap:Body>
</soap:Envelope>`;
}

/**
 * Simulates an ONU CWMP session: Inform -> empty POST -> handle RPCs until 204.
 * The handler receives { rpc, payload, xml } and returns response XML (or null to end).
 */
async function onuSession(baseUrl, inform, handler) {
  const fullInform = { id: '100', ...inform };
  const informRes = await postXml(baseUrl + '/', buildInformXml(fullInform));
  assert.equal(informRes.status, 200);
  const setCookie = informRes.headers.get('set-cookie');
  assert.ok(setCookie && setCookie.startsWith('acs_session='), 'ACS must issue a session cookie');
  const cookie = setCookie.split(';')[0];
  const informXml = await informRes.text();
  const parsedInform = soap.parseCwmpXml(informXml);
  assert.equal(parsedInform.rpc, 'InformResponse');
  assert.equal(parsedInform.id, fullInform.id, 'InformResponse must copy the cwmp:ID');

  const executed = [];
  let response = await postXml(baseUrl + '/', '', cookie);
  while (response.status === 200) {
    const xml = await response.text();
    const message = soap.parseCwmpXml(xml);
    assert.ok(message && message.rpc, 'Expected a CWMP RPC');
    const reply = await handler(message, executed);
    if (reply === null) break;
    executed.push(message);
    response = await postXml(baseUrl + '/', reply, cookie);
  }
  return { executed, lastStatus: response.status, cookie };
}

async function setup(overrides = {}) {
  const db = createDatabase(':memory:');
  const sessionStore = createSessionStore(60_000);
  const config = {
    connectionRequestTimeoutMs: 500,
    defaultCrUsername: '',
    defaultCrPassword: '',
    autoReadParameters: false,
    parameterBatchSize: 64,
    ...overrides,
  };
  const cwmpApp = createCwmpApp({ db, config, logger, sessionStore });
  const apiApp = createApiApp({ db, config, logger });
  const cwmpServer = await listen(cwmpApp);
  const apiServer = await listen(apiApp);
  const cwmpUrl = `http://127.0.0.1:${cwmpServer.address().port}`;
  const apiUrl = `http://127.0.0.1:${apiServer.address().port}`;
  return {
    db,
    sessionStore,
    cwmpUrl,
    apiUrl,
    async close() {
      sessionStore.stop();
      await new Promise((r) => cwmpServer.close(r));
      await new Promise((r) => apiServer.close(r));
      db.close();
    },
  };
}

function createFakeOnuCrServer() {
  let hits = 0;
  let lastAuth = null;
  const server = http.createServer((req, res) => {
    hits += 1;
    lastAuth = req.headers.authorization || null;
    if (!req.headers.authorization) {
      res.writeHead(401, {
        'WWW-Authenticate': 'Digest realm="ONU", qop="auth", nonce="nonce123", opaque="opaque1"',
      });
      res.end('Unauthorized');
      return;
    }
    res.writeHead(200);
    res.end('OK');
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        url: `http://127.0.0.1:${server.address().port}/cr`,
        get hits() { return hits; },
        get lastAuth() { return lastAuth; },
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

test('GET_OPTICAL: REST triggers connection request, session executes task and stores dBm values', async () => {
  const env = await setup();
  const cr = await createFakeOnuCrServer();
  try {
    const inform = { serial: 'ZTEG123456', manufacturer: 'ZTE', productClass: 'F609', crUrl: cr.url, id: '101' };
    await onuSession(env.cwmpUrl, inform, () => null);

    const restRes = await fetch(`${env.apiUrl}/api/devices/ZTEG123456/optical`, { method: 'POST' });
    assert.equal(restRes.status, 202);
    const { task, connection_request: connectionRequest } = await restRes.json();
    assert.equal(task.action, 'GET_OPTICAL');
    assert.equal(task.status, 'PENDING');
    assert.equal(connectionRequest.ok, true);
    assert.ok(cr.hits >= 2, 'Digest auth should challenge then retry');
    assert.match(cr.lastAuth, /^Digest username="admin"/);

    const zteRx = 'InternetGatewayDevice.WANDevice.1.X_ZTE-COM_WANPONInterfaceConfig.RXPower';
    const zteTx = 'InternetGatewayDevice.WANDevice.1.X_ZTE-COM_WANPONInterfaceConfig.TXPower';
    let requestedNames = null;
    const { executed } = await onuSession(env.cwmpUrl, inform, (message) => {
      if (message.rpc === 'GetParameterValues') {
        requestedNames = soap.extractParameterNames(message.payload);
        return buildGetParameterValuesResponse(message.id, { [zteRx]: '-20.45', [zteTx]: '2.5' });
      }
      return null;
    });

    assert.equal(executed.length, 1);
    assert.deepEqual(requestedNames, [zteRx, zteTx]);

    const taskRes = await fetch(`${env.apiUrl}/api/tasks/${task.id}`);
    const { task: done } = await taskRes.json();
    assert.equal(done.status, 'SUCCESS');
    assert.equal(done.result.rx_power, -20.45);
    assert.equal(done.result.tx_power, 2.5);
    assert.equal(done.result.rx_raw, '-20.45');

    const deviceRes = await fetch(`${env.apiUrl}/api/devices/ZTEG123456`);
    const detail = await deviceRes.json();
    assert.equal(detail.device.rx_power, -20.45);
    assert.equal(detail.device.tx_power, 2.5);
    assert.equal(detail.vendor, 'ZTE');
    assert.equal(detail.tasks[0].status, 'SUCCESS');
  } finally {
    await cr.close();
    await env.close();
  }
});

test('SET_WLAN: sends SetParameterValues and updates device SSID on status 0', async () => {
  const env = await setup();
  const cr = await createFakeOnuCrServer();
  try {
    const inform = { serial: 'HW8245H01', manufacturer: 'Huawei', productClass: 'HG8245H', crUrl: cr.url };
    await onuSession(env.cwmpUrl, inform, () => null);

    const restRes = await fetch(`${env.apiUrl}/api/devices/HW8245H01/wlan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ssid: 'NamaWiFi', password: 'PasswordBaru', enable: true }),
    });
    assert.equal(restRes.status, 202);
    const { task } = await restRes.json();

    let sentParameters = null;
    const { executed } = await onuSession(env.cwmpUrl, inform, (message) => {
      if (message.rpc === 'SetParameterValues') {
        sentParameters = message.payload.ParameterList.ParameterValueStruct;
        return buildSetParameterValuesResponse(message.id, 0);
      }
      return null;
    });

    assert.equal(executed.length, 1);
    const byName = Object.fromEntries(sentParameters.map((p) => [p.Name, p.Value]));
    assert.equal(byName[WLAN_PATHS.ssid]['#text'], 'NamaWiFi');
    assert.equal(byName[WLAN_PATHS.password]['#text'], 'PasswordBaru');
    assert.equal(byName[WLAN_PATHS.enable]['#text'], '1');

    const taskRes = await fetch(`${env.apiUrl}/api/tasks/${task.id}`);
    const { task: done } = await taskRes.json();
    assert.equal(done.status, 'SUCCESS');
    assert.equal(done.result.status, 0);

    const deviceRes = await fetch(`${env.apiUrl}/api/devices/HW8245H01`);
    const detail = await deviceRes.json();
    assert.equal(detail.device.ssid, 'NamaWiFi');
  } finally {
    await cr.close();
    await env.close();
  }
});

test('SOAP Fault marks task FAILED with fault code and closes session with 204', async () => {
  const env = await setup();
  const cr = await createFakeOnuCrServer();
  try {
    const inform = { serial: 'FH0001', manufacturer: 'FiberHome', productClass: 'AN5506', crUrl: cr.url };
    await onuSession(env.cwmpUrl, inform, () => null);

    const restRes = await fetch(`${env.apiUrl}/api/devices/FH0001/optical`, { method: 'POST' });
    const { task } = await restRes.json();

    const { lastStatus } = await onuSession(env.cwmpUrl, inform, (message) => {
      if (message.rpc === 'GetParameterValues') {
        return buildFaultXml(message.id, '9005', 'Invalid parameter name');
      }
      return null;
    });

    assert.equal(lastStatus, 204);
    const taskRes = await fetch(`${env.apiUrl}/api/tasks/${task.id}`);
    const { task: failed } = await taskRes.json();
    assert.equal(failed.status, 'FAILED');
    assert.equal(failed.result.fault.detailCode, '9005');
    assert.equal(failed.result.fault.detailString, 'Invalid parameter name');
  } finally {
    await cr.close();
    await env.close();
  }
});

test('REBOOT sends cwmp:Reboot and finishes the session with 204', async () => {
  const env = await setup();
  const cr = await createFakeOnuCrServer();
  try {
    const inform = { serial: 'CMCC001', manufacturer: 'CMCC', productClass: 'XPON', crUrl: cr.url };
    await onuSession(env.cwmpUrl, inform, () => null);

    const restRes = await fetch(`${env.apiUrl}/api/devices/CMCC001/reboot`, { method: 'POST' });
    const { task } = await restRes.json();

    const { executed, lastStatus } = await onuSession(env.cwmpUrl, inform, (message) => {
      if (message.rpc === 'Reboot') return buildRebootResponse(message.id);
      return null;
    });

    assert.equal(executed.length, 1);
    assert.equal(executed[0].rpc, 'Reboot');
    assert.equal(lastStatus, 204);

    const taskRes = await fetch(`${env.apiUrl}/api/tasks/${task.id}`);
    const { task: done } = await taskRes.json();
    assert.equal(done.status, 'SUCCESS');
  } finally {
    await cr.close();
    await env.close();
  }
});

test('Connection Request timeout keeps task PENDING and it runs on the next periodic Inform', async () => {
  const silentServer = http.createServer(() => {});
  await new Promise((r) => silentServer.listen(0, '127.0.0.1', r));
  const env = await setup({ connectionRequestTimeoutMs: 200 });
  try {
    const crUrl = `http://127.0.0.1:${silentServer.address().port}/cr`;
    const inform = { serial: 'TIMEOUT01', manufacturer: 'ZTE', productClass: 'F670L', crUrl };
    await onuSession(env.cwmpUrl, inform, () => null);

    const restRes = await fetch(`${env.apiUrl}/api/devices/TIMEOUT01/reboot`, { method: 'POST' });
    assert.equal(restRes.status, 202);
    const { task, connection_request: connectionRequest } = await restRes.json();
    assert.equal(connectionRequest.attempted, true);
    assert.equal(connectionRequest.ok, false);
    assert.match(connectionRequest.error, /timeout/i);
    assert.equal(task.status, 'PENDING');

    const { executed } = await onuSession(env.cwmpUrl, inform, (message) => {
      if (message.rpc === 'Reboot') return buildRebootResponse(message.id);
      return null;
    });
    assert.equal(executed[0].rpc, 'Reboot');

    const taskRes = await fetch(`${env.apiUrl}/api/tasks/${task.id}`);
    const { task: done } = await taskRes.json();
    assert.equal(done.status, 'SUCCESS');
  } finally {
    silentServer.closeAllConnections();
    await new Promise((r) => silentServer.close(r));
    await env.close();
  }
});

test('Sessions are tracked by cookie, not by IP address', async () => {
  const env = await setup();
  try {
    const informA = { serial: 'ONU-A', crUrl: 'http://127.0.0.1:1/cr' };
    const informB = { serial: 'ONU-B', crUrl: 'http://127.0.0.1:1/cr' };

    const resA = await postXml(env.cwmpUrl + '/', buildInformXml(informA));
    const cookieA = resA.headers.get('set-cookie').split(';')[0];
    const resB = await postXml(env.cwmpUrl + '/', buildInformXml(informB));
    const cookieB = resB.headers.get('set-cookie').split(';')[0];
    assert.notEqual(cookieA, cookieB);

    // Same IP, no cookie -> treated as no session, must not execute another ONU's task.
    const noCookie = await postXml(env.cwmpUrl + '/', '');
    assert.equal(noCookie.status, 204);

    await env.db.createTask('ONU-B', 'REBOOT', {});
    const withCookieA = await postXml(env.cwmpUrl + '/', '', cookieA);
    assert.equal(withCookieA.status, 204, 'ONU-A must not receive ONU-B tasks');

    const withCookieB = await postXml(env.cwmpUrl + '/', '', cookieB);
    assert.equal(withCookieB.status, 200);
    const message = soap.parseCwmpXml(await withCookieB.text());
    assert.equal(message.rpc, 'Reboot');
  } finally {
    await env.close();
  }
});

test('REST validation: unknown device 404, invalid WLAN body 400, invalid task id 400', async () => {
  const env = await setup();
  try {
    let res = await fetch(`${env.apiUrl}/api/devices/NOPE/reboot`, { method: 'POST' });
    assert.equal(res.status, 404);

    res = await fetch(`${env.apiUrl}/api/devices/NOPE`);
    assert.equal(res.status, 404);

    await env.db.upsertDeviceFromInform({ serialNumber: 'DEV1', manufacturer: 'ZTE', productClass: 'F609' });
    res = await fetch(`${env.apiUrl}/api/devices/DEV1/wlan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ssid: '' }),
    });
    assert.equal(res.status, 400);

    res = await fetch(`${env.apiUrl}/api/tasks/not-a-number`);
    assert.equal(res.status, 400);

    res = await fetch(`${env.apiUrl}/api/tasks/9999`);
    assert.equal(res.status, 404);

    res = await fetch(`${env.apiUrl}/api/devices`);
    const list = await res.json();
    assert.equal(list.devices.length, 1);
    assert.equal(list.devices[0].serial_number, 'DEV1');
  } finally {
    await env.close();
  }
});

test('GET_ALL_PARAMETERS: discovers vendor-specific optical and WLAN paths from GetParameterNames', async () => {
  const env = await setup();
  const cr = await createFakeOnuCrServer();
  try {
    const inform = { serial: 'ZICG295DF30F', manufacturer: 'ZTE', productClass: 'F670L', crUrl: cr.url };
    await onuSession(env.cwmpUrl, inform, () => null);

    const restRes = await fetch(`${env.apiUrl}/api/devices/ZICG295DF30F/parameters/read-all`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(restRes.status, 202);
    const { task } = await restRes.json();

    const rxPath = 'InternetGatewayDevice.WANDevice.1.X_ZTE-COM_GponInterfaceConfig.RXPower';
    const txPath = 'InternetGatewayDevice.WANDevice.1.X_ZTE-COM_GponInterfaceConfig.TXPower';
    const ssidPath = 'InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.SSID';
    const passPath = 'InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.KeyPassphrase';
    const allNames = [
      rxPath,
      txPath,
      ssidPath,
      passPath,
      'InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.Enable',
      'InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.Channel',
      'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANPPPConnection.1.ExternalIPAddress',
    ];
    const allValues = {
      [rxPath]: '-19.12',
      [txPath]: '2.80',
      [ssidPath]: 'F670L-WiFi',
      [passPath]: 'secret',
      'InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.Enable': '1',
      'InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.Channel': '6',
      'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANPPPConnection.1.ExternalIPAddress': '10.44.44.171',
    };

    const { executed } = await onuSession(env.cwmpUrl, inform, (message) => {
      if (message.rpc === 'GetParameterNames') {
        return buildGetParameterNamesResponse(message.id, allNames.map((name) => ({ name, writable: name === ssidPath })));
      }
      if (message.rpc === 'GetParameterValues') {
        const requested = soap.extractParameterNames(message.payload);
        const values = Object.fromEntries(requested.map((name) => [name, allValues[name]]));
        return buildGetParameterValuesResponse(message.id, values);
      }
      return null;
    });

    assert.equal(executed[0].rpc, 'GetParameterNames');
    assert.equal(executed[1].rpc, 'GetParameterValues');

    const taskRes = await fetch(`${env.apiUrl}/api/tasks/${task.id}`);
    const { task: done } = await taskRes.json();
    assert.equal(done.status, 'SUCCESS');
    assert.equal(done.result.total, allNames.length);
    assert.equal(done.result.rx_path, rxPath);
    assert.equal(done.result.tx_path, txPath);
    assert.equal(done.result.rx_power, -19.12);
    assert.equal(done.result.tx_power, 2.8);
    assert.equal(done.result.wlan_paths.ssid, ssidPath);
    assert.equal(done.result.wlan_paths.password, passPath);

    const detail = await (await fetch(`${env.apiUrl}/api/devices/ZICG295DF30F`)).json();
    assert.equal(detail.device.rx_power_path, rxPath);
    assert.equal(detail.device.tx_power_path, txPath);
    assert.equal(detail.device.wlan_password_path, passPath);
    assert.equal(detail.device.rx_power, -19.12);
    assert.equal(detail.device.ssid, 'F670L-WiFi');
    assert.equal(detail.device.wan_ip, '10.44.44.171');
    assert.equal(detail.parameter_count, allNames.length);
    assert.equal(detail.optical_paths.rx, rxPath);
    assert.equal(detail.wlan_paths.password, passPath);

    const paramsRes = await (await fetch(`${env.apiUrl}/api/devices/ZICG295DF30F/parameters?q=rxpower`)).json();
    assert.equal(paramsRes.count, 1);
    assert.equal(paramsRes.parameters[0].name, rxPath);
    assert.equal(paramsRes.parameters[0].value, '-19.12');
  } finally {
    await cr.close();
    await env.close();
  }
});

test('GET_ALL_PARAMETERS: batches GetParameterValues when parameter count exceeds batch size', async () => {
  const env = await setup({ parameterBatchSize: 2 });
  const cr = await createFakeOnuCrServer();
  try {
    const inform = { serial: 'BATCH01', manufacturer: 'Huawei', productClass: 'HG8245H', crUrl: cr.url };
    await onuSession(env.cwmpUrl, inform, () => null);

    const restRes = await fetch(`${env.apiUrl}/api/devices/BATCH01/parameters/read-all`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    const { task } = await restRes.json();

    const names = ['A.1', 'A.2', 'A.3', 'A.4', 'A.5'];
    const values = Object.fromEntries(names.map((name, i) => [name, String(i)]));
    let valueCalls = 0;

    await onuSession(env.cwmpUrl, inform, (message) => {
      if (message.rpc === 'GetParameterNames') {
        return buildGetParameterNamesResponse(message.id, names.map((name) => ({ name })));
      }
      if (message.rpc === 'GetParameterValues') {
        valueCalls += 1;
        const list = soap.extractParameterNames(message.payload);
        assert.ok(list.length <= 2, 'batch must not exceed parameterBatchSize');
        return buildGetParameterValuesResponse(message.id, Object.fromEntries(list.map((name) => [name, values[name]])));
      }
      return null;
    });

    assert.equal(valueCalls, 3);
    const { task: done } = await (await fetch(`${env.apiUrl}/api/tasks/${task.id}`)).json();
    assert.equal(done.status, 'SUCCESS');
    assert.equal(done.result.total, 5);
    const detail = await (await fetch(`${env.apiUrl}/api/devices/BATCH01`)).json();
    assert.equal(detail.parameter_count, 5);
  } finally {
    await cr.close();
    await env.close();
  }
});

test('GET_OPTICAL uses discovered path instead of vendor default', async () => {
  const env = await setup();
  const cr = await createFakeOnuCrServer();
  try {
    const inform = { serial: 'ZICG295DF30F', manufacturer: 'ZTE', productClass: 'F670L', crUrl: cr.url };
    await onuSession(env.cwmpUrl, inform, () => null);

    const rxPath = 'InternetGatewayDevice.WANDevice.1.X_ZTE-COM_GponInterfaceConfig.RXPower';
    const txPath = 'InternetGatewayDevice.WANDevice.1.X_ZTE-COM_GponInterfaceConfig.TXPower';
    await env.db.updateDeviceFields('ZICG295DF30F', { rx_power_path: rxPath, tx_power_path: txPath });

    const restRes = await fetch(`${env.apiUrl}/api/devices/ZICG295DF30F/optical`, { method: 'POST' });
    const { task } = await restRes.json();

    let requested = null;
    await onuSession(env.cwmpUrl, inform, (message) => {
      if (message.rpc === 'GetParameterValues') {
        requested = soap.extractParameterNames(message.payload);
        return buildGetParameterValuesResponse(message.id, { [rxPath]: '-19.12', [txPath]: '2.80' });
      }
      return null;
    });

    assert.deepEqual(requested, [rxPath, txPath]);
    const { task: done } = await (await fetch(`${env.apiUrl}/api/tasks/${task.id}`)).json();
    assert.equal(done.status, 'SUCCESS');
    assert.equal(done.result.rx_power, -19.12);
    assert.equal(done.result.tx_power, 2.8);
  } finally {
    await cr.close();
    await env.close();
  }
});

test('First Inform auto-queues GET_ALL_PARAMETERS when autoReadParameters is enabled', async () => {
  const env = await setup({ autoReadParameters: true });
  try {
    const inform = { serial: 'AUTO01', manufacturer: 'ZTE', productClass: 'F609', crUrl: 'http://127.0.0.1:1/cr' };
    const { executed } = await onuSession(env.cwmpUrl, inform, (message) => {
      if (message.rpc === 'GetParameterNames') {
        return buildGetParameterNamesResponse(message.id, [{ name: 'InternetGatewayDevice.DeviceInfo.UpTime' }]);
      }
      if (message.rpc === 'GetParameterValues') {
        return buildGetParameterValuesResponse(message.id, { 'InternetGatewayDevice.DeviceInfo.UpTime': '42' });
      }
      return null;
    });

    assert.equal(executed[0].rpc, 'GetParameterNames');
    const tasks = await (await fetch(`${env.apiUrl}/api/tasks?sn=AUTO01`)).json();
    assert.equal(tasks.tasks.length, 1);
    assert.equal(tasks.tasks[0].action, 'GET_ALL_PARAMETERS');
    assert.equal(tasks.tasks[0].status, 'SUCCESS');

    // Second Inform must not queue another dump.
    await onuSession(env.cwmpUrl, inform, () => null);
    const tasksAfter = await (await fetch(`${env.apiUrl}/api/tasks?sn=AUTO01`)).json();
    assert.equal(tasksAfter.tasks.length, 1);
  } finally {
    await env.close();
  }
});

test('POST /api/devices/read-all-parameters queues a dump for every device', async () => {
  const env = await setup();
  try {
    await env.db.upsertDeviceFromInform({ serialNumber: 'D1', manufacturer: 'ZTE', productClass: 'F609' });
    await env.db.upsertDeviceFromInform({ serialNumber: 'D2', manufacturer: 'Huawei', productClass: 'HG8245H' });
    const res = await fetch(`${env.apiUrl}/api/devices/read-all-parameters`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(res.status, 202);
    const data = await res.json();
    assert.equal(data.count, 2);
    assert.deepEqual(data.results.map((r) => r.task.action), ['GET_ALL_PARAMETERS', 'GET_ALL_PARAMETERS']);
    assert.ok(data.results.every((r) => r.task.status === 'PENDING'));
  } finally {
    await env.close();
  }
});

test('GET_ALL_PARAMETERS: skips object nodes ending with dot and falls back to single reads on 9005', async () => {
  const env = await setup();
  const cr = await createFakeOnuCrServer();
  try {
    const inform = { serial: 'ZICG295DF30F', manufacturer: 'ZICG', productClass: 'F670L XPON', crUrl: cr.url };
    await onuSession(env.cwmpUrl, inform, () => null);

    const restRes = await fetch(`${env.apiUrl}/api/devices/ZICG295DF30F/parameters/read-all`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    const { task } = await restRes.json();

    const rxPath = 'InternetGatewayDevice.WANDevice.1.X_CT-COM_GponInterfaceConfig.RXPower';
    const txPath = 'InternetGatewayDevice.WANDevice.1.X_CT-COM_GponInterfaceConfig.TXPower';
    const badPath = 'InternetGatewayDevice.Broken.Parameter';
    const goodPath = 'InternetGatewayDevice.DeviceInfo.UpTime';
    const names = [
      'InternetGatewayDevice.',
      'InternetGatewayDevice.DeviceInfo.',
      rxPath,
      txPath,
      badPath,
      goodPath,
    ];
    const values = { [rxPath]: '-18.50', [txPath]: '2.10', [goodPath]: '123' };
    let valueCalls = 0;

    await onuSession(env.cwmpUrl, inform, (message) => {
      if (message.rpc === 'GetParameterNames') {
        return buildGetParameterNamesResponse(message.id, names.map((name) => ({ name })));
      }
      if (message.rpc === 'GetParameterValues') {
        valueCalls += 1;
        const list = soap.extractParameterNames(message.payload);
        // Real modems reject the whole batch if any name is invalid or an object node.
        if (list.some((name) => name.endsWith('.') || name === badPath)) {
          return buildFaultXml(message.id, '9005', 'Invalid parameter name');
        }
        return buildGetParameterValuesResponse(message.id, Object.fromEntries(list.map((name) => [name, values[name]])));
      }
      return null;
    });

    const { task: done } = await (await fetch(`${env.apiUrl}/api/tasks/${task.id}`)).json();
    assert.equal(done.status, 'SUCCESS');
    assert.equal(done.result.total, 4, 'object nodes ending with dot must be excluded');
    assert.equal(done.result.failed_count, 1);
    assert.equal(done.result.rx_path, rxPath);
    assert.equal(done.result.tx_path, txPath);
    assert.equal(done.result.rx_power, -18.5);
    assert.equal(done.result.tx_power, 2.1);
    assert.ok(valueCalls > 1, 'must retry single-parameter reads after batch rejection');

    const detail = await (await fetch(`${env.apiUrl}/api/devices/ZICG295DF30F`)).json();
    assert.equal(detail.device.rx_power_path, rxPath);
    assert.equal(detail.device.tx_power_path, txPath);
    assert.equal(detail.device.rx_power, -18.5);
    assert.equal(detail.parameter_count, 3, 'only successfully read parameters are stored');
  } finally {
    await cr.close();
    await env.close();
  }
});

test('Connection Request falls back to empty-password digest credential and stores it', async () => {
  const env = await setup({ defaultCrUsername: 'admin', defaultCrPassword: 'admin' });
  const http = require('node:http');
  const crypto = require('node:crypto');
  const md5 = (v) => crypto.createHash('md5').update(v).digest('hex');
  let hits = 0;
  const crServer = http.createServer((req, res) => {
    hits += 1;
    const auth = req.headers.authorization;
    const nonce = 'n1';
    if (!auth || !auth.startsWith('Digest ')) {
      res.writeHead(401, { 'WWW-Authenticate': `Digest realm="cpe@zte.com", qop="auth", nonce="${nonce}", opaque="o"` });
      res.end();
      return;
    }
    const params = {};
    const regex = /(\w+)=("([^"]*)"|[^,]*)/g;
    let m;
    while ((m = regex.exec(auth.slice(7))) !== null) params[m[1]] = m[3] !== undefined ? m[3] : m[2];
    const ha1 = md5(`admin:cpe@zte.com:`);
    const ha2 = md5(`GET:${params.uri}`);
    const expected = md5(`${ha1}:${nonce}:${params.nc}:${params.cnonce}:${params.qop}:${ha2}`);
    if (params.username === 'admin' && params.response === expected) {
      res.writeHead(200);
      res.end('OK');
    } else {
      res.writeHead(401, { 'WWW-Authenticate': `Digest realm="cpe@zte.com", qop="auth", nonce="${nonce}", opaque="o"` });
      res.end();
    }
  });
  await new Promise((r) => crServer.listen(0, '127.0.0.1', r));
  try {
    const crUrl = `http://127.0.0.1:${crServer.address().port}/cr`;
    const inform = { serial: 'CMDC142FCC9B', manufacturer: 'CMDC', productClass: 'H3-2S XPON', crUrl };
    await onuSession(env.cwmpUrl, inform, () => null);

    const res = await fetch(`${env.apiUrl}/api/devices/CMDC142FCC9B/reboot`, { method: 'POST' });
    assert.equal(res.status, 202);
    const { task, connection_request: connectionRequest } = await res.json();
    assert.equal(connectionRequest.ok, true);
    assert.equal(connectionRequest.status, 200);
    assert.ok(hits >= 2, 'must retry with fallback credential after 401');

    const device = env.db.getDeviceBySerial('CMDC142FCC9B');
    assert.equal(device.connection_request_username, 'admin');
    assert.equal(device.connection_request_password, '');

    const { executed } = await onuSession(env.cwmpUrl, inform, (message) => {
      if (message.rpc === 'Reboot') return buildRebootResponse(message.id);
      return null;
    });
    assert.equal(executed[0].rpc, 'Reboot');
    const { task: done } = await (await fetch(`${env.apiUrl}/api/tasks/${task.id}`)).json();
    assert.equal(done.status, 'SUCCESS');
  } finally {
    await new Promise((r) => crServer.close(r));
    await env.close();
  }
});
