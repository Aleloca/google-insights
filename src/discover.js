const GSC_SITES = 'https://www.googleapis.com/webmasters/v3/sites';
const GA_ADMIN = 'https://analyticsadmin.googleapis.com/v1beta';
const GTM_API = 'https://tagmanager.googleapis.com/tagmanager/v2';

export function normalizeDomain(input) {
  let s = String(input ?? '').trim().toLowerCase();
  s = s.replace(/^sc-domain:/, '').replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
  s = s.split(/[/?#]/)[0].replace(/^[^@]*@/, '').replace(/:\d*$/, '');
  return s.replace(/^www\./, '').replace(/\.$/, '');
}

function toError(e) {
  return {
    error: {
      reason: e?.reason || 'OTHER',
      api: e?.api,
      hint: e?.hint,
      message: e?.message || String(e),
    },
  };
}

const MAX_PAGES = 50;

async function paged(client, url, field) {
  const out = [];
  let pageToken;
  for (let i = 0; i < MAX_PAGES; i++) {
    const res = await client.get(url, pageToken ? { pageToken } : undefined);
    out.push(...(res[field] || []));
    const next = res.nextPageToken;
    if (!next || next === pageToken) break;
    pageToken = next;
  }
  return out;
}

async function discoverGsc(client) {
  const res = await client.get(GSC_SITES);
  return { sites: (res.siteEntry || []).map((s) => ({ siteUrl: s.siteUrl, permissionLevel: s.permissionLevel })) };
}

async function discoverGa4(client) {
  const summaries = await paged(client, `${GA_ADMIN}/accountSummaries`, 'accountSummaries');
  const props = summaries.flatMap((a) => (a.propertySummaries || []).map((p) => ({
    property: p.property, displayName: p.displayName, account: a.account,
  })));
  const properties = await Promise.all(props.map(async (p) => {
    try {
      const streams = await paged(client, `${GA_ADMIN}/${p.property}/dataStreams`, 'dataStreams');
      return {
        ...p,
        streams: streams.filter((s) => s.webStreamData?.defaultUri).map((s) => ({
          name: s.name,
          defaultUri: s.webStreamData.defaultUri,
          measurementId: s.webStreamData.measurementId,
        })),
      };
    } catch (e) {
      return { ...p, streams: [], ...toError(e) };
    }
  }));
  return { properties };
}

async function discoverGtm(client) {
  const accounts = await paged(client, `${GTM_API}/accounts`, 'account');
  const errors = [];
  const lists = await Promise.all(accounts.map(async (a) => {
    try {
      return await paged(client, `${GTM_API}/${a.path}/containers`, 'container');
    } catch (e) {
      errors.push({ account: a.path, ...toError(e).error });
      return [];
    }
  }));
  return {
    containers: lists.flat().map((c) => ({
      path: c.path, name: c.name, publicId: c.publicId, domainName: c.domainName || [],
    })),
    errors,
  };
}

async function safe(fn, client) {
  try { return await fn(client); } catch (e) { return toError(e); }
}

export async function discover(clients) {
  const keys = await Promise.all(clients.map(async (client) => {
    const [gsc, ga4, gtm] = await Promise.all([
      safe(discoverGsc, client), safe(discoverGa4, client), safe(discoverGtm, client),
    ]);
    return { key: client.name, clientEmail: client.clientEmail, gsc, ga4, gtm };
  }));
  return { keys };
}

function matchKey(k, domain) {
  const m = { key: k.key };
  const label = domain.split('.')[0];
  const sites = (k.gsc.sites || []).filter((s) => normalizeDomain(s.siteUrl) === domain);
  const isRoot = (s) => { try { return new URL(s.siteUrl).pathname === '/'; } catch { return false; } };
  const site = sites.find((s) => s.siteUrl.startsWith('sc-domain:'))
    || sites.find((s) => s.siteUrl.startsWith('https://') && isRoot(s))
    || sites.find(isRoot) || sites[0];
  if (site) m.gscSite = site.siteUrl;
  for (const p of k.ga4.properties || []) {
    const stream = p.streams.find((s) => normalizeDomain(s.defaultUri) === domain);
    if (stream) { m.ga4Property = p.property; m.ga4Stream = stream; break; }
  }
  const containers = k.gtm.containers || [];
  const c = containers.find((x) => x.domainName.some((d) => normalizeDomain(d) === domain))
    || containers.find((x) => {
      const n = normalizeDomain(x.name);
      return n === domain || n === label;
    });
  if (c) m.gtmContainer = c;
  return m.gscSite || m.ga4Property || m.gtmContainer ? m : null;
}

export function resolve(index, input) {
  const domain = normalizeDomain(input);
  const matches = index.keys.map((k) => matchKey(k, domain)).filter(Boolean);
  const errors = [];
  for (const k of index.keys) {
    for (const s of ['gsc', 'ga4', 'gtm']) {
      if (k[s].error) errors.push({ key: k.key, service: s, ...k[s].error });
    }
  }
  const result = { domain, matches, ambiguous: matches.length > 1, errors };
  if (!matches.length) {
    result.seen = Object.fromEntries(index.keys.map((k) => [k.key, {
      clientEmail: k.clientEmail,
      gsc: (k.gsc.sites || []).map((s) => s.siteUrl),
      ga4: (k.ga4.properties || []).map((p) => `${p.displayName} (${p.property})`),
      gtm: (k.gtm.containers || []).map((c) => `${c.name} (${c.publicId})`),
      errors: Object.fromEntries(['gsc', 'ga4', 'gtm'].filter((s) => k[s].error).map((s) => [s, k[s].error])),
    }]));
  }
  return result;
}
