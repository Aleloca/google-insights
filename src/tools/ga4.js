import { previousPeriod, compareRows, assertComparable, totalsDelta } from '../compare.js';
import { target } from './target.js';
import { withConfirm } from '../confirm.js';

const DATA = 'https://analyticsdata.googleapis.com/v1beta';
const ADMIN = 'https://analyticsadmin.googleapis.com/v1beta';

function flatten(res) {
  const dims = (res.dimensionHeaders || []).map((h) => h.name);
  const mets = (res.metricHeaders || []).map((h) => h.name);
  return (res.rows || []).map((r) => {
    const o = {};
    dims.forEach((d, i) => { o[d] = r.dimensionValues?.[i]?.value; });
    mets.forEach((m, i) => { o[m] = Number(r.metricValues?.[i]?.value ?? 0); });
    return o;
  });
}

function totalsOf(res, metrics) {
  const t = res.totals?.[0];
  const names = (res.metricHeaders || metrics.map((name) => ({ name }))).map((h) => h.name);
  return Object.fromEntries(names.map((n, i) => [n, Number(t?.metricValues?.[i]?.value ?? 0)]));
}

export async function ga4Report(ctx, args) {
  const { startDate, endDate, dimensions = [], metrics, dimensionFilter, limit = 250, compare = false } = args;
  if (compare) assertComparable(dimensions);
  const { client, resource } = await target(ctx, args, 'ga4');
  const run = (s, e) => {
    const body = {
      dateRanges: [{ startDate: s, endDate: e }],
      dimensions: dimensions.map((name) => ({ name })),
      metrics: metrics.map((name) => ({ name })),
      limit,
      metricAggregations: ['TOTAL'],
    };
    if (dimensionFilter) body.dimensionFilter = dimensionFilter;
    return client.post(`${DATA}/${resource}:runReport`, body);
  };
  const period = { startDate, endDate };
  if (!compare) {
    const res = await run(startDate, endDate);
    return { period, totals: totalsOf(res, metrics), rows: flatten(res) };
  }
  const p = previousPeriod(startDate, endDate);
  const [cur, prev] = await Promise.all([run(startDate, endDate), run(p.start, p.end)]);
  return {
    period,
    previousPeriod: { startDate: p.start, endDate: p.end },
    totals: totalsDelta(totalsOf(cur, metrics), totalsOf(prev, metrics), metrics),
    rows: compareRows(flatten(cur), flatten(prev), dimensions, metrics, period),
  };
}

export async function ga4Realtime(ctx, args) {
  const { dimensions = [], metrics } = args;
  const { client, resource } = await target(ctx, args, 'ga4');
  const res = await client.post(`${DATA}/${resource}:runRealtimeReport`, {
    dimensions: dimensions.map((name) => ({ name })),
    metrics: metrics.map((name) => ({ name })),
  });
  return { rows: flatten(res) };
}

export async function ga4Metadata(ctx, args) {
  const { client, resource } = await target(ctx, args, 'ga4');
  const res = await client.get(`${DATA}/${resource}/metadata`);
  const slim = (x) => ({ name: x.apiName, description: x.description });
  return { dimensions: (res.dimensions || []).map(slim), metrics: (res.metrics || []).map(slim) };
}

export async function ga4AdminList(ctx, args) {
  const { what } = args;
  if (!['dataStreams', 'keyEvents', 'customDimensions'].includes(what)) {
    throw new Error(`Invalid "what": ${what}`);
  }
  const { client, resource } = await target(ctx, args, 'ga4');
  const res = await client.get(`${ADMIN}/${resource}/${what}`);
  return res[what] || [];
}

export async function ga4CreateKeyEvent(ctx, args) {
  if (!args.eventName) throw new Error('"eventName" is required');
  const { client, resource, key } = await target(ctx, args, 'ga4');
  const body = { eventName: args.eventName, countingMethod: args.countingMethod || 'ONCE_PER_EVENT' };
  return withConfirm(ctx, 'ga4CreateKeyEvent', args,
    async () => ({ summary: `Create key event "${body.eventName}" (counting ${body.countingMethod}) on ${resource}`, body }),
    () => client.post(`${ADMIN}/${resource}/keyEvents`, body), { key, resource });
}

export async function ga4CreateCustomDimension(ctx, args) {
  if (!args.parameterName || !args.displayName) throw new Error('"parameterName" and "displayName" are required');
  const { client, resource, key } = await target(ctx, args, 'ga4');
  const body = { parameterName: args.parameterName, displayName: args.displayName, scope: args.scope || 'EVENT' };
  if (args.description) body.description = args.description;
  return withConfirm(ctx, 'ga4CreateCustomDimension', args,
    async () => ({ summary: `Create ${body.scope}-scoped custom dimension "${body.displayName}" for parameter "${body.parameterName}" on ${resource}`, body }),
    () => client.post(`${ADMIN}/${resource}/customDimensions`, body), { key, resource });
}
