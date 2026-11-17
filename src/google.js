import { JWT } from 'google-auth-library';

export const SCOPES = [
  'https://www.googleapis.com/auth/webmasters',
  'https://www.googleapis.com/auth/analytics.edit',
  'https://www.googleapis.com/auth/analytics.readonly',
  'https://www.googleapis.com/auth/tagmanager.edit.containers',
  'https://www.googleapis.com/auth/tagmanager.edit.containerversions',
  'https://www.googleapis.com/auth/tagmanager.publish',
];

export class GoogleApiError extends Error {
  constructor(message, { status, reason, api, hint } = {}) {
    super(message);
    this.name = 'GoogleApiError';
    this.status = status;
    this.reason = reason;
    this.api = api;
    this.hint = hint;
  }
}

function defaultGetToken(key) {
  const jwt = new JWT({
    email: key.clientEmail,
    key: key.credentials.private_key,
    scopes: SCOPES,
  });
  return async () => {
    const res = await jwt.getAccessToken();
    return typeof res === 'string' ? res : res.token;
  };
}

function toError(key, status, text) {
  let body = {};
  try { body = JSON.parse(text); } catch { /* non-JSON body */ }
  const err = body.error || {};
  const details = Array.isArray(err.details) ? err.details : [];
  const reasons = [
    ...details.map((d) => d.reason),
    ...(Array.isArray(err.errors) ? err.errors.map((e) => e.reason) : []),
  ].filter(Boolean);
  const text2 = err.message || '';
  const message = `Google API ${status}: ${text2 || 'request failed'}`;
  const RATE = ['rateLimitExceeded', 'userRateLimitExceeded', 'quotaExceeded', 'RESOURCE_EXHAUSTED'];
  if (reasons.includes('SERVICE_DISABLED') || reasons.includes('accessNotConfigured')) {
    const meta = details.find((d) => d.reason === 'SERVICE_DISABLED')?.metadata;
    const api = meta?.service || text2.match(/[\w-]+\.googleapis\.com/)?.[0];
    const where = api && key.projectId
      ? ` at https://console.developers.google.com/apis/api/${api}/overview?project=${key.projectId}`
      : api ? ` (${api}) in the Google Cloud console` : ' in the Google Cloud console';
    return new GoogleApiError(message, { status, reason: 'SERVICE_DISABLED', api, hint: `Enable the API${where}` });
  }
  if (reasons.some((r) => RATE.includes(r)) || err.status === 'RESOURCE_EXHAUSTED' || status === 429) {
    return new GoogleApiError(message, { status, reason: 'RATE_LIMITED', hint: 'Rate or quota limit reached; retry later.' });
  }
  if (status === 403 || err.status === 'PERMISSION_DENIED') {
    return new GoogleApiError(message, {
      status, reason: 'PERMISSION_DENIED',
      hint: `Add ${key.clientEmail} as a user on the property/site/container.`,
    });
  }
  if (status === 404) {
    return new GoogleApiError(message, { status, reason: 'NOT_FOUND', hint: 'Check the id/URL; the resource may not exist or is not shared with this key.' });
  }
  return new GoogleApiError(message, { status, reason: 'OTHER' });
}

export function createClient(key, { fetch = globalThis.fetch, getToken } = {}) {
  const token = getToken || defaultGetToken(key);
  async function request(method, url, body, query) {
    let u = url;
    if (query && Object.keys(query).length) {
      const qs = new URLSearchParams();
      for (const [k, v] of Object.entries(query)) {
        if (v === undefined || v === null) continue;
        if (Array.isArray(v)) v.forEach((x) => qs.append(k, String(x)));
        else qs.append(k, String(v));
      }
      u += (u.includes('?') ? '&' : '?') + qs.toString();
    }
    const headers = { Authorization: `Bearer ${await token()}` };
    const init = { method, headers };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    const res = await fetch(u, init);
    const text = await res.text();
    if (!res.ok) throw toError(key, res.status, text);
    if (!text) return {};
    try { return JSON.parse(text); } catch { return {}; }
  }
  return {
    name: key.name,
    clientEmail: key.clientEmail,
    projectId: key.projectId,
    get: (url, query) => request('GET', url, undefined, query),
    post: (url, body, query) => request('POST', url, body, query),
    put: (url, body) => request('PUT', url, body),
    patch: (url, body) => request('PATCH', url, body),
    del: (url) => request('DELETE', url),
  };
}
