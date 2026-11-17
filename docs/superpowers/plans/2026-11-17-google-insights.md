# google-insights Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A user-scope MCP server + skill that lets Claude, from any repo, find the right Google service account and query/modify Search Console, GA4 and GTM for that repo's site.

**Architecture:** Node ESM stdio MCP server. One auth/fetch layer per key (`google-auth-library` JWT + global `fetch`, injectable for tests). A discovery layer maps every key to the GSC sites / GA4 properties / GTM containers it sees and resolves a domain. Read tools run directly; write tools go through a server-side two-step confirm (preview + token). A skill teaches the analysis procedure.

**Tech Stack:** Node 26 ESM (plain JS, no build), `@modelcontextprotocol/sdk` (`McpServer`, `StdioServerTransport`, `registerTool`), `zod`, `google-auth-library`, tests with `node:test` + `node:assert/strict`.

**Spec:** `docs/superpowers/specs/2026-11-17-google-insights-design.md`

## Global Constraints

- Keys dir: env `GOOGLE_INSIGHTS_KEYS_DIR`, default `~/.secrets/google` (`os.homedir()`), every `*.json` with `type: "service_account"`.
- Private key never leaves `src/keys.js`/`src/google.js`: no tool output, log, error message or test snapshot may contain `private_key`. Keys are identified by file name (without `.json`) + `client_email`.
- Write tools: first call without `confirmToken` changes nothing and returns `{preview, confirmToken}`; only a second call with the same args + token executes. Token TTL 10 minutes, single use, bound to tool name + canonical JSON of args.
- GTM writes only in a dedicated workspace named `claude-<YYYY-MM-DD>-<slug>`; never the Default Workspace.
- Write tools carry MCP annotation `destructiveHint: true`; read tools `readOnlyHint: true`.
- Scopes: `https://www.googleapis.com/auth/webmasters`, `https://www.googleapis.com/auth/analytics.edit`, `https://www.googleapis.com/auth/analytics.readonly`, `https://www.googleapis.com/auth/tagmanager.edit.containers`, `https://www.googleapis.com/auth/tagmanager.edit.containerversions`, `https://www.googleapis.com/auth/tagmanager.publish`.
- Logs go to stderr only (stdout is the MCP channel).

## Review Focus

1. API disabled in a key's Cloud project (403 `SERVICE_DISABLED` / `accessNotConfigured`) → discovery keeps going for the other services/keys and reports API name + enable link; it must not abort `discover`.
2. A key with zero visibility on a service (empty lists, or 403 `PERMISSION_DENIED`) → reported per key with the `client_email` to add, not an error for the whole call.
3. Domain variants: `www.`, trailing slash, `https://` prefix, uppercase → all resolve to the same site; `sc-domain:` preferred over URL-prefix.
4. Write token replayed with different args, after expiry, or twice → refused with a clear message, nothing executed.
5. Malformed or non-service-account JSON in the keys dir → skipped with a warning naming the file, others still load.

---

## File Structure

```
package.json                 scripts: test, doctor, start
src/keys.js                  load keys from dir, safe public view
src/google.js                createClient(key, {fetch, getToken}) → {get, post, put, del}; error mapping
src/discover.js              discover(clients), resolve(index, domain), normalizeDomain
src/compare.js               previousPeriod(start, end), withDeltas(cur, prev, keyDims)
src/confirm.js               createConfirmStore({now, ttlMs}) → {issue, consume}
src/tools/gsc.js             gscQuery, gscInspectUrl, gscSitemaps, gscSubmitSitemap
src/tools/ga4.js             ga4Report, ga4Realtime, ga4Metadata, ga4AdminList, ga4CreateKeyEvent, ga4CreateCustomDimension
src/tools/gtm.js             gtmList, gtmUpsert, gtmPublish, gtmDiscardWorkspace
src/server.js                builds McpServer, registers tools, stdio
scripts/doctor.js            per-key API/permission check, prints table
skill/SKILL.md               copied to ~/.claude/skills/google-insights/SKILL.md
test/*.test.js
```

Every tool module exports plain async functions `(ctx, args) => result` where `ctx = { clients: Map<keyName, client>, index /* discover result */, confirm /* confirm store */ }`. `server.js` only wires them.

---

### Task 1: Scaffold, key loading, Google client

**Files:**
- Create: `package.json`, `.gitignore` (`node_modules`), `src/keys.js`, `src/google.js`
- Test: `test/keys.test.js`, `test/google.test.js`

**Interfaces:**
- Produces:
  - `loadKeys(dir?: string) => { keys: Array<{name, clientEmail, projectId, credentials}>, warnings: string[] }` — `credentials` is the raw JSON, non-enumerable property so `JSON.stringify(key)` never contains it.
  - `publicKey(key) => {name, clientEmail, projectId}`
  - `createClient(key, {fetch = globalThis.fetch, getToken} = {}) => { name, clientEmail, projectId, get(url, query?), post(url, body, query?), put(url, body), patch(url, body), del(url) }` — returns parsed JSON; throws `GoogleApiError`.
  - `class GoogleApiError extends Error { status, reason /* 'SERVICE_DISABLED'|'PERMISSION_DENIED'|'NOT_FOUND'|'OTHER' */, api /* e.g. 'searchconsole.googleapis.com' */, hint }`

- [ ] **Step 1:** `npm init -y`, set `"type": "module"`, scripts `"test": "node --test"`, `"doctor": "node scripts/doctor.js"`, `"start": "node src/server.js"`; `npm i @modelcontextprotocol/sdk zod google-auth-library`.
- [ ] **Step 2: Write failing tests** in `test/keys.test.js` using a temp dir (`fs.mkdtempSync`):
  - `loads service accounts and names them by file` — two valid files `a.json`, `b.json` → `keys.map(k=>k.name)` deep-equals `['a','b']`, `clientEmail` set.
  - `never serializes the private key` — `JSON.stringify(keys)` does not include `'PRIVATE KEY'` and `publicKey(k)` has exactly keys `name, clientEmail, projectId`.
  - `skips bad files with a warning` — `bad.json` = `{nope`, `user.json` = `{"type":"authorized_user"}` → 0 keys, `warnings.length === 2`, each warning includes the file name.
- [ ] **Step 3: Write failing tests** in `test/google.test.js` with a fake `fetch` and `getToken: async () => 'tok'`:
  - `sends bearer token and parses json` — fake fetch asserts `Authorization: 'Bearer tok'`, returns 200 `{ok:1}` → `get()` resolves `{ok:1}`.
  - `maps SERVICE_DISABLED` — 403 body `{error:{status:'PERMISSION_DENIED', details:[{reason:'SERVICE_DISABLED', metadata:{service:'tagmanager.googleapis.com', consumer:'projects/123'}}]}}` → `GoogleApiError` with `reason 'SERVICE_DISABLED'`, `api 'tagmanager.googleapis.com'`, `hint` containing `https://console.developers.google.com/apis/api/tagmanager.googleapis.com/overview?project=` + projectId.
  - `maps permission denied with the email to add` — 403 without SERVICE_DISABLED → `reason 'PERMISSION_DENIED'`, `hint` includes `clientEmail`.
  - `error never contains the private key` — `String(err) + JSON.stringify(err)` excludes `'PRIVATE KEY'`.
- [ ] **Step 4:** Run `npm test` → the new tests FAIL (module not found).
- [ ] **Step 5:** Implement `src/keys.js` and `src/google.js`. Default `getToken` uses `new JWT({email, key, scopes})` from `google-auth-library` and `jwt.getAccessToken()`, cached by the library. Query params via `URLSearchParams`.
- [ ] **Step 6:** `npm test` → PASS. Commit `feat: key loading and google client`.

### Task 2: Discovery and domain resolution

**Files:**
- Create: `src/discover.js`
- Test: `test/discover.test.js`

**Interfaces:**
- Consumes: `createClient` clients (only `.get`, `.name`, `.clientEmail`).
- Produces:
  - `normalizeDomain(input: string) => string` — lowercase host without scheme, `www.`, path, port.
  - `discover(clients: Client[]) => Promise<Index>` where `Index = { keys: Array<{ key, clientEmail, gsc: {sites:[{siteUrl, permissionLevel}]} | {error}, ga4: {properties:[{property /* 'properties/123' */, displayName, account, streams:[{name, defaultUri, measurementId}]}]} | {error}, gtm: {containers:[{path /* 'accounts/1/containers/2' */, name, publicId, domainName:[]}]} | {error} }> }` — each service's failure is caught into `{error: {reason, api, hint}}`.
  - `resolve(index, domain) => { domain, matches: Array<{key, gscSite?, ga4Property?, ga4Stream?, gtmContainer?}>, ambiguous: boolean, seen?: object }` — `seen` (what each key can see) only when no match.
- Endpoints: GSC `GET https://www.googleapis.com/webmasters/v3/sites`; GA4 `GET https://analyticsadmin.googleapis.com/v1beta/accountSummaries` then `GET .../v1beta/{property}/dataStreams`; GTM `GET https://tagmanager.googleapis.com/tagmanager/v2/accounts` then `.../{account}/containers`.

- [ ] **Step 1: Write failing tests** with fake clients returning canned JSON:
  - `normalizeDomain` table: `'https://www.Example.com/'`, `'sc-domain:example.com'`, `'example.com:443/x'` → all `'example.com'`.
  - `prefers sc-domain over url prefix` — sites `https://example.com/` and `sc-domain:example.com` → `gscSite === 'sc-domain:example.com'`.
  - `matches ga4 by stream defaultUri and gtm by domainName or name` — stream `defaultUri 'https://www.example.com'`, container `domainName ['example.com']` → both present in the match.
  - `one service failing does not stop discovery` — GTM client throws `GoogleApiError(SERVICE_DISABLED)` → that key's `gtm.error.reason === 'SERVICE_DISABLED'`, `gsc.sites` still filled.
  - `no match returns what each key sees` — `matches.length === 0`, `seen` lists site URLs per key name.
  - `ambiguous when two keys match` → `ambiguous === true`.
- [ ] **Step 2:** `npm test` → FAIL. **Step 3:** implement. **Step 4:** PASS. **Step 5:** commit `feat: discovery and domain resolution`.

### Task 3: Read tools (GSC, GA4, GTM) and period comparison

**Files:**
- Create: `src/compare.js`, `src/tools/gsc.js`, `src/tools/ga4.js`, `src/tools/gtm.js` (read functions only)
- Test: `test/compare.test.js`, `test/tools-read.test.js`

**Interfaces:**
- Consumes: `ctx.clients`, `ctx.index`, `resolve`.
- Produces:
  - `previousPeriod(start: 'YYYY-MM-DD', end) => {start, end}` — same number of days, ending the day before `start`.
  - `withDeltas(curRows, prevRows, keyFields: string[], metricFields: string[]) => rows` — each row gets `prev_<m>` and `delta_<m>`; rows only in prev appear with current 0.
  - A shared helper `target(ctx, args, service) => {client, resource}`: uses explicit ids (`siteUrl` / `property` / `containerPath` + `key`) if given, else `resolve(ctx.index, args.domain)`; throws a readable error if ambiguous/no match.
  - `gscQuery(ctx, {domain?|key+siteUrl, startDate, endDate, dimensions?, filters?, rowLimit=250, searchType='web', compare=false})` → `POST https://www.googleapis.com/webmasters/v3/sites/{enc(siteUrl)}/searchAnalytics/query`; with `compare` also runs `previousPeriod` and returns `withDeltas` rows + totals for both periods.
  - `gscInspectUrl(ctx, {domain|..., url})` → `POST https://searchconsole.googleapis.com/v1/urlInspection/index:inspect` `{inspectionUrl, siteUrl}`.
  - `gscSitemaps(ctx, {domain|...})` → `GET .../sites/{site}/sitemaps`.
  - `ga4Report(ctx, {domain|key+property, startDate, endDate, dimensions, metrics, dimensionFilter?, limit=250, compare=false})` → `POST https://analyticsdata.googleapis.com/v1beta/{property}:runReport`; flatten rows to objects keyed by dimension/metric names; `compare` as above.
  - `ga4Realtime(ctx, {..., dimensions, metrics})` → `:runRealtimeReport`; `ga4Metadata(ctx, {...})` → `GET .../{property}/metadata` (names + descriptions only); `ga4AdminList(ctx, {..., what: 'dataStreams'|'keyEvents'|'customDimensions'})` → `GET https://analyticsadmin.googleapis.com/v1beta/{property}/{what}`.
  - `gtmList(ctx, {domain|key+containerPath, what: 'workspaces'|'tags'|'triggers'|'variables'|'versions'|'status', workspace?})` — `what` other than `workspaces`/`versions` uses `workspace` or the Default Workspace; `versions` → `.../version_headers`; `status` → `.../workspaces/{id}/status`. Tag/trigger/variable output trimmed to `{id, name, type, firingTriggerId?, parameter?}`.

- [ ] **Step 1: Write failing tests:**
  - `previousPeriod('2026-11-11','2026-11-14')` → `{start:'2026-11-07', end:'2026-11-10'}`; across month boundary `('2026-11-01','2026-11-30')` → `{start:'2026-10-02', end:'2026-10-31'}`.
  - `withDeltas` — cur `[{query:'a',clicks:5}]`, prev `[{query:'a',clicks:2},{query:'b',clicks:3}]` → `a` has `delta_clicks 3`, `b` has `clicks 0, delta_clicks -3`.
  - `gscQuery encodes sc-domain site in path` — fake client records URL containing `sites/sc-domain%3Aexample.com/searchAnalytics/query`.
  - `gscQuery compare issues two requests with equal-length periods` — recorded bodies' date ranges match `previousPeriod`.
  - `ga4Report flattens rows` — canned `{dimensionHeaders:[{name:'date'}], metricHeaders:[{name:'sessions'}], rows:[{dimensionValues:[{value:'20261111'}], metricValues:[{value:'7'}]}]}` → `[{date:'20261111', sessions:7}]` (metrics as numbers).
  - `explicit ids bypass resolve` — passing `key` + `siteUrl` works with an empty index.
  - `ambiguous domain is refused with candidates`.
- [ ] **Step 2:** FAIL. **Step 3:** implement. **Step 4:** PASS. **Step 5:** commit `feat: read tools for gsc, ga4, gtm`.

### Task 4: Two-step confirm and write tools

**Files:**
- Create: `src/confirm.js`; Modify: `src/tools/gsc.js`, `src/tools/ga4.js`, `src/tools/gtm.js`
- Test: `test/confirm.test.js`, `test/tools-write.test.js`

**Interfaces:**
- Produces:
  - `createConfirmStore({now = Date.now, ttlMs = 600000}) => { issue(tool, args) => token, consume(tool, args, token) => void /* throws ConfirmError */ }` — args canonicalized (sorted keys, `confirmToken` removed) before hashing (`crypto.createHash('sha256')`); token = random 16 bytes hex.
  - `withConfirm(ctx, tool, args, previewFn, executeFn)` — no token → `{status:'preview', preview: await previewFn(), confirmToken, expiresInMinutes: 10, note: 'Show this preview to the user and call again with confirmToken only after they approve.'}`; with token → `consume` then `{status:'done', result: await executeFn()}`.
  - `gscSubmitSitemap(ctx, {domain|..., feedpath, confirmToken?})` → `PUT .../sites/{site}/sitemaps/{enc(feedpath)}`.
  - `ga4CreateKeyEvent(ctx, {..., eventName, countingMethod='ONCE_PER_EVENT', confirmToken?})` → `POST .../{property}/keyEvents`.
  - `ga4CreateCustomDimension(ctx, {..., parameterName, displayName, scope='EVENT', description?, confirmToken?})` → `POST .../{property}/customDimensions`.
  - `gtmUpsert(ctx, {..., workspace?, workspaceSlug?, kind: 'tag'|'trigger'|'variable', id?, body, confirmToken?})` — if `workspace` missing, preview says a new workspace `claude-<today>-<workspaceSlug>` will be created; execute creates it (`POST .../{container}/workspaces`) and returns its path for later calls. With `id` → `PUT .../{kind}s/{id}` (preview shows before → after JSON); without → `POST .../{kind}s`. Refuses if `workspace` is the Default Workspace (name `Default Workspace`) or not named `claude-…`.
  - `gtmPublish(ctx, {..., workspace, versionName, notes?, confirmToken?})` — preview = `GET .../{workspace}/status` change list + `mergeConflict`; if the status says the workspace is behind, preview says it will sync first. Execute: if behind → `POST {workspace}:sync`, if conflicts → stop and return them; then `POST {workspace}:create_version` and `POST {versionPath}:publish`. Same `claude-` name guard.
  - `gtmDiscardWorkspace(ctx, {..., workspace, confirmToken?})` → `DELETE {workspace}`; same guard.

- [ ] **Step 1: Write failing tests** (fake clock):
  - `token works once` — issue then consume ok; second consume throws `ConfirmError` with message containing `already used`.
  - `token bound to args` — consume with `feedpath` changed throws `does not match`.
  - `token expires` — advance clock 600001 ms → throws `expired`.
  - `preview call performs no write` — fake client records methods; `gscSubmitSitemap` without token → only GETs (or none), returns `status:'preview'`.
  - `confirmed call performs the write` → recorded `PUT` to `.../sitemaps/https%3A%2F%2Fexample.com%2Fsitemap.xml`.
  - `gtm refuses the default workspace` — `workspace` path whose GET returns `{name:'Default Workspace'}` → error before any token is issued.
  - `gtmPublish stops on sync conflicts` — sync returns `{mergeConflict:[{...}]}` → result `status:'conflicts'`, no `create_version` call recorded.
- [ ] **Step 2:** FAIL. **Step 3:** implement. **Step 4:** PASS. **Step 5:** commit `feat: confirm-gated write tools`.

### Task 5: MCP server wiring and doctor

**Files:**
- Create: `src/server.js`, `scripts/doctor.js`
- Test: `test/server.test.js`

**Interfaces:**
- Consumes: everything above.
- Produces: `buildServer({clients, confirm, discoverFn = discover}) => McpServer` (exported for tests; `server.js` when run as main loads keys, builds clients, connects `StdioServerTransport`). Discovery is lazy: first tool call that needs `ctx.index` runs it; `discover` tool with `refresh: true` reruns it.
- Tool names: `discover`, `resolve`, `gsc_query`, `gsc_inspect_url`, `gsc_sitemaps`, `ga4_report`, `ga4_realtime`, `ga4_metadata`, `ga4_admin_list`, `gtm_list` (readOnlyHint) and `gsc_submit_sitemap`, `ga4_create_key_event`, `ga4_create_custom_dimension`, `gtm_upsert`, `gtm_publish`, `gtm_discard_workspace` (destructiveHint). Each tool description says what it does in one line; write tools' description also states the two-step flow. Results returned as `{content:[{type:'text', text: JSON.stringify(result, null, 1)}]}`; errors as `isError: true` with `message` + `hint`.
- `doctor.js`: for each key, call one cheap endpoint per service (GSC sites, GA4 accountSummaries, GTM accounts) and print `key | email | GSC | GA4 | GTM` with `ok (n)` / reason + hint; exit 0 always.

- [ ] **Step 1: Write failing test** using the SDK's in-memory transport (`InMemoryTransport.createLinkedPair()` + `Client`):
  - `lists all 16 tools with correct hints` — names match the list above; every write tool has `annotations.destructiveHint === true`, every read tool `readOnlyHint === true`.
  - `discover tool output contains no private key`.
- [ ] **Step 2:** FAIL. **Step 3:** implement. **Step 4:** PASS (`npm test` all green).
- [ ] **Step 5: Live doctor** — `npm run doctor` against real keys. Expected: a row per key (3 rows). Record the output for the final report; missing APIs/permissions are reported, not fixed.
- [ ] **Step 6:** Commit `feat: mcp server and doctor`.

### Task 6: Skill, registration, live verification

**Files:**
- Create: `skill/SKILL.md`, `README.md` (install + doctor + how approvals work, short)
- Install: copy `skill/SKILL.md` to `~/.claude/skills/google-insights/SKILL.md`
- Modify (user config): `claude mcp add --scope user google-insights -- node <path-to>/google-insights/src/server.js`; `~/.claude/settings.json` `permissions.allow` += the 10 read tools as `mcp__google-insights__<name>` (write tools not added).

**SKILL.md content requirements** (frontmatter `name: google-insights`, `description` triggering on: SEO, Search Console, posizionamento, traffico, visite, GA4, Analytics, GTM, Tag Manager, conversioni, "come sta andando"; body in English, user-facing replies in the user's language):
1. Find the domain: grep the repo for site URL (`SITE_URL`, `NEXT_PUBLIC_SITE_URL`, `siteUrl`, `metadataBase`, `homepage` in package.json, README); else ask.
2. `resolve`; if a service has `error`, tell the user the hint and continue with the others.
3. Find relevant change dates (`git log` with seo/landing/sitemap/meta terms, plans, tickets); choose equal-length before/after periods; GSC end date = today − 3 days; say the periods explicitly.
4. GSC: totals with deltas, top queries/pages gaining/losing, new pages appearing, high-impression low-CTR queries, `gsc_inspect_url` for new/changed pages. GA4: organic sessions (`sessionDefaultChannelGroup = Organic Search`), landing pages, key events. GTM only if tracking is in question.
5. Report: 3-5 line summary first, then tables with deltas, low-volume caveat when clicks < ~50, concrete next steps.
6. Writes: call once for the preview, show it to the user in plain words, wait for an explicit yes, then call with `confirmToken`. Never batch-approve; never pass a token the user didn't approve. GTM: always new `claude-…` workspace.

- [ ] **Step 1:** Write `skill/SKILL.md` and `README.md`; install the skill copy.
- [ ] **Step 2:** Register the MCP server and the read-tool allow list. Verify with `claude mcp list` → `google-insights … ✓ Connected`.
- [ ] **Step 3: Live reads** — via the tools (or a small script calling `buildServer` through the in-memory client): `resolve example.com`, `gsc_query` 28 days with `compare`, `ga4_report` sessions by channel, `gtm_list tags`. Expected: real data or a clear per-service reason.
- [ ] **Step 4: Live writes** — only if `gtm_list workspaces`/containers show a container clearly named as test; otherwise run `gsc_submit_sitemap` **preview only** for example and confirm no write happened. Do not execute any write on a non-test resource.
- [ ] **Step 5:** Commit `feat: skill, readme`. Report doctor output + live results to the user.
- [ ] **Step 6: End-to-end** — answer the user's original question ("how is the SEO of example.com doing after last week's changes?") using the skill, from inside any site repo. (A fresh Claude session is needed to pick up the new MCP server; if this session can't see the tools, run the analysis through the same in-memory client script and tell the user to try the question in a new session.)
