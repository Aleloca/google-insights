import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { loadKeys } from './keys.js';
import { createClient } from './google.js';
import { discover, resolve } from './discover.js';
import { createConfirmStore } from './confirm.js';
import { gscQuery, gscInspectUrl, gscSitemaps, gscSubmitSitemap } from './tools/gsc.js';
import {
  ga4Report, ga4Realtime, ga4Metadata, ga4AdminList, ga4CreateKeyEvent, ga4CreateCustomDimension,
} from './tools/ga4.js';
import { gtmList, gtmUpsert, gtmPublish, gtmDiscardWorkspace } from './tools/gtm.js';

const key = z.string().optional().describe('Key name (file name without .json); needed when several keys match');
const domain = z.string().optional().describe('Domain or URL, e.g. example.com; resolved via discovery');
const dateStr = z.string().describe('YYYY-MM-DD');
const token = z.string().optional().describe('confirmToken from the preview call');

const gscT = { key, domain, siteUrl: z.string().optional().describe('Explicit GSC property, e.g. sc-domain:example.com') };
const ga4T = { key, domain, property: z.string().optional().describe('Explicit GA4 property id or properties/123') };
const gtmT = { key, domain, containerPath: z.string().optional().describe('Explicit path accounts/1/containers/2') };
const ws = z.string().describe('Numeric workspace id or full workspace path');

function errorResult(e) {
  const out = { message: e?.message || String(e) };
  if (e?.reason) out.reason = e.reason;
  if (e?.api) out.api = e.api;
  if (e?.hint) out.hint = e.hint;
  return { isError: true, content: [{ type: 'text', text: JSON.stringify(out) }] };
}

export function buildServer({ clients, confirm, discoverFn = discover, now } = {}) {
  const server = new McpServer({ name: 'google-insights', version: '1.0.0' });
  const clientMap = clients instanceof Map ? clients : new Map((clients || []).map((c) => [c.name, c]));
  let memo = null;
  const ctx = {
    clients: clientMap,
    confirm: confirm || createConfirmStore(),
    now,
    ensureIndex() {
      if (!memo) {
        const p = Promise.resolve().then(() => discoverFn([...clientMap.values()]));
        memo = p;
        p.catch(() => { if (memo === p) memo = null; });
      }
      return memo;
    },
  };
  const refresh = () => { memo = null; return ctx.ensureIndex(); };

  const reg = (name, description, shape, annotations, fn) => {
    server.registerTool(name, { description, inputSchema: shape, annotations }, async (args) => {
      try {
        const clean = Object.fromEntries(Object.entries(args || {}).filter(([, v]) => v !== undefined));
        const result = await fn(clean);
        return { content: [{ type: 'text', text: JSON.stringify(result, null, 1) }] };
      } catch (e) {
        return errorResult(e);
      }
    });
  };
  // All four MCP hints are explicit. openWorldHint is false: tools only touch the
  // Google properties the configured keys can access.
  const hints = (readOnlyHint, destructiveHint, idempotentHint) => ({
    readOnlyHint, destructiveHint, idempotentHint, openWorldHint: false,
  });
  const RO = hints(true, false, true);
  const ADD = hints(false, false, false); // additive create, not idempotent
  const IDEM = hints(false, false, true); // additive, repeatable
  const DESTR = hints(false, true, false); // overwrites or changes live state
  const DESTR_IDEM = hints(false, true, true); // deletes; repeating is a no-op
  const flow = ' Two-step: the first call (no confirmToken) only returns a preview and a confirmToken; show it to the user, then repeat the same arguments plus confirmToken to execute.';

  reg('discover', 'List every key with the GSC sites, GA4 properties and GTM containers it can see (use refresh to rerun discovery).',
    { refresh: z.boolean().optional() }, RO, async (a) => {
      const index = a.refresh ? await refresh() : await ctx.ensureIndex();
      return index.keys.map((k) => ({
        key: k.key, clientEmail: k.clientEmail, gsc: k.gsc, ga4: k.ga4, gtm: k.gtm,
      }));
    });
  reg('resolve', 'Map a domain to the GSC site, GA4 property and GTM container that cover it, per key.',
    { domain: z.string() }, RO, async (a) => resolve(await ctx.ensureIndex(), a.domain));

  reg('gsc_query', 'Query Search Console search analytics (optionally compared with the previous period).', {
    ...gscT, startDate: dateStr, endDate: dateStr,
    dimensions: z.array(z.string()).optional(),
    filters: z.array(z.object({ dimension: z.string(), operator: z.string().optional(), expression: z.string() })).optional(),
    rowLimit: z.number().int().optional(), searchType: z.string().optional(), compare: z.boolean().optional(),
  }, RO, (a) => gscQuery(ctx, a));
  reg('gsc_inspect_url', 'Run the URL Inspection API for a URL within a Search Console property.',
    { ...gscT, url: z.string() }, RO, (a) => gscInspectUrl(ctx, a));
  reg('gsc_sitemaps', 'List the sitemaps of a Search Console property.', gscT, RO, (a) => gscSitemaps(ctx, a));

  reg('ga4_report', 'Run a GA4 report (optionally compared with the previous period).', {
    ...ga4T, startDate: dateStr, endDate: dateStr,
    dimensions: z.array(z.string()).optional(), metrics: z.array(z.string()).min(1),
    dimensionFilter: z.record(z.string(), z.any()).optional(),
    limit: z.number().int().optional(), compare: z.boolean().optional(),
  }, RO, (a) => ga4Report(ctx, a));
  reg('ga4_realtime', 'Run a GA4 realtime report.',
    { ...ga4T, dimensions: z.array(z.string()).optional(), metrics: z.array(z.string()).min(1) }, RO, (a) => ga4Realtime(ctx, a));
  reg('ga4_metadata', 'List the dimensions and metrics available for a GA4 property.', ga4T, RO, (a) => ga4Metadata(ctx, a));
  reg('ga4_admin_list', 'List GA4 data streams, key events or custom dimensions of a property.',
    { ...ga4T, what: z.enum(['dataStreams', 'keyEvents', 'customDimensions']) }, RO, (a) => ga4AdminList(ctx, a));
  reg('gtm_list', 'List GTM workspaces, versions, tags, triggers, variables or workspace status of a container.',
    { ...gtmT, what: z.enum(['workspaces', 'versions', 'tags', 'triggers', 'variables', 'status']), workspace: z.string().optional() },
    RO, (a) => gtmList(ctx, a));

  reg('gsc_submit_sitemap', `Submit a sitemap to a Search Console property.${flow}`,
    { ...gscT, feedpath: z.string(), confirmToken: token }, IDEM, (a) => gscSubmitSitemap(ctx, a));
  reg('ga4_create_key_event', `Create a GA4 key event.${flow}`,
    { ...ga4T, eventName: z.string(), countingMethod: z.enum(['ONCE_PER_EVENT', 'ONCE_PER_SESSION']).optional(), confirmToken: token },
    ADD, (a) => ga4CreateKeyEvent(ctx, a));
  reg('ga4_create_custom_dimension', `Create a GA4 custom dimension.${flow}`, {
    ...ga4T, parameterName: z.string(), displayName: z.string(),
    scope: z.enum(['EVENT', 'USER', 'ITEM']).optional(), description: z.string().optional(), confirmToken: token,
  }, ADD, (a) => ga4CreateCustomDimension(ctx, a));
  reg('gtm_upsert', `Create or update a GTM tag, trigger or variable in a dedicated claude-<date>-<slug> workspace (never published).${flow}`, {
    ...gtmT, kind: z.enum(['tag', 'trigger', 'variable']), body: z.record(z.string(), z.any()),
    id: z.string().optional().describe('Numeric entity id to update; with workspace it edits in place, with workspaceSlug it is copied into a new claude- workspace'),
    workspace: ws.optional(), workspaceSlug: z.string().optional().describe('Slug for a new workspace when workspace is not given'),
    confirmToken: token,
  }, DESTR, (a) => gtmUpsert(ctx, a));
  reg('gtm_publish', `Sync, version and publish a claude-* GTM workspace live.${flow}`, {
    ...gtmT, workspace: ws, versionName: z.string(), notes: z.string().optional(), confirmToken: token,
  }, DESTR, (a) => gtmPublish(ctx, a));
  reg('gtm_discard_workspace', `Delete a claude-* GTM workspace and its unpublished changes.${flow}`,
    { ...gtmT, workspace: ws, confirmToken: token }, DESTR_IDEM, (a) => gtmDiscardWorkspace(ctx, a));

  return server;
}

export async function main() {
  const { keys, warnings } = loadKeys();
  for (const w of warnings) console.error(`[google-insights] warning: ${w}`);
  console.error(`[google-insights] loaded keys: ${keys.map((k) => `${k.name} <${k.clientEmail}>`).join(', ') || '(none)'}`);
  const clients = new Map(keys.map((k) => [k.name, createClient(k)]));
  const server = buildServer({ clients, confirm: createConfirmStore() });
  await server.connect(new StdioServerTransport());
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => { console.error(`[google-insights] fatal: ${e?.message || e}`); process.exit(1); });
}
