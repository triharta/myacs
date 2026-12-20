'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeOpticalValue, detectVendor, getOpticalPaths, validateWlanPayload, buildWlanParameters, WLAN_PATHS } = require('../src/vendor');
const soap = require('../src/soap');

test('normalizeOpticalValue handles dBm, 0.001 dBm and 0.1 uW formats', () => {
  assert.equal(normalizeOpticalValue('-20.45'), -20.45);
  assert.equal(normalizeOpticalValue('-20450'), -20.45);
  assert.equal(normalizeOpticalValue('1966'), -7.06);
  assert.equal(normalizeOpticalValue('19660000'), 32.94);
  assert.equal(normalizeOpticalValue('0'), 0);
  assert.equal(normalizeOpticalValue(''), null);
  assert.equal(normalizeOpticalValue('-'), null);
  assert.equal(normalizeOpticalValue('N/A'), null);
  assert.equal(normalizeOpticalValue('-20.45 dBm'), -20.45);
  assert.equal(normalizeOpticalValue('2.5'), 2.5);
  // Vendor kind-aware: positive RX is always 0.1 uW, TX small values stay dBm.
  assert.equal(normalizeOpticalValue('19', 'rx'), -27.21);
  assert.equal(normalizeOpticalValue('15240', 'tx'), 1.83);
  assert.equal(normalizeOpticalValue('2.5', 'tx'), 2.5);
  assert.equal(normalizeOpticalValue('-19.12', 'rx'), -19.12);
});

test('detectVendor maps known manufacturers/product classes and falls back to Generic', () => {
  assert.equal(detectVendor('ZTE', 'F609'), 'ZTE');
  assert.equal(detectVendor('Huawei', 'HG8245H'), 'Huawei');
  assert.equal(detectVendor('FiberHome', 'AN5506-04-FA'), 'FiberHome');
  assert.equal(detectVendor('CMDC', 'XPON'), 'FiberHome');
  assert.equal(detectVendor('CMCC', 'HG'), 'CMCC');
  assert.equal(detectVendor('Unknown', 'ModelX'), 'Generic');
});

test('getOpticalPaths returns the documented vendor paths including Huawei typo', () => {
  assert.equal(
    getOpticalPaths('ZTE').rx,
    'InternetGatewayDevice.WANDevice.1.X_ZTE-COM_WANPONInterfaceConfig.RXPower'
  );
  assert.equal(
    getOpticalPaths('Huawei').rx,
    'InternetGatewayDevice.WANDevice.1.X_GponInterafceConfig.RXPower'
  );
  assert.equal(
    getOpticalPaths('FiberHome').tx,
    'InternetGatewayDevice.WANDevice.1.X_CT-COM_EponInterfaceConfig.TXPower'
  );
  assert.equal(
    getOpticalPaths('CMCC').rx,
    'InternetGatewayDevice.WANDevice.1.X_CMCC_EponInterfaceConfig.RXPower'
  );
  assert.equal(
    getOpticalPaths({ manufacturer: 'ZTE', product_class: 'F670L' }).tx,
    'InternetGatewayDevice.WANDevice.1.X_ZTE-COM_WANPONInterfaceConfig.TXPower'
  );
  assert.equal(getOpticalPaths({ manufacturer: 'Acme', product_class: 'X' }).rx, getOpticalPaths('CMCC').rx);
});

test('validateWlanPayload rejects invalid input and accepts partial updates', () => {
  assert.ok(validateWlanPayload(null));
  assert.ok(validateWlanPayload({}));
  assert.ok(validateWlanPayload({ ssid: '' }));
  assert.ok(validateWlanPayload({ enable: 'yes' }));
  assert.ok(validateWlanPayload({ channel: 1.5 }));
  assert.equal(validateWlanPayload({ ssid: 'MyWiFi' }), null);
  assert.equal(validateWlanPayload({ ssid: 'MyWiFi', password: 'secret123', enable: true, channel: 6 }), null);
});

test('buildWlanParameters maps fields to TR-098 paths and xsd types', () => {
  const params = buildWlanParameters({ ssid: 'MyWiFi', password: 'secret123', enable: true, channel: 6 });
  const byName = Object.fromEntries(params.map((p) => [p.name, p]));
  assert.equal(byName[WLAN_PATHS.enable].value, '1');
  assert.equal(byName[WLAN_PATHS.enable].type, 'xsd:boolean');
  assert.equal(byName[WLAN_PATHS.ssid].value, 'MyWiFi');
  assert.equal(byName[WLAN_PATHS.password].value, 'secret123');
  assert.equal(byName[WLAN_PATHS.channel].value, '6');
  assert.equal(byName[WLAN_PATHS.channel].type, 'xsd:unsignedInt');
});

test('parseCwmpXml is tolerant of namespace prefixes and preserves the cwmp ID', () => {
  const xml = `<?xml version="1.0"?>
<SOAP-ENV:Envelope xmlns:SOAP-ENV="http://schemas.xmlsoap.org/soap/envelope/" xmlns:cwmp="urn:dslforum-org:cwmp-1-0">
  <SOAP-ENV:Header><cwmp:ID SOAP-ENV:mustUnderstand="1"> 4242 </cwmp:ID></SOAP-ENV:Header>
  <SOAP-ENV:Body>
    <cwmp:Inform>
      <cwmp:DeviceId><Manufacturer>ZTE</Manufacturer><OUI>001E10</OUI><ProductClass>F609</ProductClass><SerialNumber>ZTEG123</SerialNumber></cwmp:DeviceId>
      <cwmp:Event><cwmp:EventStruct><cwmp:EventCode>2 PERIODIC</cwmp:EventCode></cwmp:EventStruct></cwmp:Event>
      <cwmp:ParameterList>
        <cwmp:ParameterValueStruct><cwmp:Name>InternetGatewayDevice.ManagementServer.ConnectionRequestURL</cwmp:Name><cwmp:Value xsi:type="xsd:string">http://10.0.0.1/cr</cwmp:Value></cwmp:ParameterValueStruct>
      </cwmp:ParameterList>
    </cwmp:Inform>
  </SOAP-ENV:Body>
</SOAP-ENV:Envelope>`;
  const message = soap.parseCwmpXml(xml);
  assert.equal(message.rpc, 'Inform');
  assert.equal(message.id, '4242');
  const inform = soap.extractInform(message.payload);
  assert.equal(inform.serialNumber, 'ZTEG123');
  assert.equal(inform.parameterValues['InternetGatewayDevice.ManagementServer.ConnectionRequestURL'], 'http://10.0.0.1/cr');
  assert.deepEqual(inform.events, ['2 PERIODIC']);
});

test('parseCwmpXml extracts SOAP Fault details', () => {
  const xml = `<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:cwmp="urn:dslforum-org:cwmp-1-0">
    <soap:Header><cwmp:ID>7</cwmp:ID></soap:Header>
    <soap:Body><soap:Fault><faultcode>Client</faultcode><faultstring>CWMP fault</faultstring>
      <detail><cwmp:Fault><cwmp:FaultCode>9005</cwmp:FaultCode><cwmp:FaultString>Invalid parameter name</cwmp:FaultString></cwmp:Fault></detail>
    </soap:Fault></soap:Body></soap:Envelope>`;
  const message = soap.parseCwmpXml(xml);
  assert.equal(message.rpc, 'Fault');
  const fault = soap.extractFault(message.payload);
  assert.equal(fault.detailCode, '9005');
  assert.equal(fault.detailString, 'Invalid parameter name');
});

test('builders produce well-formed XML with escaped values and copied ID', () => {
  const informResponse = soap.buildInformResponse(' 123 ');
  assert.match(informResponse, /<cwmp:ID[^>]*>123<\/cwmp:ID>/);
  assert.match(informResponse, /<cwmp:InformResponse>/);

  const getXml = soap.buildGetParameterValues('9', ['A.B']);
  assert.match(getXml, /<cwmp:ID[^>]*>9<\/cwmp:ID>/);
  assert.match(getXml, /<cwmp:ParameterNames SOAP-ENC:arrayType="xsd:string\[1\]">/);
  assert.match(getXml, /<string>A.B<\/string>/);

  const setXml = soap.buildSetParameterValues('10', [{ name: 'A.B', value: 'a&b<c>"d', type: 'xsd:string' }]);
  assert.match(setXml, /a&amp;b&lt;c&gt;&quot;d/);
  assert.match(setXml, /xsi:type="xsd:string"/);

  const rebootXml = soap.buildReboot('11', 'reboot-key');
  assert.match(rebootXml, /<cwmp:Reboot>/);
  assert.match(rebootXml, /<cwmp:CommandKey>reboot-key<\/cwmp:CommandKey>/);

  const parsed = soap.parseCwmpXml(getXml);
  assert.equal(parsed.rpc, 'GetParameterValues');
  assert.equal(parsed.id, '9');
});
