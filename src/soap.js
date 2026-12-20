'use strict';

const { XMLParser, XMLBuilder } = require('fast-xml-parser');

const SOAP_ENV = 'http://schemas.xmlsoap.org/soap/envelope/';
const SOAP_ENC = 'http://schemas.xmlsoap.org/soap/encoding/';
const CWMP_URN = 'urn:dslforum-org:cwmp-1-0';

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  removeNSPrefix: true,
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: true,
  isArray: (name) => ['ParameterValueStruct', 'EventStruct', 'ParameterInfoStruct', 'ParameterAttributeStruct'].includes(name),
});

function escapeXml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function parseCwmpXml(xml) {
  if (typeof xml !== 'string' || !xml.trim()) return null;
  let parsed;
  try {
    parsed = parser.parse(xml);
  } catch {
    return null;
  }
  const envelope = parsed && parsed.Envelope;
  if (!envelope) return null;

  const header = envelope.Header || {};
  const idNode = header.ID;
  const id = typeof idNode === 'object' && idNode !== null ? idNode['#text'] : idNode;

  const body = envelope.Body || {};
  const keys = Object.keys(body).filter((key) => key !== '#text' && key !== '@_*');
  if (!keys.length) return { id: id === undefined ? null : String(id), rpc: null, payload: null };

  const rpc = keys[0];
  return { id: id === undefined || id === null ? null : String(id).trim(), rpc, payload: body[rpc] };
}

function textOf(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'object') return value['#text'] === undefined ? '' : String(value['#text']);
  return String(value);
}

function typeOf(value) {
  if (value && typeof value === 'object' && value['@_type']) return String(value['@_type']);
  return null;
}

function extractParameterValues(parameterList) {
  const list = (parameterList && parameterList.ParameterValueStruct) || [];
  const values = {};
  for (const item of list) {
    if (!item || !item.Name) continue;
    values[textOf(item.Name)] = textOf(item.Value);
  }
  return values;
}

function extractParameterNames(payload) {
  const node = payload && payload.ParameterNames;
  if (!node) return [];
  if (typeof node === 'string' || typeof node === 'number') return [String(node)];
  const inner = node.string;
  if (inner === undefined || inner === null) return [];
  const list = Array.isArray(inner) ? inner : [inner];
  return list.map((item) => textOf(item)).filter(Boolean);
}

function extractEvents(inform) {
  const list = (inform && inform.Event && inform.Event.EventStruct) || [];
  return list.map((item) => textOf(item.EventCode)).filter(Boolean);
}

function extractInform(payload) {
  if (!payload) return null;
  const deviceId = payload.DeviceId || {};
  return {
    manufacturer: textOf(deviceId.Manufacturer) || null,
    oui: textOf(deviceId.OUI) || null,
    productClass: textOf(deviceId.ProductClass) || null,
    serialNumber: textOf(deviceId.SerialNumber) || null,
    events: extractEvents(payload),
    maxEnvelopes: textOf(payload.MaxEnvelopes) || null,
    parameterValues: extractParameterValues(payload.ParameterList),
  };
}

function extractGetParameterValuesResponse(payload) {
  return extractParameterValues(payload && payload.ParameterList);
}

function extractGetParameterNamesResponse(payload) {
  const list = (payload && payload.ParameterList && payload.ParameterList.ParameterInfoStruct) || [];
  return list
    .filter((item) => item && item.Name)
    .map((item) => ({
      name: textOf(item.Name),
      writable: textOf(item.Writable) === '1' || textOf(item.Writable).toLowerCase() === 'true',
    }));
}

function extractSetParameterValuesResponse(payload) {
  const status = payload && payload.Status;
  return { status: status === undefined || status === null ? null : Number(textOf(status)) };
}

function extractFault(payload) {
  const fault = (payload && (payload.Fault || payload.fault)) || payload || {};
  const code = fault.faultcode !== undefined ? textOf(fault.faultcode) : null;
  const faultString = fault.faultstring !== undefined ? textOf(fault.faultstring) : null;
  const detail = fault.detail || {};
  const cwmpFault = detail.CWMPFault || detail.Fault || null;
  let detailCode = null;
  let detailString = null;
  if (cwmpFault) {
    detailCode = cwmpFault.FaultCode !== undefined ? textOf(cwmpFault.FaultCode) : null;
    detailString = cwmpFault.FaultString !== undefined ? textOf(cwmpFault.FaultString) : null;
  }
  return { code, string: faultString, detailCode, detailString };
}

function envelope(id, bodyXml) {
  const cleanId = id === null || id === undefined ? '' : String(id).trim();
  return `<?xml version="1.0" encoding="UTF-8"?>
<soap-env:Envelope xmlns:soap-env="${SOAP_ENV}" xmlns:SOAP-ENC="${SOAP_ENC}" xmlns:cwmp="${CWMP_URN}" xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <soap-env:Header>
    <cwmp:ID soap-env:mustUnderstand="1">${escapeXml(cleanId || '1')}</cwmp:ID>
  </soap-env:Header>
  <soap-env:Body>
${bodyXml}
  </soap-env:Body>
</soap-env:Envelope>`;
}

function buildInformResponse(id) {
  return envelope(id, '    <cwmp:InformResponse>\n      <cwmp:MaxEnvelopes>1</cwmp:MaxEnvelopes>\n    </cwmp:InformResponse>');
}

function buildGetParameterValues(id, parameterNames) {
  const items = parameterNames
    .map((name) => `        <string>${escapeXml(name)}</string>`)
    .join('\n');
  return envelope(id, `    <cwmp:GetParameterValues>
      <cwmp:ParameterNames SOAP-ENC:arrayType="xsd:string[${parameterNames.length}]">
${items}
      </cwmp:ParameterNames>
    </cwmp:GetParameterValues>`);
}

function buildGetParameterNames(id, parameterPath = 'InternetGatewayDevice.', nextLevel = false) {
  return envelope(id, `    <cwmp:GetParameterNames>
      <cwmp:ParameterPath>${escapeXml(parameterPath)}</cwmp:ParameterPath>
      <cwmp:NextLevel>${nextLevel ? '1' : '0'}</cwmp:NextLevel>
    </cwmp:GetParameterNames>`);
}

function buildSetParameterValues(id, parameters, parameterKey = '') {
  const items = parameters
    .map((param) => `        <cwmp:ParameterValueStruct>
          <cwmp:Name>${escapeXml(param.name)}</cwmp:Name>
          <cwmp:Value xsi:type="${escapeXml(param.type || 'xsd:string')}">${escapeXml(param.value)}</cwmp:Value>
        </cwmp:ParameterValueStruct>`)
    .join('\n');
  return envelope(id, `    <cwmp:SetParameterValues>
      <cwmp:ParameterList>
${items}
      </cwmp:ParameterList>
      <cwmp:ParameterKey>${escapeXml(parameterKey)}</cwmp:ParameterKey>
    </cwmp:SetParameterValues>`);
}

function buildReboot(id, commandKey = '') {
  return envelope(id, `    <cwmp:Reboot>
      <cwmp:CommandKey>${escapeXml(commandKey)}</cwmp:CommandKey>
    </cwmp:Reboot>`);
}

function buildFault(id, faultCode = '9002', faultString = 'Internal error') {
  return envelope(id, `    <soap-env:Fault>
      <faultcode>Client</faultcode>
      <faultstring>CWMP fault</faultstring>
      <detail>
        <cwmp:Fault>
          <cwmp:FaultCode>${escapeXml(faultCode)}</cwmp:FaultCode>
          <cwmp:FaultString>${escapeXml(faultString)}</cwmp:FaultString>
        </cwmp:Fault>
      </detail>
    </soap-env:Fault>`);
}

function buildEmptyResponse(id) {
  return envelope(id, '');
}

module.exports = {
  SOAP_ENV,
  SOAP_ENC,
  CWMP_URN,
  escapeXml,
  parseCwmpXml,
  textOf,
  typeOf,
  extractParameterValues,
  extractParameterNames,
  extractEvents,
  extractInform,
  extractGetParameterValuesResponse,
  extractGetParameterNamesResponse,
  extractSetParameterValuesResponse,
  extractFault,
  buildInformResponse,
  buildGetParameterValues,
  buildGetParameterNames,
  buildSetParameterValues,
  buildReboot,
  buildFault,
  buildEmptyResponse,
};
