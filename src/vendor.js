'use strict';

const WAN_PREFIX = 'InternetGatewayDevice.WANDevice.1';

const OPTICAL_PROFILES = {
  ZTE: {
    vendor: 'ZTE',
    rx: `${WAN_PREFIX}.X_ZTE-COM_WANPONInterfaceConfig.RXPower`,
    tx: `${WAN_PREFIX}.X_ZTE-COM_WANPONInterfaceConfig.TXPower`,
  },
  Huawei: {
    vendor: 'Huawei',
    rx: `${WAN_PREFIX}.X_GponInterafceConfig.RXPower`,
    tx: `${WAN_PREFIX}.X_GponInterafceConfig.TXPower`,
  },
  FiberHome: {
    vendor: 'FiberHome',
    rx: `${WAN_PREFIX}.X_CT-COM_EponInterfaceConfig.RXPower`,
    tx: `${WAN_PREFIX}.X_CT-COM_EponInterfaceConfig.TXPower`,
  },
  CMCC: {
    vendor: 'CMCC',
    rx: `${WAN_PREFIX}.X_CMCC_EponInterfaceConfig.RXPower`,
    tx: `${WAN_PREFIX}.X_CMCC_EponInterfaceConfig.TXPower`,
  },
};

const WLAN_PREFIX = 'InternetGatewayDevice.LANDevice.1.WLANConfiguration.1';

const WLAN_PATHS = {
  enable: `${WLAN_PREFIX}.Enable`,
  ssid: `${WLAN_PREFIX}.SSID`,
  password: `${WLAN_PREFIX}.PreSharedKey.1.PreSharedKey`,
  passwordAlt: `${WLAN_PREFIX}.PreSharedKey.1.KeyPassphrase`,
  channel: `${WLAN_PREFIX}.Channel`,
};

function detectVendor(manufacturer, productClass) {
  const maker = String(manufacturer || '').toLowerCase();
  const model = String(productClass || '').toLowerCase();

  if (/zte|f609|f660|f670/.test(maker)) return 'ZTE';
  if (/huawei|hg8245|hg8145|hg8546/.test(maker)) return 'Huawei';
  if (/fiberhome|cmdc|an5506/.test(maker)) return 'FiberHome';
  if (/cmcc|china mobile/.test(maker)) return 'CMCC';

  if (/zte|f609|f660|f670/.test(model)) return 'ZTE';
  if (/huawei|hg8245|hg8145|hg8546/.test(model)) return 'Huawei';
  if (/fiberhome|cmdc|an5506|xpon/.test(model)) return 'FiberHome';
  if (/cmcc|china mobile/.test(model)) return 'CMCC';

  return 'Generic';
}

function getOpticalPaths(deviceOrVendor) {
  const vendor = typeof deviceOrVendor === 'string'
    ? deviceOrVendor
    : detectVendor(deviceOrVendor && deviceOrVendor.manufacturer, deviceOrVendor && deviceOrVendor.product_class);
  // "Generic" falls back to the CMCC/umum profile from the specification.
  return { ...(OPTICAL_PROFILES[vendor] || OPTICAL_PROFILES.CMCC) };
}

function round2(value) {
  return Math.round(value * 100) / 100;
}

/**
 * Normalises vendor optical readings to dBm.
 * - Already dBm (negative or small positive values, e.g. -20.45 / 2.5) -> kept as-is.
 * - 0.001 dBm scale (large negative integers, e.g. -20450) -> divided by 1000.
 * - 0.1 uW raw integers (SFF-8472 DDM, e.g. TX 15240 -> 1.83 dBm, RX 19 -> -27.21 dBm)
 *   -> 10 * log10(value / 10000).
 * RX power can never be a positive dBm value, so positive RX values are always treated as 0.1 uW.
 */
function normalizeOpticalValue(raw, kind) {
  if (raw === null || raw === undefined) return null;
  const text = String(raw).trim();
  if (!text || text === '-' || /^(n\/a|na|none|null)$/i.test(text)) return null;

  if (/uw/i.test(text)) {
    const uw = parseFloat(text);
    return Number.isFinite(uw) && uw > 0 ? round2(10 * Math.log10(uw / 1000)) : null;
  }
  if (/mw/i.test(text) && !/dbm/i.test(text)) {
    const mw = parseFloat(text);
    return Number.isFinite(mw) && mw > 0 ? round2(10 * Math.log10(mw)) : null;
  }

  const num = parseFloat(text.replace(/dbm/i, '').trim());
  if (!Number.isFinite(num)) return null;
  if (num === 0) return 0;
  if (num < 0) return round2(num <= -1000 ? num / 1000 : num);
  if (kind === 'rx') return round2(10 * Math.log10(num / 10000));
  if (num >= 100) return round2(10 * Math.log10(num / 10000));
  if (kind === 'tx' && num > 10) return round2(10 * Math.log10(num / 10000));
  return round2(num);
}

function pickBest(candidates, scoreFn) {
  if (!candidates.length) return null;
  let best = candidates[0];
  let bestScore = scoreFn(best);
  for (const candidate of candidates.slice(1)) {
    const score = scoreFn(candidate);
    if (score > bestScore) {
      best = candidate;
      bestScore = score;
    }
  }
  return best;
}

function uniqueNames(names) {
  return Array.from(new Set((names || []).filter((name) => typeof name === 'string' && name)));
}

/**
 * Finds the actual optical power parameter paths from a device's full parameter list,
 * independent of vendor naming (RXPower, RxPower, RX_Power, OpticalRxPower, ...).
 */
function discoverOpticalPathsFromNames(names = []) {
  const list = uniqueNames(names);
  const rxMatches = list.filter((name) => /(^|\.)(rxpower|rx_power|rxopticalpower|opticalrxpower)$/i.test(name));
  const txMatches = list.filter((name) => /(^|\.)(txpower|tx_power|txopticalpower|opticaltxpower)$/i.test(name));
  const score = (name) => {
    let value = 0;
    if (/WANDevice/i.test(name)) value += 2;
    if (/(PON|GPON|EPON|Optical)/i.test(name)) value += 2;
    if (/InterfaceConfig/i.test(name)) value += 1;
    if (/WANConnectionDevice/i.test(name)) value -= 1;
    return value;
  };
  return {
    rx: pickBest(rxMatches, score),
    tx: pickBest(txMatches, score),
    rxCandidates: rxMatches,
    txCandidates: txMatches,
  };
}

function parseWlanEnabled(value) {
  if (value === undefined || value === null || value === '') return null;
  const text = String(value).trim().toLowerCase();
  if (text === '1' || text === 'true') return true;
  if (text === '0' || text === 'false') return false;
  return null;
}

function detectWlanBand(index, restValues = {}) {
  const rfBand = restValues['x_ct-com_rfband'];
  if (rfBand !== undefined && rfBand !== null && String(rfBand).trim() !== '') {
    const n = Number(rfBand);
    if (n === 0) return '2.4 GHz';
    if (n === 1) return '5 GHz';
  }
  for (const [key, value] of Object.entries(restValues)) {
    if ((key === 'band' || key.endsWith('_rfband') || key.endsWith('.band')) && value !== undefined && value !== null && String(value).trim() !== '') {
      const n = Number(value);
      if (n === 0) return '2.4 GHz';
      if (n === 1) return '5 GHz';
    }
  }
  const standard = String(restValues['standard'] || '').toLowerCase();
  if (standard) {
    if (/(^|[,\s])(a|ac|ax)([,\s]|$)/.test(standard)) return '5 GHz';
    if (/(^|[,\s])(b|g|n)([,\s]|$)/.test(standard)) return '2.4 GHz';
  }
  const ssid = String(restValues['ssid'] || '');
  if (/5g/i.test(ssid)) return '5 GHz';
  if (/2\.?4g/i.test(ssid)) return '2.4 GHz';
  if (String(index) === '1') return '2.4 GHz';
  if (String(index) === '5') return '5 GHz';
  return `Band ${index}`;
}

function discoverWlanInstancesFromNames(names = [], values = {}) {
  const list = uniqueNames(names);
  const wlanRegex = /^(.*?\.WLANConfiguration\.(\d+))\.(.+)$/i;
  const groups = new Map();
  for (const name of list) {
    const match = wlanRegex.exec(name);
    if (!match) continue;
    const prefix = match[1];
    if (!groups.has(prefix)) {
      groups.set(prefix, { prefix, index: match[2], rest: new Map(), restValues: {} });
    }
    const group = groups.get(prefix);
    const rest = match[3];
    group.rest.set(rest.toLowerCase(), name);
    if (values && values[name] !== undefined) group.restValues[rest.toLowerCase()] = values[name];
  }

  if (!groups.size) {
    const tr181 = {
      ssid: list.find((name) => /^Device\.WiFi\.SSID\.\d+\.SSID$/i.test(name)) || null,
      password: list.find((name) => /^Device\.WiFi\.AccessPoint\.\d+\.Security\.(KeyPassphrase|PreSharedKey)$/i.test(name)) || null,
      enable: list.find((name) => /^Device\.WiFi\.(Radio|SSID)\.\d+\.Enable$/i.test(name)) || null,
      channel: list.find((name) => /^Device\.WiFi\.Radio\.\d+\.Channel$/i.test(name)) || null,
    };
    if (!tr181.ssid && !tr181.password && !tr181.enable && !tr181.channel) return [];
    const current = {
      enable: tr181.enable && values[tr181.enable] !== undefined ? values[tr181.enable] : null,
      ssid: tr181.ssid && values[tr181.ssid] !== undefined ? values[tr181.ssid] : null,
      password: tr181.password && values[tr181.password] !== undefined ? values[tr181.password] : null,
      channel: tr181.channel && values[tr181.channel] !== undefined ? values[tr181.channel] : null,
    };
    return [{
      index: '1',
      prefix: null,
      band: 'WiFi',
      paths: tr181,
      current,
      enabled: parseWlanEnabled(current.enable),
    }];
  }

  const instances = Array.from(groups.values()).map((group) => {
    const lookup = (rest) => group.rest.get(rest.toLowerCase()) || null;
    let password = lookup('PreSharedKey.1.PreSharedKey')
      || lookup('PreSharedKey.1.KeyPassphrase')
      || lookup('KeyPassphrase')
      || null;
    if (!password) {
      for (const [restLower, fullName] of group.rest.entries()) {
        if (restLower.includes('presharedkey') || restLower.includes('keypassphrase')) {
          password = fullName;
          break;
        }
      }
    }
    const paths = {
      enable: lookup('Enable'),
      ssid: lookup('SSID'),
      password,
      channel: lookup('Channel'),
    };
    const current = {
      enable: paths.enable && values[paths.enable] !== undefined ? values[paths.enable] : null,
      ssid: paths.ssid && values[paths.ssid] !== undefined ? values[paths.ssid] : null,
      password: paths.password && values[paths.password] !== undefined ? values[paths.password] : null,
      channel: paths.channel && values[paths.channel] !== undefined ? values[paths.channel] : null,
    };
    return {
      index: group.index,
      prefix: group.prefix,
      band: detectWlanBand(group.index, group.restValues),
      paths,
      current,
      enabled: parseWlanEnabled(current.enable),
    };
  }).filter((instance) => instance.paths.ssid || instance.paths.enable);

  const bandOrder = (band) => (band === '2.4 GHz' ? 0 : band === '5 GHz' ? 1 : 2);
  return instances.sort((a, b) => {
    const diff = bandOrder(a.band) - bandOrder(b.band);
    if (diff !== 0) return diff;
    return Number(a.index) - Number(b.index);
  });
}

function discoverWlanPathsFromNames(names = []) {
  const instances = discoverWlanInstancesFromNames(names);
  if (!instances.length) return {};
  const chosen = instances.find((instance) => instance.index === '1') || instances[0];
  return {
    prefix: chosen.prefix,
    enable: chosen.paths.enable,
    ssid: chosen.paths.ssid,
    password: chosen.paths.password,
    channel: chosen.paths.channel,
  };
}

function resolveWlanInstances(device, parameters = []) {
  const names = (parameters || []).map((param) => param.name);
  const values = Object.fromEntries((parameters || []).map((param) => [param.name, param.value]));
  const instances = discoverWlanInstancesFromNames(names, values);
  if (instances.length) return instances;
  const paths = {
    enable: (device && device.wlan_enable_path) || WLAN_PATHS.enable,
    ssid: (device && device.wlan_ssid_path) || WLAN_PATHS.ssid,
    password: (device && device.wlan_password_path) || WLAN_PATHS.password,
    channel: (device && device.wlan_channel_path) || WLAN_PATHS.channel,
  };
  return [{
    index: '1',
    prefix: WLAN_PREFIX,
    band: '2.4 GHz',
    paths,
    current: {
      enable: null,
      ssid: (device && device.ssid) || null,
      password: null,
      channel: null,
    },
    enabled: null,
  }];
}

function discoverWanIpPathFromNames(names = []) {
  const list = uniqueNames(names).filter((name) => /ExternalIPAddress$/i.test(name));
  if (!list.length) {
    const tr181 = uniqueNames(names).find((name) => /^Device\.IP\.Interface\.\d+\.IPv4Address\.\d+\.IPAddress$/i.test(name));
    return tr181 || null;
  }
  const score = (name) => {
    let value = 0;
    if (/WANPPPConnection/i.test(name)) value += 2;
    if (/WANIPConnection/i.test(name)) value += 1;
    if (/WANConnectionDevice\.1\./i.test(name)) value += 1;
    return value;
  };
  return pickBest(list, score);
}

function discoverDevicePaths(names = []) {
  const optical = discoverOpticalPathsFromNames(names);
  const wlan = discoverWlanPathsFromNames(names);
  const wanIp = discoverWanIpPathFromNames(names);
  return {
    optical: { rx: optical.rx, tx: optical.tx },
    wlan: {
      enable: wlan.enable || null,
      ssid: wlan.ssid || null,
      password: wlan.password || null,
      channel: wlan.channel || null,
    },
    wanIp,
  };
}

function resolveDevicePaths(device, names = []) {
  const discovered = discoverDevicePaths(names);
  const fallbackOptical = getOpticalPaths(device || {});
  return {
    optical: {
      rx: discovered.optical.rx || (device && device.rx_power_path) || fallbackOptical.rx,
      tx: discovered.optical.tx || (device && device.tx_power_path) || fallbackOptical.tx,
    },
    wlan: {
      enable: discovered.wlan.enable || (device && device.wlan_enable_path) || WLAN_PATHS.enable,
      ssid: discovered.wlan.ssid || (device && device.wlan_ssid_path) || WLAN_PATHS.ssid,
      password: discovered.wlan.password || (device && device.wlan_password_path) || WLAN_PATHS.password,
      channel: discovered.wlan.channel || (device && device.wlan_channel_path) || WLAN_PATHS.channel,
    },
    wanIp: discovered.wanIp || (device && device.wan_ip_path) || null,
  };
}

function findOpticalValues(values = {}) {
  const discovered = discoverOpticalPathsFromNames(Object.keys(values));
  return {
    rxPath: discovered.rx,
    txPath: discovered.tx,
    rxRaw: discovered.rx ? values[discovered.rx] : undefined,
    txRaw: discovered.tx ? values[discovered.tx] : undefined,
  };
}

const OPTICAL_CANDIDATE_PAIRS = {
  ZTE: [
    [`${WAN_PREFIX}.X_ZTE-COM_WANPONInterfaceConfig.RXPower`, `${WAN_PREFIX}.X_ZTE-COM_WANPONInterfaceConfig.TXPower`],
    [`${WAN_PREFIX}.X_ZTE-COM_GponInterfaceConfig.RXPower`, `${WAN_PREFIX}.X_ZTE-COM_GponInterfaceConfig.TXPower`],
    [`${WAN_PREFIX}.X_ZTE-COM_GPONInterfaceConfig.RXPower`, `${WAN_PREFIX}.X_ZTE-COM_GPONInterfaceConfig.TXPower`],
    [`${WAN_PREFIX}.X_ZTE-COM_WANPONInterfaceConfig.RxPower`, `${WAN_PREFIX}.X_ZTE-COM_WANPONInterfaceConfig.TxPower`],
    [`${WAN_PREFIX}.X_ZTE-COM_GponInterfaceConfig.RxPower`, `${WAN_PREFIX}.X_ZTE-COM_GponInterfaceConfig.TxPower`],
  ],
  Huawei: [
    [`${WAN_PREFIX}.X_GponInterafceConfig.RXPower`, `${WAN_PREFIX}.X_GponInterafceConfig.TXPower`],
    [`${WAN_PREFIX}.X_GponInterfaceConfig.RXPower`, `${WAN_PREFIX}.X_GponInterfaceConfig.TXPower`],
    [`${WAN_PREFIX}.X_GponInterafceConfig.RxPower`, `${WAN_PREFIX}.X_GponInterafceConfig.TxPower`],
    [`${WAN_PREFIX}.X_GponInterfaceConfig.RxPower`, `${WAN_PREFIX}.X_GponInterfaceConfig.TxPower`],
  ],
  FiberHome: [
    [`${WAN_PREFIX}.X_CT-COM_EponInterfaceConfig.RXPower`, `${WAN_PREFIX}.X_CT-COM_EponInterfaceConfig.TXPower`],
    [`${WAN_PREFIX}.X_CT-COM_GponInterfaceConfig.RXPower`, `${WAN_PREFIX}.X_CT-COM_GponInterfaceConfig.TXPower`],
    [`${WAN_PREFIX}.X_CT-COM_WANPONInterfaceConfig.RXPower`, `${WAN_PREFIX}.X_CT-COM_WANPONInterfaceConfig.TXPower`],
  ],
  Generic: [
    [`${WAN_PREFIX}.X_CT-COM_GponInterfaceConfig.RXPower`, `${WAN_PREFIX}.X_CT-COM_GponInterfaceConfig.TXPower`],
    [`${WAN_PREFIX}.X_CT-COM_EponInterfaceConfig.RXPower`, `${WAN_PREFIX}.X_CT-COM_EponInterfaceConfig.TXPower`],
  ],
  CMCC: [
    [`${WAN_PREFIX}.X_CMCC_EponInterfaceConfig.RXPower`, `${WAN_PREFIX}.X_CMCC_EponInterfaceConfig.TXPower`],
    [`${WAN_PREFIX}.X_CMCC_GponInterfaceConfig.RXPower`, `${WAN_PREFIX}.X_CMCC_GponInterfaceConfig.TXPower`],
    [`${WAN_PREFIX}.X_CMCC_WANPONInterfaceConfig.RXPower`, `${WAN_PREFIX}.X_CMCC_WANPONInterfaceConfig.TXPower`],
  ],
};

const TR181_OPTICAL_PAIRS = [
  ['Device.Optical.Interface.1.RxPower', 'Device.Optical.Interface.1.TxPower'],
  ['Device.Optical.Interface.1.RXPower', 'Device.Optical.Interface.1.TXPower'],
];

function getOpticalCandidatePairs(deviceOrVendor) {
  const detected = typeof deviceOrVendor === 'string'
    ? deviceOrVendor
    : detectVendor(deviceOrVendor && deviceOrVendor.manufacturer, deviceOrVendor && deviceOrVendor.product_class);
  const order = [detected, 'ZTE', 'Huawei', 'FiberHome', 'CMCC', 'Generic'].filter((v, i, arr) => arr.indexOf(v) === i);
  // Generic is always appended last as a catch-all for CT-COM/unknown firmware.
  const pairs = [];
  const seen = new Set();
  const add = (pair) => {
    const key = `${pair[0]}|${pair[1]}`;
    if (seen.has(key)) return;
    seen.add(key);
    pairs.push({ rx: pair[0], tx: pair[1] });
  };
  for (const vendorName of order) {
    for (const pair of OPTICAL_CANDIDATE_PAIRS[vendorName] || []) add(pair);
  }
  for (const pair of TR181_OPTICAL_PAIRS) add(pair);
  return pairs;
}

function getOpticalCandidatePaths(deviceOrVendor) {
  const pairs = getOpticalCandidatePairs(deviceOrVendor);
  const paths = [];
  const seen = new Set();
  for (const pair of pairs) {
    for (const path of [pair.rx, pair.tx]) {
      if (!seen.has(path)) {
        seen.add(path);
        paths.push(path);
      }
    }
  }
  return paths;
}

function getDiscoveryCandidatePaths(device) {
  const paths = [];
  const seen = new Set();
  const add = (name) => {
    if (name && !seen.has(name)) {
      seen.add(name);
      paths.push(name);
    }
  };
  for (const path of getOpticalCandidatePaths(device)) add(path);
  for (const name of [
    `${WLAN_PREFIX}.Enable`,
    `${WLAN_PREFIX}.SSID`,
    WLAN_PATHS.password,
    WLAN_PATHS.passwordAlt,
    `${WLAN_PREFIX}.KeyPassphrase`,
    `${WLAN_PREFIX}.Channel`,
    'Device.WiFi.SSID.1.SSID',
    'Device.WiFi.AccessPoint.1.Security.KeyPassphrase',
    'Device.WiFi.AccessPoint.1.Security.PreSharedKey',
    'Device.WiFi.Radio.1.Enable',
    'Device.WiFi.Radio.1.Channel',
    `${WAN_PREFIX}.WANConnectionDevice.1.WANPPPConnection.1.ExternalIPAddress`,
    `${WAN_PREFIX}.WANConnectionDevice.1.WANIPConnection.1.ExternalIPAddress`,
    'Device.IP.Interface.1.IPv4Address.1.IPAddress',
    'InternetGatewayDevice.DeviceInfo.UpTime',
    'InternetGatewayDevice.DeviceInfo.SoftwareVersion',
  ]) add(name);
  return paths;
}

function parseBoolean(value) {
  if (typeof value === 'boolean') return value;
  if (value === 1 || value === '1' || value === 'true') return true;
  if (value === 0 || value === '0' || value === 'false') return false;
  return undefined;
}

function validateWlanPayload(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return 'Body must be a JSON object';
  }
  const { ssid, password, enable, channel } = body;
  if (ssid === undefined && password === undefined && enable === undefined && channel === undefined) {
    return 'At least one of ssid, password, enable or channel is required';
  }
  if (ssid !== undefined) {
    if (typeof ssid !== 'string' || ssid.length < 1 || ssid.length > 32) {
      return 'ssid must be a string of 1-32 characters';
    }
  }
  if (password !== undefined) {
    if (typeof password !== 'string' || password.length < 1 || password.length > 63) {
      return 'password must be a string of 1-63 characters';
    }
  }
  if (enable !== undefined && parseBoolean(enable) === undefined) {
    return 'enable must be a boolean';
  }
  if (channel !== undefined) {
    if (!Number.isInteger(channel) || channel < 0 || channel > 196) {
      return 'channel must be an integer between 0 and 196';
    }
  }
  return null;
}

function buildWlanParameters(body, paths = WLAN_PATHS) {
  const target = {
    enable: (paths && paths.enable) || WLAN_PATHS.enable,
    ssid: (paths && paths.ssid) || WLAN_PATHS.ssid,
    password: (paths && paths.password) || WLAN_PATHS.password,
    channel: (paths && paths.channel) || WLAN_PATHS.channel,
  };
  const parameters = [];
  if (body.enable !== undefined) {
    parameters.push({
      name: target.enable,
      value: parseBoolean(body.enable) ? '1' : '0',
      type: 'xsd:boolean',
    });
  }
  if (body.ssid !== undefined) {
    parameters.push({ name: target.ssid, value: body.ssid, type: 'xsd:string' });
  }
  if (body.password !== undefined) {
    parameters.push({
      name: body.password_path || target.password,
      value: body.password,
      type: 'xsd:string',
    });
  }
  if (body.channel !== undefined) {
    parameters.push({
      name: target.channel,
      value: String(body.channel),
      type: 'xsd:unsignedInt',
    });
  }
  return parameters;
}

module.exports = {
  OPTICAL_PROFILES,
  WLAN_PATHS,
  detectVendor,
  getOpticalPaths,
  normalizeOpticalValue,
  parseBoolean,
  validateWlanPayload,
  buildWlanParameters,
  discoverOpticalPathsFromNames,
  discoverWlanPathsFromNames,
  discoverWlanInstancesFromNames,
  resolveWlanInstances,
  detectWlanBand,
  parseWlanEnabled,
  discoverWanIpPathFromNames,
  discoverDevicePaths,
  resolveDevicePaths,
  findOpticalValues,
  getOpticalCandidatePairs,
  getOpticalCandidatePaths,
  getDiscoveryCandidatePaths,
};
