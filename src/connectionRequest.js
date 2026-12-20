'use strict';

const DigestClient = require('digest-fetch').default;

function parseBasicAuthHeader(header) {
  if (!header || !/^Basic\s+/i.test(header)) return null;
  const decoded = Buffer.from(header.replace(/^Basic\s+/i, '').trim(), 'base64').toString('utf8');
  const index = decoded.indexOf(':');
  if (index < 0) return null;
  return { username: decoded.slice(0, index), password: decoded.slice(index + 1) };
}

/**
 * Sends a TR-069 Connection Request (HTTP GET) to the device.
 * Returns { ok, status, error } without throwing, so callers can keep the task PENDING on failure.
 */
async function sendConnectionRequest({ url, username, password, timeoutMs = 4000, logger }) {
  if (!url) return { ok: false, status: null, error: 'ConnectionRequestURL is empty' };

  let parsedUrl;
  try {
    parsedUrl = new URL(url);
  } catch {
    return { ok: false, status: null, error: 'Invalid ConnectionRequestURL' };
  }
  if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
    return { ok: false, status: null, error: 'Unsupported ConnectionRequestURL protocol' };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let response;
    if (username) {
      const client = new DigestClient(username, password || '');
      response = await client.fetch(url, { method: 'GET', signal: controller.signal });
    } else {
      response = await fetch(url, { method: 'GET', signal: controller.signal });
    }
    if (response && response.body && typeof response.body.cancel === 'function') {
      await response.body.cancel().catch(() => {});
    }
    if (response.ok) {
      return { ok: true, status: response.status, error: null };
    }
    return { ok: false, status: response.status, error: `HTTP ${response.status}` };
  } catch (error) {
    const aborted = error && (error.name === 'AbortError' || /aborted/i.test(error.message || ''));
    if (logger) {
      logger.debug(`Connection Request failed for ${url}: ${aborted ? 'timeout' : error.message}`);
    }
    return { ok: false, status: null, error: aborted ? 'Connection Request timeout' : error.message };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Tries credential candidates in order until one is accepted.
 * Only an authentication failure (HTTP 401) moves on to the next candidate;
 * timeouts/network errors stop immediately because the device is unreachable.
 */
async function sendConnectionRequestWithFallback({ url, candidates, timeoutMs = 4000, logger }) {
  const list = candidates && candidates.length
    ? candidates
    : [{ username: '', password: '', source: 'no-auth' }];
  let last = { ok: false, status: null, error: 'No credentials to try' };
  for (const candidate of list) {
    const result = await sendConnectionRequest({
      url,
      username: candidate.username,
      password: candidate.password,
      timeoutMs,
      logger,
    });
    if (result.ok) return { ...result, credential: candidate };
    last = result;
    if (result.status !== 401) break;
  }
  return { ...last, credential: null };
}

module.exports = { sendConnectionRequest, sendConnectionRequestWithFallback, parseBasicAuthHeader };
