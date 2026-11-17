---
name: google-insights
description: Use for SEO, Search Console, posizionamento, traffico, visite, GA4, Google Analytics, GTM, Tag Manager, conversioni, indicizzazione, or questions like "come sta andando la SEO / il sito" and "how is the site doing". Reads (and, with explicit approval, writes) Google Search Console, GA4 and Tag Manager data through the google-insights MCP server. Works in any repo.
---

# google-insights

Tools are exposed as `mcp__google-insights__<name>`. Write all user-facing replies in the user's language; this file is English.

Read tools: `discover`, `resolve`, `gsc_query`, `gsc_inspect_url`, `gsc_sitemaps`, `ga4_report`, `ga4_realtime`, `ga4_metadata`, `ga4_admin_list`, `gtm_list`.
Write tools (two-step, need approval): `gsc_submit_sitemap`, `ga4_create_key_event`, `ga4_create_custom_dimension`, `gtm_upsert`, `gtm_publish`, `gtm_discard_workspace`.

## 1. Find the domain
Grep the current repo for the site URL: `SITE_URL`, `NEXT_PUBLIC_SITE_URL`, `siteUrl`, `metadataBase`, `homepage` in package.json, the README. If nothing is found, ask the user.

```
grep -rIn -E "SITE_URL|siteUrl|metadataBase|canonical" --exclude-dir=node_modules --exclude-dir=.git . | head
```

## 2. Resolve
Call `resolve` with the domain. It returns, per key, the GSC site, GA4 property and GTM container covering it.
- Check the `errors` field of the result (`[{key, service, reason, api, hint}]`), also when something matched: for each entry tell the user its `hint`, then continue with the other services. A service listed there may hide a resource that would otherwise match.
- Nothing found at all: call `discover`, show the user what each key can see, and ask which resource to use. Then pass `siteUrl` / `property` / `containerPath` (and `key` if several keys match) explicitly.

## 3. Choose periods
- Find the relevant change dates: `git log --since=... --date=short --oneline -i --grep="seo\|landing\|sitemap\|meta\|title\|schema"`, plus plans/tickets the user mentions.
- GSC data lags: end date = today minus 3 days. Use equal-length "before" and "after" windows around the change (`compare: true` uses the equal-length preceding period).
- State the exact periods in the answer, always.
- If the change is under 7 days old, warn that data is thin and Google may not have recrawled yet; suggest `gsc_inspect_url` on the changed pages.

## 4. "How is SEO going" - calls to make
1. `gsc_query` dimensions `[]`, `compare: true`: totals (clicks, impressions, CTR, position) with deltas.
2. `gsc_query` dimensions `["page"]`, `compare: true`: pages gaining/losing; spot new pages appearing.
3. `gsc_query` dimensions `["query"]`, `compare: true`: top queries gaining/losing; high-impression, low-CTR queries.
4. `gsc_inspect_url` on new or changed pages (indexed? last crawl? canonical?).
5. `ga4_report` `compare: true`, dimensions `["landingPage"]`, metrics `["sessions"]` (add key events/conversions if relevant), with the filter below. `dimensionFilter` is passed straight to the GA4 Data API:
   ```json
   {"filter":{"fieldName":"sessionDefaultChannelGroup","stringFilter":{"matchType":"EXACT","value":"Organic Search"}}}
   ```
   Also `ga4_report` by `sessionDefaultChannelGroup` for channel mix when useful. Use `ga4_metadata` if unsure of a field name.
6. GTM (`gtm_list` tags/triggers) only when tracking itself is in question (missing events, odd numbers).

## 5. Report
- 3-5 line summary first: what changed, by how much, what it likely means.
- Then tables with absolute values and deltas (absolute and %).
- Caveat low volume: below roughly 50 clicks, differences are noise.
- Caveat top-N: `rowLimit`/`limit` apply to each period separately, so rows near the top-N edge can look new or lost. Raise `rowLimit` (e.g. 1000) before concluding that a page or query is new or lost.
- Caveat ratio metrics (position, CTR): a row missing in one period has `null` for that period's value and delta (counts stay 0); do not read it as a change.
- End with concrete next steps.

## Write rules
1. Call the write tool once with no `confirmToken`: it returns `status: 'preview'` and a `confirmToken`; nothing is changed.
2. Explain the preview to the user in plain words (what will be created/changed, where) and wait for an explicit yes.
3. Only then repeat the identical arguments plus `confirmToken`.
4. Never reuse a token for another action or a second time without a new explicit yes. Never batch-approve several writes, never pass a token the user did not approve.
5. If the result says the state "changed since the preview", nothing was executed: call again without a token, re-show the new preview, ask again.
6. GTM: always work in a new `claude-...` workspace (pass `workspaceSlug`; never edit the default workspace). To update an existing entity, pass its numeric `id` with `workspaceSlug`: the current state is read from the Default Workspace and the change lands in a new `claude-` workspace. `gtm_publish` / `gtm_discard_workspace` only act on `claude-*` workspaces; publishing needs its own explicit yes.
7. An error result carries `message`, `reason`, `hint`: report the hint to the user.
