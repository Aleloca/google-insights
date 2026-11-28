import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildServer } from '../src/server.js';
import { createConfirmStore } from '../src/confirm.js';

const READ = ['discover', 'resolve', 'gsc_query', 'gsc_inspect_url', 'gsc_sitemaps', 'ga4_report', 'ga4_realtime', 'ga4_metadata', 'ga4_admin_list', 'gtm_list'];
const WRITE = ['gsc_submit_sitemap', 'ga4_create_key_event', 'ga4_create_custom_dimension', 'gtm_upsert', 'gtm_publish', 'gtm_discard_workspace'];

const fakeClient = { name: 'a', clientEmail: 'a@x.iam', get: async () => ({}), put: async () => ({}), post: async () => ({}) };
const INDEX = { keys: [{ key: 'a', clientEmail: 'a@x.iam', gsc: { sites: [{ siteUrl: 'sc-domain:x.com' }] }, ga4: { properties: [] }, gtm: { containers: [] } }] };

async function connect(opts = {}) {
  const server = buildServer({ clients: new Map([['a', fakeClient]]), confirm: createConfirmStore(), discoverFn: async () => INDEX, ...opts });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 't', version: '1' });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

test('lists all 16 tools with correct hints', async () => {
  const { tools } = await (await connect()).listTools();
  assert.equal(tools.length, 16);
  assert.deepEqual(tools.map((t) => t.name).sort(), [...READ, ...WRITE].sort());
  for (const t of tools) {
    for (const h of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint']) {
      assert.equal(typeof t.annotations[h], 'boolean', `${t.name}.${h}`);
    }
    assert.equal(t.annotations.readOnlyHint, READ.includes(t.name), t.name);
    if (READ.includes(t.name)) assert.equal(t.annotations.destructiveHint, false, t.name);
    assert.ok(t.description);
  }
});

test('write tools declare the expected hints', async () => {
  const { tools } = await (await connect()).listTools();
  const by = Object.fromEntries(tools.map((t) => [t.name, t.annotations]));
  const expect = {
    gsc_submit_sitemap: [false, true],
    ga4_create_key_event: [false, false],
    ga4_create_custom_dimension: [false, false],
    gtm_upsert: [true, false],
    gtm_publish: [true, false],
    gtm_discard_workspace: [true, true],
  };
  for (const [name, [destructive, idempotent]] of Object.entries(expect)) {
    assert.equal(by[name].destructiveHint, destructive, `${name}.destructiveHint`);
    assert.equal(by[name].idempotentHint, idempotent, `${name}.idempotentHint`);
    assert.equal(by[name].openWorldHint, false, `${name}.openWorldHint`);
  }
});

test('discover tool output contains no private key', async () => {
  const c = await connect({ discoverFn: async () => ({ keys: [{ ...INDEX.keys[0], private_key: '-----BEGIN PRIVATE KEY-----' }] }) });
  const r = await c.callTool({ name: 'discover', arguments: {} });
  assert.ok(!r.isError);
  assert.ok(!/PRIVATE KEY|private_key/.test(r.content[0].text));
  assert.match(r.content[0].text, /a@x\.iam/);
});

test('write tool without token returns preview and token', async () => {
  const c = await connect();
  const r = await c.callTool({ name: 'gsc_submit_sitemap', arguments: { key: 'a', siteUrl: 'sc-domain:x.com', feedpath: 'https://x.com/s.xml' } });
  const out = JSON.parse(r.content[0].text);
  assert.equal(out.status, 'preview');
  assert.ok(out.confirmToken);
});

test('errors are returned as isError without stack', async () => {
  const c = await connect();
  const r = await c.callTool({ name: 'gsc_sitemaps', arguments: {} });
  assert.equal(r.isError, true);
  const out = JSON.parse(r.content[0].text);
  assert.ok(out.message);
  assert.ok(!/\n\s+at /.test(r.content[0].text));
});

test('discovery is memoized, refresh reruns, failure is retried', async () => {
  let n = 0;
  const c = await connect({ discoverFn: async () => { n++; if (n === 1) throw new Error('boom'); return INDEX; } });
  assert.equal((await c.callTool({ name: 'discover', arguments: {} })).isError, true);
  assert.ok(!(await c.callTool({ name: 'discover', arguments: {} })).isError);
  await c.callTool({ name: 'resolve', arguments: { domain: 'x.com' } });
  assert.equal(n, 2);
  await c.callTool({ name: 'discover', arguments: { refresh: true } });
  assert.equal(n, 3);
});

test('doctor with empty keys dir prints no-keys message and exits 0', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gi-empty-'));
  const out = execFileSync(process.execPath, ['scripts/doctor.js'], { env: { ...process.env, GOOGLE_INSIGHTS_KEYS_DIR: dir }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  assert.match(out, /no keys/i);
});
