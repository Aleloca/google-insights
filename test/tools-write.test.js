import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createConfirmStore } from '../src/confirm.js';
import { gscSubmitSitemap } from '../src/tools/gsc.js';
import { ga4CreateKeyEvent, ga4CreateCustomDimension } from '../src/tools/ga4.js';
import { gtmUpsert, gtmPublish, gtmDiscardWorkspace } from '../src/tools/gtm.js';

function fake(name, respond = () => ({})) {
  const calls = [];
  const rec = (m) => async (url, body) => { calls.push({ m, url, body }); return respond(m, url, body); };
  return {
    name, calls,
    get: rec('GET'), post: rec('POST'), put: rec('PUT'), patch: rec('PATCH'), del: rec('DELETE'),
  };
}
const NOW = Date.UTC(2026, 10, 17, 23, 30);
const ctxOf = (c) => ({ clients: new Map([[c.name, c]]), confirm: createConfirmStore({ now: () => NOW }), now: () => NOW });
const writes = (c) => c.calls.filter((x) => x.m !== 'GET');
const CT = 'accounts/1/containers/2';
const WS = `${CT}/workspaces/5`;
const base = { key: 'a', containerPath: CT };
const V2 = 'https://tagmanager.googleapis.com/tagmanager/v2/';

test('preview call performs no write', async () => {
  const c = fake('a');
  const r = await gscSubmitSitemap(ctxOf(c), { key: 'a', siteUrl: 'sc-domain:example.com', feedpath: 'https://example.com/sitemap.xml' });
  assert.equal(r.status, 'preview');
  assert.equal(writes(c).length, 0);
});

test('confirmed call performs the write', async () => {
  const c = fake('a');
  const ctx = ctxOf(c);
  const args = { key: 'a', siteUrl: 'sc-domain:example.com', feedpath: 'https://example.com/sitemap.xml' };
  const p = await gscSubmitSitemap(ctx, args);
  const r = await gscSubmitSitemap(ctx, { ...args, confirmToken: p.confirmToken });
  assert.equal(r.status, 'done');
  assert.equal(writes(c).length, 1);
  assert.equal(writes(c)[0].m, 'PUT');
  assert.ok(writes(c)[0].url.endsWith('/sitemaps/https%3A%2F%2Fexample.com%2Fsitemap.xml'));
});

test('replay with changed args executes nothing', async () => {
  const c = fake('a');
  const ctx = ctxOf(c);
  const args = { key: 'a', siteUrl: 'sc-domain:x.com', feedpath: 'https://x.com/a.xml' };
  const p = await gscSubmitSitemap(ctx, args);
  await assert.rejects(gscSubmitSitemap(ctx, { ...args, feedpath: 'https://x.com/b.xml', confirmToken: p.confirmToken }), /does not match/);
  assert.equal(writes(c).length, 0);
});

test('ga4 key event and custom dimension bodies', async () => {
  const c = fake('a');
  const ctx = ctxOf(c);
  const a1 = { key: 'a', property: '123', eventName: 'lead' };
  const p1 = await ga4CreateKeyEvent(ctx, a1);
  assert.equal(writes(c).length, 0);
  await ga4CreateKeyEvent(ctx, { ...a1, confirmToken: p1.confirmToken });
  const a2 = { key: 'a', property: '123', parameterName: 'plan', displayName: 'Plan' };
  const p2 = await ga4CreateCustomDimension(ctx, a2);
  await ga4CreateCustomDimension(ctx, { ...a2, confirmToken: p2.confirmToken });
  const w = writes(c);
  assert.ok(w[0].url.endsWith('/properties/123/keyEvents'));
  assert.deepEqual(w[0].body, { eventName: 'lead', countingMethod: 'ONCE_PER_EVENT' });
  assert.ok(w[1].url.endsWith('/properties/123/customDimensions'));
  assert.equal(w[1].body.scope, 'EVENT');
  assert.equal(w[1].body.parameterName, 'plan');
});

test('gtm refuses the default workspace before issuing a token', async () => {
  const c = fake('a', (m, u) => (u.endsWith('/workspaces/5') ? { name: 'Default Workspace', path: WS } : {}));
  await assert.rejects(gtmUpsert(ctxOf(c), { ...base, workspace: WS, kind: 'tag', body: { name: 'x' } }), /claude-/);
  await assert.rejects(gtmPublish(ctxOf(c), { ...base, workspace: WS, versionName: 'v' }), /claude-/);
  await assert.rejects(gtmDiscardWorkspace(ctxOf(c), { ...base, workspace: WS }), /claude-/);
  assert.equal(writes(c).length, 0);
});

test('gtm guard runs again at execution', async () => {
  let name = 'claude-2026-11-17-x';
  const c = fake('a', (m, u) => (u.endsWith('/workspaces/5') ? { name, path: WS } : {}));
  const ctx = ctxOf(c);
  const args = { ...base, workspace: WS, kind: 'tag', body: { name: 't' } };
  const p = await gtmUpsert(ctx, args);
  name = 'Default Workspace';
  await assert.rejects(gtmUpsert(ctx, { ...args, confirmToken: p.confirmToken }), /claude-/);
  assert.equal(writes(c).length, 0);
});

test('gtmUpsert new workspace: preview announces, execute creates then posts', async () => {
  const c = fake('a', (m, u) => (u.endsWith('/workspaces') ? { path: WS, name: 'x' } : {}));
  const ctx = ctxOf(c);
  const args = { ...base, workspaceSlug: 'Add GA4 tag!!', kind: 'tag', body: { name: 'GA4' } };
  const p = await gtmUpsert(ctx, args);
  assert.match(JSON.stringify(p.preview), /claude-2026-11-17-add-ga4-tag/);
  assert.equal(writes(c).length, 0);
  const r = await gtmUpsert(ctx, { ...args, confirmToken: p.confirmToken });
  const w = writes(c);
  assert.equal(w[0].url, `${V2}${CT}/workspaces`);
  assert.equal(w[0].body.name, 'claude-2026-11-17-add-ga4-tag');
  assert.equal(w[1].m, 'POST');
  assert.equal(w[1].url, `${V2}${WS}/tags`);
  assert.equal(r.result.workspace, WS);
});

test('gtmUpsert requires slug without workspace', async () => {
  await assert.rejects(gtmUpsert(ctxOf(fake('a')), { ...base, kind: 'tag', body: {} }), /workspaceSlug/);
});

test('gtmUpsert with id previews before/after and PUTs', async () => {
  const c = fake('a', (m, u) => {
    if (u.endsWith('/workspaces/5')) return { name: 'claude-2026-11-17-x', path: WS };
    if (u.endsWith('/tags/9')) return { name: 'old', tagId: '9' };
    return {};
  });
  const ctx = ctxOf(c);
  const args = { ...base, workspace: WS, kind: 'tag', id: '9', body: { name: 'new' } };
  const p = await gtmUpsert(ctx, args);
  assert.deepEqual(p.preview.before, { name: 'old', tagId: '9' });
  assert.deepEqual(p.preview.after, { name: 'new' });
  await gtmUpsert(ctx, { ...args, confirmToken: p.confirmToken });
  assert.equal(writes(c)[0].m, 'PUT');
  assert.ok(writes(c)[0].url.endsWith('/workspaces/5/tags/9'));
});

const okWs = (extra) => (m, u, b) => {
  if (u.endsWith('/workspaces/5')) return { name: 'claude-2026-11-17-x', path: WS };
  if (u.endsWith('/status')) return { workspaceChange: [{ tag: { name: 'T' } }], mergeConflict: [] };
  return extra ? extra(m, u, b) : {};
};

test('gtmPublish stops on sync conflicts', async () => {
  const c = fake('a', okWs((m, u) => (u.endsWith(':sync') ? { mergeConflict: [{ entityInWorkspace: {} }] } : {})));
  const ctx = ctxOf(c);
  const args = { ...base, workspace: WS, versionName: 'v1' };
  const p = await gtmPublish(ctx, args);
  assert.equal(p.preview.workspaceChange.length, 1);
  assert.match(JSON.stringify(p.preview), /sync/i);
  const r = await gtmPublish(ctx, { ...args, confirmToken: p.confirmToken });
  assert.equal(r.result.status, 'conflicts');
  assert.ok(!c.calls.some((x) => x.url.includes('create_version')));
});

test('gtmPublish stops on compiler error', async () => {
  const c = fake('a', okWs((m, u) => (u.endsWith(':create_version') ? { compilerError: true, containerVersion: { path: `${CT}/versions/3` } } : {})));
  const ctx = ctxOf(c);
  const args = { ...base, workspace: WS, versionName: 'v1' };
  const p = await gtmPublish(ctx, args);
  const r = await gtmPublish(ctx, { ...args, confirmToken: p.confirmToken });
  assert.equal(r.result.status, 'compiler_error');
  assert.ok(!c.calls.some((x) => x.url.endsWith(':publish')));
});

test('gtmPublish happy path: sync, create_version, publish', async () => {
  const c = fake('a', okWs((m, u) => {
    if (u.endsWith(':sync')) return { syncStatus: { mergeConflict: false, syncError: false } };
    return { containerVersion: { path: `${CT}/versions/3` } };
  }));
  const ctx = ctxOf(c);
  const args = { ...base, workspace: WS, versionName: 'v1', notes: 'n' };
  const p = await gtmPublish(ctx, args);
  await gtmPublish(ctx, { ...args, confirmToken: p.confirmToken });
  const urls = writes(c).map((x) => x.url.replace(V2, ''));
  assert.deepEqual(urls, [`${WS}:sync`, `${WS}:create_version`, `${CT}/versions/3:publish`]);
  assert.deepEqual(writes(c)[1].body, { name: 'v1', notes: 'n' });
});

test('gtmDiscardWorkspace deletes guarded workspace', async () => {
  const c = fake('a', okWs());
  const ctx = ctxOf(c);
  const p = await gtmDiscardWorkspace(ctx, { ...base, workspace: WS });
  assert.equal(writes(c).length, 0);
  await gtmDiscardWorkspace(ctx, { ...base, workspace: WS, confirmToken: p.confirmToken });
  assert.equal(writes(c)[0].m, 'DELETE');
});

test('gtmUpsert rejects id path traversal and foreign-container workspace', async () => {
  const c = fake('a', okWs());
  const ctx = ctxOf(c);
  await assert.rejects(gtmUpsert(ctx, { ...base, workspace: WS, kind: 'tag', id: '../../1/tags/9', body: { name: 'x' } }), /Invalid "id"/);
  await assert.rejects(gtmUpsert(ctx, { ...base, workspace: '5/../../1', kind: 'tag', body: { name: 'x' } }), /Invalid workspace/);
  await assert.rejects(gtmUpsert(ctx, { ...base, workspace: 'accounts/1/containers/99/workspaces/5', kind: 'tag', body: { name: 'x' } }), /Invalid workspace/);
  await assert.rejects(gtmPublish(ctx, { ...base, workspace: 'accounts/1/containers/99/workspaces/5', versionName: 'v' }), /Invalid workspace/);
  await assert.rejects(gtmDiscardWorkspace(ctx, { ...base, workspace: 'accounts/1/containers/99/workspaces/5' }), /Invalid workspace/);
  assert.equal(c.calls.length, 0);
});

test('gtmPublish refused when change list differs between preview and confirm', async () => {
  let changes = [{ tag: { name: 'T' } }];
  const c = fake('a', (m, u) => {
    if (u.endsWith('/workspaces/5')) return { name: 'claude-2026-11-17-x', path: WS, fingerprint: 'f1' };
    if (u.endsWith('/status')) return { workspaceChange: changes };
    return { containerVersion: { path: `${CT}/versions/3` } };
  });
  const ctx = ctxOf(c);
  const args = { ...base, workspace: WS, versionName: 'v1' };
  const p = await gtmPublish(ctx, args);
  changes = [{ tag: { name: 'T' } }, { tag: { name: 'sneaky' } }];
  await assert.rejects(gtmPublish(ctx, { ...args, confirmToken: p.confirmToken }), /changed since the preview/);
  assert.equal(writes(c).length, 0);
  changes = [{ tag: { name: 'T' } }];
  const r = await gtmPublish(ctx, { ...args, confirmToken: p.confirmToken });
  assert.equal(r.status, 'done');
});

test('gtmUpsert id without workspace: before from Default Workspace, creates workspace then PUTs', async () => {
  const DEF = `${CT}/workspaces/3`;
  const c = fake('a', (m, u) => {
    if (u.endsWith('/containers/2/workspaces')) return m === 'POST' ? { path: WS, name: 'x' } : { workspace: [{ name: 'Default Workspace', path: DEF }] };
    if (u.endsWith('/workspaces/3/tags/9')) return { name: 'old', tagId: '9' };
    return {};
  });
  const ctx = ctxOf(c);
  const args = { ...base, workspaceSlug: 'fix tag', kind: 'tag', id: '9', body: { name: 'new' } };
  const p = await gtmUpsert(ctx, args);
  assert.deepEqual(p.preview.before, { name: 'old', tagId: '9' });
  assert.match(JSON.stringify(p.preview), /claude-2026-11-17-fix-tag/);
  assert.equal(writes(c).length, 0);
  await gtmUpsert(ctx, { ...args, confirmToken: p.confirmToken });
  const w = writes(c);
  assert.equal(w[0].method ?? w[0].m, 'POST');
  assert.equal(w[0].body.name, 'claude-2026-11-17-fix-tag');
  assert.equal(w[1].m, 'PUT');
  assert.equal(w[1].url, `${V2}${WS}/tags/9`);
});

test('user-visible messages use MCP tool names', async () => {
  const c = fake('a', () => ({}));
  const p = await gtmUpsert(ctxOf(c), { ...base, workspaceSlug: 's', kind: 'tag', body: { name: 'x' } });
  assert.match(p.preview.summary, /gtm_publish/);
  assert.doesNotMatch(p.preview.summary, /gtmPublish/);
  const d = fake('a', (m, u) => (u.endsWith('/workspaces/5') ? { name: 'Default Workspace' } : {}));
  await assert.rejects(gtmUpsert(ctxOf(d), { ...base, workspace: WS, kind: 'tag', body: { name: 'x' } }), /gtm_upsert/);
});

test('token is bound to the resolved target: re-resolution to another resource is refused', async () => {
  const c1 = fake('a');
  const c2 = fake('b');
  const key = (k, site) => ({ key: k, clientEmail: 'x', gsc: { sites: [{ siteUrl: site }] }, ga4: { properties: [] }, gtm: { containers: [] } });
  const ctx = { clients: new Map([['a', c1], ['b', c2]]), confirm: createConfirmStore({ now: () => NOW }), now: () => NOW,
    index: { keys: [key('a', 'sc-domain:x.com')] } };
  const args = { domain: 'x.com', feedpath: 'https://x.com/s.xml' };
  const p = await gscSubmitSitemap(ctx, args);
  ctx.index = { keys: [key('b', 'sc-domain:x.com')] };
  await assert.rejects(gscSubmitSitemap(ctx, { ...args, confirmToken: p.confirmToken }), /does not match/);
  ctx.index = { keys: [key('a', 'https://x.com/')] };
  await assert.rejects(gscSubmitSitemap(ctx, { ...args, confirmToken: p.confirmToken }), /does not match/);
  assert.equal(writes(c1).length + writes(c2).length, 0);
});
