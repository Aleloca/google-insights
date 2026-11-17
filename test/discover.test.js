import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeDomain, discover, resolve } from '../src/discover.js';
import { GoogleApiError } from '../src/google.js';

const GSC = 'https://www.googleapis.com/webmasters/v3/sites';
const GA = 'https://analyticsadmin.googleapis.com/v1beta/accountSummaries';
const GTM = 'https://tagmanager.googleapis.com/tagmanager/v2/accounts';

function fake(name, routes) {
  return {
    name, clientEmail: `${name}@p.iam.gserviceaccount.com`,
    async get(url, query) {
      const r = routes[url];
      if (r === undefined) return {};
      if (typeof r === 'function') return r(query);
      if (r instanceof Error) throw r;
      return r;
    },
  };
}

const full = (name = 'a') => fake(name, {
  [GSC]: { siteEntry: [
    { siteUrl: 'https://example.com/', permissionLevel: 'siteOwner' },
    { siteUrl: 'sc-domain:example.com', permissionLevel: 'siteFullUser' },
  ] },
  [GA]: { accountSummaries: [{ account: 'accounts/9', propertySummaries: [{ property: 'properties/123', displayName: 'MV' }] }] },
  'https://analyticsadmin.googleapis.com/v1beta/properties/123/dataStreams': {
    dataStreams: [
      { name: 'properties/123/dataStreams/1', webStreamData: { defaultUri: 'https://www.example.com', measurementId: 'G-ABC' } },
      { name: 'properties/123/dataStreams/2', type: 'IOS_APP_DATA_STREAM' },
    ],
  },
  [GTM]: { account: [{ path: 'accounts/1' }] },
  'https://tagmanager.googleapis.com/tagmanager/v2/accounts/1/containers': {
    container: [{ path: 'accounts/1/containers/2', name: 'Other', publicId: 'GTM-X', domainName: ['example.com'] }],
  },
});

test('normalizeDomain', () => {
  for (const i of ['https://www.Example.com/', 'sc-domain:example.com', 'example.com:443/x', 'HTTP://example.com:8080?q=1']) {
    assert.equal(normalizeDomain(i), 'example.com');
  }
});

test('prefers sc-domain over url prefix', async () => {
  const idx = await discover([full()]);
  const r = resolve(idx, 'https://www.Example.com/');
  assert.equal(r.matches.length, 1);
  assert.equal(r.matches[0].gscSite, 'sc-domain:example.com');
  assert.equal(r.ambiguous, false);
  assert.equal(r.seen, undefined);
});

test('matches ga4 by stream defaultUri and gtm by domainName or name', async () => {
  const idx = await discover([full()]);
  assert.deepEqual(idx.keys[0].ga4.properties[0].streams, [
    { name: 'properties/123/dataStreams/1', defaultUri: 'https://www.example.com', measurementId: 'G-ABC' },
  ]);
  const m = resolve(idx, 'example.com').matches[0];
  assert.equal(m.ga4Property, 'properties/123');
  assert.equal(m.ga4Stream.measurementId, 'G-ABC');
  assert.equal(m.gtmContainer.path, 'accounts/1/containers/2');
  const byName = fake('b', {
    [GTM]: { account: [{ path: 'accounts/1' }] },
    'https://tagmanager.googleapis.com/tagmanager/v2/accounts/1/containers': { container: [{ path: 'accounts/1/containers/3', name: 'example' }] },
  });
  const r = resolve(await discover([byName]), 'example.com');
  assert.equal(r.matches[0].gtmContainer.path, 'accounts/1/containers/3');
});

test('one service failing does not stop discovery', async () => {
  const c = full();
  const orig = c.get;
  c.get = async (url, q) => {
    if (url === GTM) throw new GoogleApiError('x', { status: 403, reason: 'SERVICE_DISABLED', api: 'tagmanager.googleapis.com', hint: 'Enable' });
    if (url === GA) throw new TypeError('boom');
    return orig(url, q);
  };
  const idx = await discover([c]);
  assert.equal(idx.keys[0].gtm.error.reason, 'SERVICE_DISABLED');
  assert.equal(idx.keys[0].gtm.error.api, 'tagmanager.googleapis.com');
  assert.equal(idx.keys[0].ga4.error.reason, 'OTHER');
  assert.equal(idx.keys[0].gsc.sites.length, 2);
  assert.equal(resolve(idx, 'example.com').matches.length, 1);
});

test('follows pagination', async () => {
  const c = fake('p', {
    [GA]: (q) => (q?.pageToken
      ? { accountSummaries: [{ account: 'accounts/2', propertySummaries: [{ property: 'properties/2', displayName: 'Two' }] }] }
      : { nextPageToken: 't', accountSummaries: [{ account: 'accounts/1', propertySummaries: [{ property: 'properties/1', displayName: 'One' }] }] }),
  });
  const idx = await discover([c]);
  assert.deepEqual(idx.keys[0].ga4.properties.map((p) => p.property), ['properties/1', 'properties/2']);
});

test('no match returns what each key sees', async () => {
  const idx = await discover([full('a'), fake('b', {})]);
  const r = resolve(idx, 'nothing.org');
  assert.equal(r.matches.length, 0);
  assert.ok(r.seen.a.gsc.includes('sc-domain:example.com'));
  assert.deepEqual(r.seen.b.gsc, []);
});

test('ambiguous when two keys match', async () => {
  const r = resolve(await discover([full('a'), full('b')]), 'example.com');
  assert.equal(r.matches.length, 2);
  assert.equal(r.ambiguous, true);
});

test('per-property ga4 and per-account gtm failures are isolated', async () => {
  const c = fake('f', {
    [GA]: { accountSummaries: [{ account: 'accounts/1', propertySummaries: [
      { property: 'properties/1', displayName: 'Bad' }, { property: 'properties/2', displayName: 'Good' }] }] },
    'https://analyticsadmin.googleapis.com/v1beta/properties/1/dataStreams': new GoogleApiError('no', { status: 403, reason: 'PERMISSION_DENIED', hint: 'add me' }),
    'https://analyticsadmin.googleapis.com/v1beta/properties/2/dataStreams': { dataStreams: [{ name: 's', webStreamData: { defaultUri: 'https://x.com', measurementId: 'G-1' } }] },
    [GTM]: { account: [{ path: 'accounts/1' }, { path: 'accounts/2' }] },
    'https://tagmanager.googleapis.com/tagmanager/v2/accounts/1/containers': new GoogleApiError('no', { status: 403, reason: 'PERMISSION_DENIED', hint: 'add me' }),
    'https://tagmanager.googleapis.com/tagmanager/v2/accounts/2/containers': { container: [{ path: 'accounts/2/containers/5', name: 'C' }] },
  });
  const k = (await discover([c])).keys[0];
  assert.equal(k.ga4.error, undefined);
  assert.equal(k.ga4.properties[0].error.reason, 'PERMISSION_DENIED');
  assert.deepEqual(k.ga4.properties[0].streams, []);
  assert.equal(k.ga4.properties[1].streams.length, 1);
  assert.equal(k.gtm.containers.length, 1);
  assert.equal(k.gtm.errors.length, 1);
  assert.equal(k.gtm.errors[0].account, 'accounts/1');
  assert.equal(k.gtm.errors[0].reason, 'PERMISSION_DENIED');
});

test('pagination stops on repeated token and caps pages', async () => {
  let calls = 0;
  const rep = fake('r', { [GA]: () => { calls++; return { nextPageToken: 'same', accountSummaries: [] }; } });
  await discover([rep]);
  assert.equal(calls, 2);
  let n = 0;
  const inf = fake('i', { [GA]: () => { n++; return { nextPageToken: `t${n}`, accountSummaries: [] }; } });
  await discover([inf]);
  assert.equal(n, 50);
});

test('prefers root url-prefix over path-prefix site', async () => {
  const c = fake('g', { [GSC]: { siteEntry: [
    { siteUrl: 'https://example.com/blog/', permissionLevel: 'siteOwner' },
    { siteUrl: 'http://example.com/', permissionLevel: 'siteOwner' },
  ] } });
  assert.equal(resolve(await discover([c]), 'example.com').matches[0].gscSite, 'http://example.com/');
});

test('subdomain does not match apex domain', async () => {
  const c = fake('s', { [GSC]: { siteEntry: [{ siteUrl: 'https://app.example.com/', permissionLevel: 'siteOwner' }] } });
  assert.equal(resolve(await discover([c]), 'example.com').matches.length, 0);
});

test('resolve reports per-service errors even when a service matches', async () => {
  const c = fake('e', {
    [GSC]: { siteEntry: [{ siteUrl: 'sc-domain:example.com' }] },
    [GA]: new GoogleApiError('no', { status: 403, reason: 'PERMISSION_DENIED', api: 'analyticsadmin', hint: 'enable it' }),
  });
  const r = resolve(await discover([c]), 'example.com');
  assert.equal(r.matches.length, 1);
  assert.deepEqual(r.errors.map((e) => [e.key, e.service, e.reason, e.api, e.hint]), [['e', 'ga4', 'PERMISSION_DENIED', 'analyticsadmin', 'enable it']]);
});
