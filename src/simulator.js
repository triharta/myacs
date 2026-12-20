'use strict';

const crypto = require('crypto');
const http = require('http');
const { parseCwmpXml, escapeXml, textOf, extractParameterNames } = require('./soap');
const { getOpticalPaths, WLAN_PATHS } = require('./vendor');

const VENDORS = {
  ZTE: { manufacturer: 'ZTE', productClass: 'F609', oui: '001E10', rx: '-20.45', tx: '2.50' },
  F670L: {
    manufacturer: 'ZTE',
    productClass: 'F670L',
    oui: '001E10',
    rx: '-19.12',
    tx: '2.80',
    // Firmware F670L memakai path optical & password WLAN yang berbeda dari F609.
    optical: {
      rx: 'InternetGatewayDevice.WANDevice.1.X_ZTE-COM_GponInterfaceConfig.RXPower',
      tx: 'InternetGatewayDevice.WANDevice.1.X_ZTE-COM_GponInterfaceConfig.TXPower',
    },
    passwordPath: 'InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.KeyPassphrase',
  },
  Huawei: { manufacturer: 'Huawei', productClass: 'HG8245H', oui: '00259E', rx: '-21.30', tx: '3.10' },
  FiberHome: { manufacturer: 'FiberHome', productClass: 'AN5506-04-FA', oui: '0022A1', rx: '-19.80', tx: '2.20' },
  CMCC: { manufacturer: 'CMCC', productClass: 'XPON', oui: '001E10', rx: '-22.10', tx: '1.90' },
};

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith('--')) {
      args[key] = next;
      i += 1;
    } else {
      args[key] = true;
    }
  }
  return args;
}

function md5(value) {
  return crypto.createHash('md5').update(value).digest('hex');
}

function log(message) {
  console.log(`[${new Date().toLocaleTimeString('id-ID')}] ${message}`);
}

function verifyDigest(req, header, user, pass, expectedNonce) {
  const params = {};
  const regex = /(\w+)=("([^"]*)"|[^,]*)/g;
  let match;
  while ((match = regex.exec(header.slice(7))) !== null) {
    params[match[1]] = match[3] !== undefined ? match[3] : match[2];
  }
  if (params.username !== user || params.nonce !== expectedNonce) return false;
  const ha1 = md5(`${user}:${params.realm}:${pass}`);
  const ha2 = md5(`${req.method}:${params.uri}`);
  const expected = params.qop
    ? md5(`${ha1}:${params.nonce}:${params.nc}:${params.cnonce}:${params.qop}:${ha2}`)
    : md5(`${ha1}:${params.nonce}:${ha2}`);
  return params.response === expected;
}

function envelope(id, bodyXml) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<soap-env:Envelope xmlns:soap-env="http://schemas.xmlsoap.org/soap/envelope/" xmlns:cwmp="urn:dslforum-org:cwmp-1-0" xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <soap-env:Header>
    <cwmp:ID soap-env:mustUnderstand="1">${escapeXml(id)}</cwmp:ID>
  </soap-env:Header>
  <soap-env:Body>
${bodyXml}
  </soap-env:Body>
</soap-env:Envelope>`;
}

function buildGetResponse(id, values) {
  const items = values
    .map(
      ({ name, value }) => `        <cwmp:ParameterValueStruct>
          <cwmp:Name>${escapeXml(name)}</cwmp:Name>
          <cwmp:Value xsi:type="xsd:string">${escapeXml(value)}</cwmp:Value>
        </cwmp:ParameterValueStruct>`
    )
    .join('\n');
  return envelope(id, `    <cwmp:GetParameterValuesResponse>
      <cwmp:ParameterList>
${items}
      </cwmp:ParameterList>
    </cwmp:GetParameterValuesResponse>`);
}

function buildSetResponse(id, status = 0) {
  return envelope(id, `    <cwmp:SetParameterValuesResponse>
      <cwmp:Status>${status}</cwmp:Status>
    </cwmp:SetParameterValuesResponse>`);
}

function buildGetParameterNamesResponse(id, infos) {
  const items = infos
    .map(
      ({ name, writable }) => `        <cwmp:ParameterInfoStruct>
          <cwmp:Name>${escapeXml(name)}</cwmp:Name>
          <cwmp:Writable>${writable ? 1 : 0}</cwmp:Writable>
        </cwmp:ParameterInfoStruct>`
    )
    .join('\n');
  return envelope(id, `    <cwmp:GetParameterNamesResponse>
      <cwmp:ParameterList>
${items}
      </cwmp:ParameterList>
    </cwmp:GetParameterNamesResponse>`);
}

function buildRebootResponse(id) {
  return envelope(id, '    <cwmp:RebootResponse/>');
}

function buildFault(id, code, message) {
  return envelope(id, `    <soap-env:Fault>
      <faultcode>Client</faultcode>
      <faultstring>CWMP fault</faultstring>
      <detail>
        <cwmp:Fault>
          <cwmp:FaultCode>${escapeXml(code)}</cwmp:FaultCode>
          <cwmp:FaultString>${escapeXml(message)}</cwmp:FaultString>
        </cwmp:Fault>
      </detail>
    </soap-env:Fault>`);
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const vendorName = String(args.vendor || 'ZTE');
  const preset = VENDORS[vendorName] || VENDORS.ZTE;
  const sn = String(args.sn || `${vendorName.toUpperCase()}${Math.floor(100000 + Math.random() * 900000)}`);
  const acsUrl = String(args.acs || `http://127.0.0.1:${process.env.CWMP_PORT || 7547}`).replace(/\/$/, '');
  const intervalSec = Math.max(5, parseInt(args.interval || '30', 10) || 30);
  const crUser = String(args.cruser || 'admin');
  const crPass = String(args.crpass || 'admin');

  const optical = preset.optical || getOpticalPaths(vendorName);
  log(`Preset: ${vendorName} (${preset.manufacturer} ${preset.productClass}) optical RX=${optical.rx} TX=${optical.tx}`);
  const passwordPath = preset.passwordPath || WLAN_PATHS.password;
  const params = {
    'InternetGatewayDevice.ManagementServer.ConnectionRequestURL': '',
    'InternetGatewayDevice.ManagementServer.ConnectionRequestUsername': crUser,
    'InternetGatewayDevice.ManagementServer.ConnectionRequestPassword': crPass,
    'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANPPPConnection.1.ExternalIPAddress': `10.10.${Math.floor(Math.random() * 200) + 1}.${Math.floor(Math.random() * 200) + 2}`,
    'InternetGatewayDevice.DeviceInfo.UpTime': '0',
    'InternetGatewayDevice.DeviceInfo.SoftwareVersion': 'V2.0.0',
    'InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.Enable': '1',
    'InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.SSID': `SimWiFi-${sn.slice(-4)}`,
    'InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.Channel': '6',
    [passwordPath]: 'password123',
    [optical.rx]: preset.rx,
    [optical.tx]: preset.tx,
  };
  const writableParams = new Set([
    'InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.Enable',
    'InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.SSID',
    'InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.Channel',
    passwordPath,
  ]);

  let nonce = crypto.randomBytes(8).toString('hex');
  let sessionActive = false;
  let pendingEvent = null;
  let rebootTimer = null;
  let rpcId = 1;

  function buildInform(eventCode) {
    params['InternetGatewayDevice.DeviceInfo.UpTime'] = String(Math.floor(process.uptime()));
    const entries = Object.entries(params);
    const items = entries
      .map(
        ([name, value]) => `        <cwmp:ParameterValueStruct>
          <cwmp:Name>${escapeXml(name)}</cwmp:Name>
          <cwmp:Value xsi:type="xsd:string">${escapeXml(value)}</cwmp:Value>
        </cwmp:ParameterValueStruct>`
      )
      .join('\n');
    return envelope(
      String(rpcId++),
      `    <cwmp:Inform>
      <cwmp:DeviceId>
        <cwmp:Manufacturer>${escapeXml(preset.manufacturer)}</cwmp:Manufacturer>
        <cwmp:OUI>${escapeXml(preset.oui)}</cwmp:OUI>
        <cwmp:ProductClass>${escapeXml(preset.productClass)}</cwmp:ProductClass>
        <cwmp:SerialNumber>${escapeXml(sn)}</cwmp:SerialNumber>
      </cwmp:DeviceId>
      <cwmp:Event soap-env:arrayType="cwmp:EventStruct[1]">
        <cwmp:EventStruct>
          <cwmp:EventCode>${escapeXml(eventCode)}</cwmp:EventCode>
          <cwmp:CommandKey></cwmp:CommandKey>
        </cwmp:EventStruct>
      </cwmp:Event>
      <cwmp:MaxEnvelopes>1</cwmp:MaxEnvelopes>
      <cwmp:ParameterList soap-env:arrayType="cwmp:ParameterValueStruct[${entries.length}]">
${items}
      </cwmp:ParameterList>
    </cwmp:Inform>`
    );
  }

  function handleRpc(message) {
    const id = message.id || String(rpcId++);
    switch (message.rpc) {
      case 'GetParameterValues': {
        const names = extractParameterNames(message.payload);
        const values = [];
        for (const name of names) {
          if (params[name] === undefined) {
            log(`GetParameterValues: parameter tidak dikenal -> ${name}`);
            return buildFault(id, '9005', `Invalid parameter name ${name}`);
          }
          values.push({ name, value: params[name] });
        }
        return buildGetResponse(id, values);
      }
      case 'GetParameterNames': {
        const path = textOf(message.payload && message.payload.ParameterPath) || 'InternetGatewayDevice.';
        const nextLevel = textOf(message.payload && message.payload.NextLevel) === '1';
        const matching = Object.keys(params).filter((name) => name.startsWith(path));
        if (nextLevel) {
          const children = new Set();
          for (const name of matching) {
            const rest = name.slice(path.length);
            const dot = rest.indexOf('.');
            children.add(path + (dot >= 0 ? rest.slice(0, dot + 1) : rest));
          }
          return buildGetParameterNamesResponse(id, Array.from(children).sort().map((name) => ({ name, writable: false })));
        }
        const infos = matching.sort().map((name) => ({ name, writable: writableParams.has(name) }));
        return buildGetParameterNamesResponse(id, infos);
      }
      case 'SetParameterValues': {
        const items = (message.payload && message.payload.ParameterList && message.payload.ParameterList.ParameterValueStruct) || [];
        for (const item of items) {
          const name = textOf(item.Name);
          const value = textOf(item.Value);
          params[name] = value;
          log(`Parameter diubah: ${name} = ${value}`);
        }
        return buildSetResponse(id, 0);
      }
      case 'Reboot': {
        log('Reboot diminta, ONU akan boot ulang dalam 2 detik...');
        if (rebootTimer) clearTimeout(rebootTimer);
        rebootTimer = setTimeout(() => {
          rebootTimer = null;
          log('ONU selesai reboot, mengirim Inform BOOT');
          scheduleSession('1 BOOT');
        }, 2000);
        return buildRebootResponse(id);
      }
      default:
        return buildFault(id, '9000', 'Method not supported');
    }
  }

  async function runSession(eventCode) {
    if (sessionActive) {
      pendingEvent = eventCode;
      return;
    }
    sessionActive = true;
    try {
      const informRes = await fetch(`${acsUrl}/`, {
        method: 'POST',
        headers: { 'Content-Type': 'text/xml' },
        body: buildInform(eventCode),
      });
      if (!informRes.ok) {
        log(`Inform gagal: HTTP ${informRes.status}`);
        return;
      }
      const cookie = (informRes.headers.get('set-cookie') || '').split(';')[0];
      const informResponse = parseCwmpXml(await informRes.text());
      if (!informResponse || informResponse.rpc !== 'InformResponse') {
        log('Respons Inform tidak dikenali');
        return;
      }
      log(`Inform terkirim (${eventCode}), sesi dimulai`);

      let response = await fetch(`${acsUrl}/`, {
        method: 'POST',
        headers: { 'Content-Type': 'text/xml', Cookie: cookie },
        body: '',
      });

      while (response.status === 200) {
        const xml = await response.text();
        const message = parseCwmpXml(xml);
        if (!message || !message.rpc) break;
        log(`RPC diterima: ${message.rpc}`);
        const reply = handleRpc(message);
        if (reply === null) break;
        response = await fetch(`${acsUrl}/`, {
          method: 'POST',
          headers: { 'Content-Type': 'text/xml', Cookie: cookie },
          body: reply,
        });
      }
      log(`Sesi selesai (HTTP ${response.status})`);
    } catch (error) {
      log(`Gagal menghubungi ACS (${acsUrl}): ${error.message}`);
    } finally {
      sessionActive = false;
      if (pendingEvent) {
        const next = pendingEvent;
        pendingEvent = null;
        setTimeout(() => scheduleSession(next), 150);
      }
    }
  }

  function scheduleSession(eventCode) {
    if (sessionActive) {
      pendingEvent = eventCode;
      return;
    }
    runSession(eventCode).catch((error) => log(`Session error: ${error.message}`));
  }

  const crServer = http.createServer((req, res) => {
    if (req.method !== 'GET') {
      res.writeHead(405);
      res.end();
      return;
    }
    const auth = req.headers.authorization;
    if (!auth || !auth.startsWith('Digest ') || !verifyDigest(req, auth, crUser, crPass, nonce)) {
      res.writeHead(401, {
        'WWW-Authenticate': `Digest realm="ONU", qop="auth", nonce="${nonce}", opaque="sim"`,
      });
      res.end('Unauthorized');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('OK');
    log('Connection Request diterima, memulai sesi CWMP...');
    scheduleSession('6 CONNECTION REQUEST');
  });

  crServer.listen(0, '127.0.0.1', () => {
    const crPort = crServer.address().port;
    params['InternetGatewayDevice.ManagementServer.ConnectionRequestURL'] = `http://127.0.0.1:${crPort}/cr`;
    log(`Simulator ONU ${sn} (${preset.manufacturer} ${preset.productClass}) siap`);
    log(`ACS: ${acsUrl} | ConnectionRequestURL: ${params['InternetGatewayDevice.ManagementServer.ConnectionRequestURL']}`);
    log(`Periodic Inform setiap ${intervalSec} detik. Tekan Ctrl+C untuk berhenti.`);
    scheduleSession('2 PERIODIC');
    setInterval(() => {
      if (!sessionActive) scheduleSession('2 PERIODIC');
    }, intervalSec * 1000);
  });

  process.on('SIGINT', () => {
    log('Simulator dihentikan');
    crServer.close();
    process.exit(0);
  });
}

main();
