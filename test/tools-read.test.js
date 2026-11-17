import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gscQuery, gscSitemaps } from '../src/tools/gsc.js';
import { ga4Report, ga4AdminList } from '../src/tools/ga4.js';
import { gtmList } from '../src/tools/gtm.js';
import { target } from '../src/tools/target.js';

function fake(name, respond = () => ({})) {
  const calls = [];
  return {
    name, calls, clientEmail: `${name}@p.iam.gserviceaccount.com`,
    async get(url, query) { calls.push({ m: 'GET', url, query }); return respond('GET', url); },
    async post(url, body) { calls.push({ m: 'POST', url, body }); return respond('POST', url, body); },
  };
}
const ctxOf = (clients, index) => ({ clients: new Map(clients.map((c) => [c.name, c])), index });
const idx = (...keys) => ({ keys });
const emptyKey = (key) => ({ key, clientEmail: `${key}@x`, gsc: { sites: [] }, ga4: { properties: [] }, gtm: { containers: [] } });
const mvKey = (key) => ({
  ...emptyKey(key),
  gsc: { sites: [{ siteUrl: 'sc-domain:example.com' }] },
  ga4: { properties: [{ property: 'properties/123', displayName: 'MV', streams: [{ defaultUri: 'https://example.com' }] }] },
  gtm: { containers: [{ path: 'accounts/1/containers/2', name: 'MV', publicId: 'GTM-X', domainName: ['example.com'] }] },
});

test('gscQuery encodes sc-domain site in path', async () => {
  const c = fake('a');
  await gscQuery(ctxOf([c], idx(mvKey('a'))), { domain: 'example.com', startDate: '2026-11-01', endDate: '2026-11-07' });
  assert.ok(c.calls[0].url.includes('sites/sc-domain%3Aexample.com/searchAnalytics/query'));
});

test('gscQuery maps keys to dimensions and adds totals', async () => {
  const c = fake('a', (m, u, body) => (body.dimensions.length
    ? { rows: [{ keys: ['foo'], clicks: 2, impressions: 10, ctr: 0.2, position: 3 }] }
    : { rows: [{ keys: [], clicks: 9, impressions: 90, ctr: 0.1, position: 4 }] }));
  const r = await gscQuery(ctxOf([c], null), { key: 'a', siteUrl: 'sc-domain:x.com', startDate: '2026-11-01', endDate: '2026-11-07', dimensions: ['query'] });
  assert.equal(r.rows[0].query, 'foo');
  assert.equal(r.totals.clicks, 9);
});

test('gscQuery compare issues requests with equal-length periods', async () => {
  const c = fake('a');
  const r = await gscQuery(ctxOf([c], null), { key: 'a', siteUrl: 'sc-domain:x.com', startDate: '2026-11-11', endDate: '2026-11-14', compare: true, dimensions: ['query'] });
  const ranges = c.calls.map((x) => `${x.body.startDate}|${x.body.endDate}`);
  assert.ok(ranges.includes('2026-11-11|2026-11-14'));
  assert.ok(ranges.includes('2026-11-07|2026-11-10'));
  assert.equal(c.calls.length, 4);
  assert.deepEqual(r.previousPeriod, { startDate: '2026-11-07', endDate: '2026-11-10' });
  assert.ok('delta' in r.totals);
});

test('ga4Report flattens rows with numeric metrics', async () => {
  const c = fake('a', () => ({
    dimensionHeaders: [{ name: 'date' }], metricHeaders: [{ name: 'sessions' }],
    rows: [{ dimensionValues: [{ value: '20261111' }], metricValues: [{ value: '7' }] }],
    totals: [{ metricValues: [{ value: '7' }] }],
  }));
  const r = await ga4Report(ctxOf([c], null), { key: 'a', property: '123', startDate: '2026-11-01', endDate: '2026-11-07', dimensions: ['date'], metrics: ['sessions'] });
  assert.deepEqual(r.rows, [{ date: '20261111', sessions: 7 }]);
  assert.equal(r.totals.sessions, 7);
  assert.ok(c.calls[0].url.endsWith('/properties/123:runReport'));
});

test('ga4Report compare yields deltas', async () => {
  let n = 0;
  const c = fake('a', () => {
    const v = n++ === 0 ? '10' : '4';
    return {
      dimensionHeaders: [{ name: 'page' }], metricHeaders: [{ name: 'sessions' }],
      rows: [{ dimensionValues: [{ value: '/' }], metricValues: [{ value: v }] }], totals: [{ metricValues: [{ value: v }] }],
    };
  });
  const r = await ga4Report(ctxOf([c], null), { key: 'a', property: 'properties/1', startDate: '2026-11-11', endDate: '2026-11-14', dimensions: ['page'], metrics: ['sessions'], compare: true });
  assert.equal(r.rows[0].delta_sessions, 6);
  assert.equal(r.totals.delta.sessions, 6);
});

test('explicit ids bypass resolve with an empty index', async () => {
  const c = fake('a');
  await gscSitemaps(ctxOf([c], idx()), { key: 'a', siteUrl: 'https://x.com/' });
  assert.ok(c.calls[0].url.endsWith('/sitemaps'));
  await ga4AdminList(ctxOf([c], idx()), { key: 'a', property: 'properties/5', what: 'dataStreams' });
});

test('ambiguous domain is refused with candidates', async () => {
  const ctx = ctxOf([fake('a'), fake('b')], idx(mvKey('a'), mvKey('b')));
  await assert.rejects(target(ctx, { domain: 'example.com' }, 'gsc'), /Ambiguous[\s\S]*a: sc-domain[\s\S]*b: sc-domain/);
});

test('ambiguity narrowed by key; no match lists what keys see', async () => {
  const ctx = ctxOf([fake('a'), fake('b')], idx(mvKey('a'), mvKey('b')));
  const t = await target(ctx, { domain: 'example.com', key: 'b' }, 'gsc');
  assert.equal(t.client.name, 'b');
  await assert.rejects(target(ctx, { domain: 'other.com' }, 'gsc'), /No gsc resource[\s\S]*Keys see/);
});

test('ensureIndex is used when index missing; error when none', async () => {
  const c = fake('a');
  const ctx = { clients: new Map([['a', c]]), ensureIndex: async () => idx(mvKey('a')) };
  assert.equal((await target(ctx, { domain: 'www.example.com' }, 'ga4')).resource, 'properties/123');
  await assert.rejects(target({ clients: new Map([['a', c]]) }, { domain: 'x.com' }, 'gsc'), /index/i);
});

test('gtmList picks Default Workspace and trims tags', async () => {
  const c = fake('a', (m, url) => {
    if (url.endsWith('/workspaces')) {
      return { workspace: [{ name: 'Other', path: 'accounts/1/containers/2/workspaces/9' }, { name: 'Default Workspace', path: 'accounts/1/containers/2/workspaces/3' }] };
    }
    return { tag: [{ tagId: '7', name: 'GA', type: 'gaawc', firingTriggerId: ['1'], fingerprint: 'zz', parameter: [] }] };
  });
  const r = await gtmList(ctxOf([c], idx(mvKey('a'))), { domain: 'example.com', what: 'tags' });
  assert.deepEqual(r, [{ id: '7', name: 'GA', type: 'gaawc', firingTriggerId: ['1'], parameter: [] }]);
  assert.ok(c.calls[1].url.endsWith('/accounts/1/containers/2/workspaces/3/tags'));
  await gtmList(ctxOf([c], idx(mvKey('a'))), { domain: 'example.com', what: 'versions' });
  assert.ok(c.calls.at(-1).url.endsWith('/containers/2/version_headers'));
});

test('gscQuery compare aligns date rows by day offset', async () => {
  const c = fake('a', (m, u, body) => {
    if (!body.dimensions.length) return { rows: [] };
    return body.startDate === '2026-11-11'
      ? { rows: [{ keys: ['2026-11-11'], clicks: 5 }] }
      : { rows: [{ keys: ['2026-11-07'], clicks: 2 }] };
  });
  const r = await gscQuery(ctxOf([c], null), { key: 'a', siteUrl: 'sc-domain:x.com', startDate: '2026-11-11', endDate: '2026-11-14', dimensions: ['date'], compare: true });
  assert.equal(r.rows.length, 1);
  assert.equal(r.rows[0].date, '2026-11-11');
  assert.equal(r.rows[0].prev_date, '2026-11-07');
  assert.equal(r.rows[0].prev_clicks, 2);
  assert.equal(r.rows[0].delta_clicks, 3);
});

test('ga4Report compare aligns YYYYMMDD date rows', async () => {
  const c = fake('a', (m, u, body) => {
    const cur = body.dateRanges[0].startDate === '2026-11-11';
    return {
      dimensionHeaders: [{ name: 'date' }], metricHeaders: [{ name: 'sessions' }],
      rows: [{ dimensionValues: [{ value: cur ? '20261111' : '20261107' }], metricValues: [{ value: cur ? '10' : '4' }] }],
      totals: [{ metricValues: [{ value: '1' }] }],
    };
  });
  const r = await ga4Report(ctxOf([c], null), { key: 'a', property: '1', startDate: '2026-11-11', endDate: '2026-11-14', dimensions: ['date'], metrics: ['sessions'], compare: true });
  assert.equal(r.rows.length, 1);
  assert.equal(r.rows[0].prev_date, '20261107');
  assert.equal(r.rows[0].delta_sessions, 6);
});

test('compare with other time dimensions is refused before any request', async () => {
  const c = fake('a');
  const ctx = ctxOf([c], null);
  await assert.rejects(ga4Report(ctx, { key: 'a', property: '1', startDate: '2026-11-01', endDate: '2026-11-07', dimensions: ['month'], metrics: ['sessions'], compare: true }), /time dimension.*"date"/);
  await assert.rejects(gscQuery(ctx, { key: 'a', siteUrl: 's', startDate: '2026-11-01', endDate: '2026-11-07', dimensions: ['yearMonth'], compare: true }), /time dimension/);
  assert.equal(c.calls.length, 0);
});
