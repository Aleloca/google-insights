import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createClient, GoogleApiError } from '../src/google.js';
import { inspect } from 'node:util';

const key = {
  name: 'k', clientEmail: 'sa@p.iam.gserviceaccount.com', projectId: 'p-1',
};
Object.defineProperty(key, 'credentials', {
  value: { private_key: '-----BEGIN PRIVATE KEY-----\nFAKE\n-----END PRIVATE KEY-----\n' },
  enumerable: false,
});
const resp = (status, body) => ({
  ok: status >= 200 && status < 300, status,
  text: async () => (body === undefined ? '' : JSON.stringify(body)),
});
const mk = (fetch) => createClient(key, { fetch, getToken: async () => 'tok' });

test('sends bearer token and parses json', async () => {
  const c = mk(async (url, init) => {
    assert.equal(init.headers.Authorization, 'Bearer tok');
    assert.equal(url, 'https://x.test/a?q=1');
    return resp(200, { ok: 1 });
  });
  assert.deepEqual(await c.get('https://x.test/a', { q: 1 }), { ok: 1 });
});

test('del on 204 resolves', async () => {
  const c = mk(async () => resp(204));
  assert.deepEqual(await c.del('https://x.test/a'), {});
});

test('maps SERVICE_DISABLED', async () => {
  const c = mk(async () => resp(403, { error: { status: 'PERMISSION_DENIED', details: [{ reason: 'SERVICE_DISABLED', metadata: { service: 'tagmanager.googleapis.com', consumer: 'projects/123' } }] } }));
  await assert.rejects(c.get('https://x.test/a'), (e) => {
    assert.ok(e instanceof GoogleApiError);
    assert.equal(e.reason, 'SERVICE_DISABLED');
    assert.equal(e.api, 'tagmanager.googleapis.com');
    assert.ok(e.hint.includes('https://console.developers.google.com/apis/api/tagmanager.googleapis.com/overview?project=' + key.projectId));
    return true;
  });
});

test('maps permission denied with the email to add', async () => {
  const c = mk(async () => resp(403, { error: { status: 'PERMISSION_DENIED', message: 'no' } }));
  await assert.rejects(c.get('https://x.test/a'), (e) => {
    assert.equal(e.reason, 'PERMISSION_DENIED');
    assert.ok(e.hint.includes(key.clientEmail));
    return true;
  });
});

test('error never contains the private key', async () => {
  const c = mk(async () => resp(404, { error: { message: 'nf' } }));
  await assert.rejects(c.get('https://x.test/a'), (e) => {
    assert.equal(e.reason, 'NOT_FOUND');
    assert.ok(!(String(e) + JSON.stringify(e)).includes('PRIVATE KEY'));
    return true;
  });
});

test('legacy accessNotConfigured maps to SERVICE_DISABLED with api from message', async () => {
  const c = mk(async () => resp(403, { error: { code: 403, errors: [{ reason: 'accessNotConfigured' }], message: 'Google Analytics Data API has not been used in project 123 before or it is disabled. Enable it by visiting https://console.developers.google.com/apis/api/analyticsdata.googleapis.com/overview?project=123' } }));
  await assert.rejects(c.get('https://x.test/a'), (e) => {
    assert.equal(e.reason, 'SERVICE_DISABLED');
    assert.equal(e.api, 'analyticsdata.googleapis.com');
    assert.ok(e.hint.includes('analyticsdata.googleapis.com'));
    return true;
  });
});

test('rate limit errors map to RATE_LIMITED', async () => {
  for (const [status, body] of [
    [403, { error: { errors: [{ reason: 'rateLimitExceeded' }], message: 'x' } }],
    [403, { error: { errors: [{ reason: 'userRateLimitExceeded' }] } }],
    [403, { error: { errors: [{ reason: 'quotaExceeded' }] } }],
    [429, { error: { status: 'RESOURCE_EXHAUSTED', message: 'x' } }],
  ]) {
    const c = mk(async () => resp(status, body));
    await assert.rejects(c.get('https://x.test/a'), (e) => {
      assert.equal(e.reason, 'RATE_LIMITED');
      assert.match(e.hint, /retry later/i);
      return true;
    });
  }
});

test('hint has no literal undefined when projectId/api missing', async () => {
  const k = { name: 'k', clientEmail: 'sa@x', projectId: undefined };
  const c = createClient(k, { getToken: async () => 't', fetch: async () => resp(403, { error: { details: [{ reason: 'SERVICE_DISABLED', metadata: {} }] } }) });
  await assert.rejects(c.get('https://x.test/a'), (e) => {
    assert.equal(e.reason, 'SERVICE_DISABLED');
    assert.ok(!String(e.hint).includes('undefined'));
    return true;
  });
});

test('client never exposes private key via stringify or inspect', () => {
  const c = mk(async () => resp(200, {}));
  assert.ok(!JSON.stringify(c).includes('PRIVATE KEY'));
  assert.ok(!inspect(c, { depth: 5 }).includes('PRIVATE KEY'));
});
