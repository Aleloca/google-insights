import { resolve } from '../discover.js';

const FIELDS = {
  gsc: { arg: 'siteUrl', match: 'gscSite' },
  ga4: { arg: 'property', match: 'ga4Property' },
  gtm: { arg: 'containerPath', match: 'gtmContainer' },
};

function pick(ctx, name) {
  const client = ctx.clients.get(name);
  if (!client) {
    throw new Error(`Unknown key "${name}". Available keys: ${[...ctx.clients.keys()].join(', ') || '(none)'}`);
  }
  return client;
}

export async function target(ctx, args, service) {
  const f = FIELDS[service];
  if (!f) throw new Error(`Unknown service "${service}"`);
  const explicit = args[f.arg];
  if (explicit) {
    let name = args.key;
    if (!name) {
      if (ctx.clients.size !== 1) {
        throw new Error(`"key" is required together with ${f.arg} (keys: ${[...ctx.clients.keys()].join(', ')})`);
      }
      name = [...ctx.clients.keys()][0];
    }
    let resource = explicit;
    if (service === 'ga4' && /^\d+$/.test(String(resource))) resource = `properties/${resource}`;
    return { client: pick(ctx, name), resource, key: name };
  }
  if (!args.domain) throw new Error(`Provide "domain" or "key" + "${f.arg}"`);
  let index = ctx.index;
  if (!index && typeof ctx.ensureIndex === 'function') index = await ctx.ensureIndex();
  if (!index) throw new Error('No discovery index available; pass "key" and explicit ids, or run discovery first');
  const res = resolve(index, args.domain);
  const matches = res.matches.filter((m) => m[f.match] && (!args.key || m.key === args.key));
  if (!matches.length) {
    const seen = res.seen ? ` Keys see: ${JSON.stringify(res.seen)}` : '';
    throw new Error(`No ${service} resource found for domain "${res.domain}"${args.key ? ` with key "${args.key}"` : ''}.${seen}`);
  }
  const describe = (m) => `${m.key}: ${service === 'gtm' ? m.gtmContainer.path : m[f.match]}`;
  if (matches.length > 1) {
    throw new Error(`Ambiguous ${service} target for "${res.domain}". Candidates: ${matches.map(describe).join('; ')}. Pass "key" to choose.`);
  }
  const m = matches[0];
  const resource = service === 'gtm' ? m.gtmContainer.path : m[f.match];
  return { client: pick(ctx, m.key), resource, key: m.key };
}
