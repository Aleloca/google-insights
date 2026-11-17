# google-insights — design

Date: 2026-11-17 · Status: draft for approval

## Why

The owner is someone who manages several sites and wants to ask, in **any** project, "how is
the SEO / traffic doing?" and get an analysis based on real Search Console, GA4 and Tag Manager
data, without re-explaining each time which key to use, which property to query, or how.

Success = in any repo, the natural-language question leads Claude to: recognize the site, pick
the right key, query the APIs, compare the right periods and return a readable analysis,
asking for confirmation only for operations that change something.

## Goals

- Access from every project to Search Console, GA4 (Data + Admin) and Tag Manager.
- Automatic project → key → property discovery, with no per-repo config file.
- Frictionless reads; writes possible but always with explicit approval.
- A skill that encodes *how* to do the analysis (not just how to call the APIs).

## Non-goals

- Google Ads, Looker Studio, BigQuery export.
- Storing historical data or building dashboards.
- Creating service accounts or enabling APIs on the user's behalf.

## Anti-goals (failure even if it "works")

- The private key ends up in output, logs, a repo, or requests to anything other than Google.
- A GTM/GA4/GSC change goes out without the user having seen and approved it.
- Publishing a GTM container with workspace changes the user did not ask Claude to make.

## Constraints

- Node >= 22. Claude Code with user-level config in `~/.claude.json`.
- Keys in `~/.secrets/google/*.json`, one per Google Cloud project; the file name is free.
  Each key has access to the GSC/GA4/GTM resources it was added to.
- The APIs must be enabled in each key's Cloud project (Search Console, Analytics Data,
  Analytics Admin, Tag Manager). They may be missing: this must be diagnosed, not assumed.
- GSC data lags by about 2-3 days; "fresh" data is not final.

## Approaches considered

- **A. User-level MCP server + skill** — chosen. Typed tools available everywhere; reads and
  writes are distinct tools, so Claude Code permissions can allow the former and prompt for
  the latter.
- B. Skill + CLI scripts — simpler, but reads and writes are indistinguishable to permissions
  and the syntax has to be remembered.
- C. Plugin packaging A — deferred: useful for installing on other machines, derivable from A later.

## The design

### Where it lives
- Code: a git repo of its own, e.g. `<path-to>/google-insights`.
- Registration: `claude mcp add --scope user google-insights -- node <path>/src/server.js`.
- Skill: `~/.claude/skills/google-insights/SKILL.md`.
- Keys directory configurable via env `GOOGLE_INSIGHTS_KEYS_DIR`, default `~/.secrets/google`.

### Stack (builder's choice, declared)
- Node ESM in plain JavaScript (no build), `@modelcontextprotocol/sdk` over stdio,
  `google-auth-library` for tokens + REST calls with `fetch` (no `googleapis`, too heavy for
  what is needed). Tests with `node:test` and a mocked fetch.

### Project discovery
- `discover` walks all keys and, for each, lists: GSC sites (`sites.list`), GA4 properties
  (`accountSummaries`), GTM containers (accounts → containers). The result is cached in memory
  for the life of the process (explicit refresh with `discover {refresh:true}`).
- `resolve {domain}` returns, for a domain, the key and matching resources: the GSC site
  (`sc-domain:` preferred over URL prefix), the GA4 property and web stream whose URL matches,
  and the GTM container whose name/domain matches. If ambiguous it returns the candidates.
- All other tools accept `domain` (resolved internally) or explicit ids.
- The key is never returned: only the file name and `client_email`.

### Read tools
- `discover`, `resolve`
- `gsc_query` — searchAnalytics with dates, dimensions (query, page, country, device, date,
  searchAppearance), filters, rowLimit; a `compare` option also runs the previous period of
  equal length and returns the deltas.
- `gsc_inspect_url`, `gsc_sitemaps`
- `ga4_report` — runReport (dimensions, metrics, filters, dates, compare); `ga4_realtime`;
  `ga4_metadata` (available dimensions/metrics); `ga4_admin_list` (data streams, key events,
  custom dimensions).
- `gtm_list` — tags, triggers, variables, versions, workspaces and workspace status (pending changes).

### Write tools (always confirm-gated)
- `gsc_submit_sitemap`
- `ga4_create_key_event`, `ga4_create_custom_dimension`
- `gtm_upsert` (tag/trigger/variable), `gtm_publish` (creates a version from the workspace and
  publishes it). **Decision: Claude always works in a dedicated workspace**, created for each
  intervention and named `claude-<date>-<short description>`, never in the default workspace.
  This way the user's manual changes are never published by mistake and there is no need to
  track "what is ours". If GTM reports that the workspace needs syncing (publications happened
  in the meantime), `gtm_publish` says so, syncs, and on conflicts stops and shows them without
  resolving them itself. After publishing, GTM closes the workspace by itself; an abandoned one
  is removed with `gtm_discard_workspace` (a write, same two-step flow).
- MCP `destructiveHint` annotations on writes. In `~/.claude/settings.json` only the read tools
  go in `allow`; write tools stay on prompt.
- **Server-enforced two-step approval** (builder's choice: Claude Code's permission prompt alone
  is not enough, because it is skipped in auto/bypass mode and shows only raw arguments). Every
  write is first called without `confirm`: the server changes nothing and returns a readable
  preview (what changes, before → after, and for GTM the full list of what will be published)
  and a short-lived `confirmToken` bound to those arguments. Only a second call with the same
  token executes. The skill requires showing the preview to the user and waiting for their yes
  between the two steps.

### Errors
Actionable messages: API not enabled → API name and link to the Cloud project console;
403 → which `client_email` to add and where; no match for the domain → list of what the key sees.

### The skill
Activates on questions about SEO, traffic, Search Console, GA4, GTM, conversions, "how is it going".
Procedure:
1. Derive the domain from the repo (`SITE_URL`/env/config/README) or ask.
2. `resolve`; if permissions/APIs are missing, say so and stop on that part.
3. Find the dates of the relevant changes (`git log`, plans/tickets) and pick the periods:
   before/after of equal length, excluding the last 3 GSC days.
4. GSC: totals, growing/declining queries and pages, new pages, CTR vs position; GA4: organic
   sessions, landing pages, conversions; GTM only if relevant.
5. Answer: summary in a few lines, numbers with deltas, caveats on low volumes, next steps.
6. Writes: show what it will do and wait for the yes.

### First run
`npm run doctor` (and the `discover` tool) checks for each key which APIs respond and what it
sees, so missing APIs and permissions can be fixed right away.

## Build and verification
During the build, real keys are used: `doctor` on all of them, real reads on every service,
registration with `claude mcp add --scope user` and read access allowed in
`~/.claude/settings.json`. Real writes only on a clearly test GTM container; if none exists,
writes are verified only up to the preview (first step), never executed. "Done" = tests with
mocked fetch green + `doctor` clean or with problems reported + the question "how is the SEO
doing?" actually works from inside a real site repo.

## Left to the builder
Internal file structure, exact shape of the tool schemas, output format (compact, meant to be
read by Claude), test details.
