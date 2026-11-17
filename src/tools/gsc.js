import { previousPeriod, compareRows, assertComparable, totalsDelta } from '../compare.js';
import { target } from './target.js';
import { withConfirm } from '../confirm.js';

const METRICS = ['clicks', 'impressions', 'ctr', 'position'];
const base = (site) => `https://www.googleapis.com/webmasters/v3/sites/${encodeURIComponent(site)}`;

function mapRow(r, dimensions) {
  const o = {};
  dimensions.forEach((d, i) => { o[d] = r.keys?.[i]; });
  for (const m of METRICS) o[m] = r[m] ?? 0;
  return o;
}

export async function gscQuery(ctx, args) {
  const { startDate, endDate, dimensions = [], filters, rowLimit = 250, searchType = 'web', compare = false } = args;
  if (compare) assertComparable(dimensions);
  const { client, resource } = await target(ctx, args, 'gsc');
  const url = `${base(resource)}/searchAnalytics/query`;
  const run = async (s, e, dims, limit) => {
    const body = { startDate: s, endDate: e, dimensions: dims, rowLimit: limit, searchType };
    if (filters?.length) body.dimensionFilterGroups = [{ groupType: 'and', filters }];
    const res = await client.post(url, body);
    return res.rows || [];
  };
  const totalOf = async (s, e) => {
    const [r] = await run(s, e, [], 1);
    return r ? mapRow(r, []) : Object.fromEntries(METRICS.map((m) => [m, 0]));
  };
  const rowsOf = async (s, e) => (await run(s, e, dimensions, rowLimit)).map((r) => mapRow(r, dimensions));

  const period = { startDate, endDate };
  if (!compare) {
    const [rows, totals] = await Promise.all([rowsOf(startDate, endDate), totalOf(startDate, endDate)]);
    return { period, totals, rows };
  }
  const p = previousPeriod(startDate, endDate);
  const [cur, prev, tc, tp] = await Promise.all([
    rowsOf(startDate, endDate), rowsOf(p.start, p.end), totalOf(startDate, endDate), totalOf(p.start, p.end),
  ]);
  return {
    period,
    previousPeriod: { startDate: p.start, endDate: p.end },
    totals: totalsDelta(tc, tp, METRICS),
    rows: compareRows(cur, prev, dimensions, METRICS, period),
  };
}

export async function gscInspectUrl(ctx, args) {
  const { client, resource } = await target(ctx, args, 'gsc');
  return client.post('https://searchconsole.googleapis.com/v1/urlInspection/index:inspect', {
    inspectionUrl: args.url, siteUrl: resource,
  });
}

export async function gscSitemaps(ctx, args) {
  const { client, resource } = await target(ctx, args, 'gsc');
  return client.get(`${base(resource)}/sitemaps`);
}

export async function gscSubmitSitemap(ctx, args) {
  if (!args.feedpath) throw new Error('"feedpath" is required');
  const { client, resource, key } = await target(ctx, args, 'gsc');
  const url = `${base(resource)}/sitemaps/${encodeURIComponent(args.feedpath)}`;
  return withConfirm(ctx, 'gscSubmitSitemap', args,
    async () => ({ summary: `Submit sitemap ${args.feedpath} to Search Console property ${resource}`, request: `PUT ${url}` }),
    async () => { await client.put(url); return { submitted: args.feedpath, site: resource }; },
    { key, resource });
}
