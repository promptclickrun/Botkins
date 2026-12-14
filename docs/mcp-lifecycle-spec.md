# MCP connection lifecycle and tool visibility

This page is the spec for the Epic "MCP tools that just work: persistent visibility, no cold-start drops" (task 45427c1a). It explains why MCP tools disappear from cold turns, compares how Copilot CLI/SDK, Hermes and OpenClaw handle MCP, and sets out the Botkins design and its build tasks.

Status: spec, 2026-12-08. Author: Alfie. Code citations are `promptclickrun/Botkins@afa02024` unless noted. Nothing in this page is built yet.

## 1. Problem

### Colt's bar (2026-12-08)

Configured MCP servers' tools are visible and searchable in every turn, connected or not. Connection state decides only whether a call succeeds. Nothing needs pre-warming, routines included. Failures are logged and come back as a clear error on the call.

### Root cause (Gordie's trace, confirmed against the code)

| # | What happens | Where |
|---|---|---|
| 1 | `sweep()` runs every 60 s and closes any upstream idle for more than `IDLE_MS` (15 min). The tool list lives on the connection (`Upstream.list`), and `close()` and `client.onclose` set it to null. The list is lost with the connection. | `desktop/desktop/mcp-apps.mjs` L59, L239-243, L326, L393-409, `close()` |
| 2 | `prepare()` gives a cold server `READY_MS` (10 s) to connect and list. A server that misses it goes to `markFailed()` (60 s `RETRY_MS` backoff) and is left out of `routed`. | `mcp-apps.mjs` L58, L61, L462-516 |
| 3 | A turn's MCP tools come only from `routed`. A server that missed the window is absent from the tool list and from `tool_search` for the whole turn. | `desktop/desktop/workspace.mjs` L3430, L3461-3478 |
| 4 | `tool_catalog` and `tool_catalog_fts` are filled only from built-in modules (`collectLiveToolDefinitions`). The live DB holds 165 rows and 0 MCP tools (checked 2026-12-08). `rebuildToolCatalog` deletes every row not in the built-in list. | `desktop/desktop/workspace-sqlite.mjs` L195, L2589-2650; `workspace.mjs` L2445-2519 |
| 5 | Warming happens only at launch (`warmUp`) and on chat open (`prewarm` → `warmRoute`). A routine opens no chat, so an 8 AM routine after a quiet night starts cold. | `workspace.mjs` L4132, L4151-4175; `runtime.mjs` L2163 |
| 6 | Nothing logs a server that missed the window. `Upstream.open()` also refuses to reopen once closed ("was disconnected. Try again."). | `mcp-apps.mjs` L219-222, L510-516 |

### Evidence

- `data/spans/turn-timing-2026-12-07.jsonl` and `-12-08.jsonl`: the 8:00 CT morning-brief routine (bot 664b9c9a, Botkins harness, opus), runs `901fe180` and `ad859f91`, have `phases.mcp` = 10005 ms and 10004 ms. That is `READY_MS` exactly. On Dec 5 and 6 the same routine had 2033 ms and 3368 ms, and the briefs had mail and calendar.
- `workspace.db` `run_steps` for those runs (read 2026-12-08):
  - Run `ad859f91`, `tool_search {query:"Home_Assistant", family:"Home_Assistant"}` → `total_deferred: 0`, no matches. The next search in the same turn, with no family, → `total_deferred: 94`.
  - Run `901fe180`, `tool_search {query:"*", family:"composio"}` → `total_deferred: 1` (only the built-in `request_app_connection`). The Composio server's own tools were missing.
  - Searches for Home Assistant tools returned WorkIQ and TinyFish tools instead. Home Assistant had no tools in the turn.

## 2. Research

Each claim cites a source. "Unverified" marks what the researcher couldn't confirm. Sources:

- Copilot: `github/copilot-sdk@d225d979`, `github/copilot-cli@8f47fe12` (changelog), npm `@github/copilot@1.0.122` and `@github/copilot-linux-x64@1.0.122` (the MCP core is a compiled Rust `runtime.node`; strings quoted from it), and the docs at https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-command-reference ("CLI ref").
- Hermes: `NousResearch/hermes-agent@75d0a09b`.
- OpenClaw: `openclaw/openclaw@792fc9a6` and https://docs.openclaw.ai/tools/mcp.

### 2.1 Copilot CLI / Copilot SDK

| Topic | Finding | Source |
|---|---|---|
| Lifecycle | **Eager start.** Servers start when the session starts (`tools.initializeAndValidate()`). A server with a saved snapshot "keeps connecting in the background", and "a call to one of its tools waits for the connection to finish". Connections last the whole session, and switching sessions doesn't restart them. | SDK `docs/features/mcp.md` L408-411, L762; changelog 1.0.78 |
| Reconnect | **Yes.** An expired idle Streamable HTTP session reconnects (1.0.92). A 401 during a call reconnects without asking the person, and a server that needs interactive re-auth is retried next turn (1.0.66). Transient discovery failures recover without a restart (1.0.90). Respawning a stdio process after it exits is unverified. | changelog 1.0.66, 1.0.90, 1.0.92 |
| Keepalive | **"Idle liveness probes"** exist. The interval is unverified. | changelog 1.0.107; `runtime.node` string "MCP liveness probe failed; awaiting corroboration" |
| Timeouts | Startup/discovery `timeout` defaults to 30000 ms. The connect budget is floored at 60000 ms. A slow-connection warning appears at 10000 ms. The default call timeout is unverified: the CLI ref says 30 s, changelog 1.0.115 says 180 s. Calls that keep sending progress are cancelled at 10× `timeout`. | CLI ref; changelog 1.0.115, 1.0.116 |
| Tool list cache | **Persisted to disk.** Each local server's `tools/list` result is saved as a snapshot, keyed by launch config and account, so it survives restarts. Live discovery always runs and replaces it. Entries are pruned after 14 days. Opt out with `disableToolCache` or `COPILOT_MCP_TOOL_CACHE=false`. | CLI ref "Tool snapshot caching"; changelog 1.0.115; `mcp_snapshot_runtime/cache.rs` (string in `runtime.node`) |
| list_changed | **Handled.** Copilot re-lists and refreshes the session's client. | `cli-main.js`: `d.method==="notifications/tools/list_changed"` → `sessionMcpRefreshExternalClient` |
| Deferred vs always | **Tool search is on by default.** When the tool count passes `deferThreshold` (30), MCP tools are deferred behind `tool_search_tool`. A per-server `deferTools: "auto"\|"never"` overrides this. On Anthropic models it uses the hosted regex tool search. Search covers names, descriptions and parameters (limit 5). | SDK `CHANGELOG.md` #1933; SDK `nodejs/src/types.ts` `ToolSearchConfig`, L2407 |
| Call to a down server | **Tools stay listed** from the snapshot, and a call waits for the connection. Error strings: `"MCP server not connected: "`, `"…is not connected in the current catalog"`. A failed server's status becomes `failed`, `needs-auth` or `pending`, and the session goes on. Whether a hard failure removes the tools is unverified. | `runtime.node` strings; SDK `streaming-events.md` L743 |

### 2.2 Hermes Agent

| Topic | Finding | Source |
|---|---|---|
| Lifecycle | **Eager by default.** `discover_mcp_tools()` connects every enabled server at startup. With per-server `lazy: true`, tools register from the disk cache and the server starts on the first call. One asyncio loop on a daemon thread (`mcp-event-loop`) owns every session. | `tools/mcp/manager.py` (`discover_mcp_tools`, `_ensure_lazy_server_connected`); `tools/mcp/runtime.py:353` `_ensure_mcp_loop` |
| Reconnect / backoff | Backoff starts at 1 s, doubles, caps at 60 s, with ±20% jitter. 5 reconnect retries, 3 for the first connect. After that the server is "parked" and re-probed every 300 s, backing off to 3600 s. The manager also keeps a per-server cooldown of 30 s, capped at 600 s. | `tools/mcp/models.py` L74-87; `_next_park_probe_timeout`; `_record_connect_failure` |
| Keepalive | **HTTP servers are pinged every 180 s.** Stdio is pinged only if `keepalive_interval` is set. The probe times out at 30 s and falls back to `list_tools` when `ping` is missing. A failed probe marks the server degraded and reconnects. | `connection.py` `_keepalive_probe`, `_wait_for_lifecycle_event` |
| Idle | **Opt-in stdio recycling** through `idle_timeout_seconds` or `max_lifetime_seconds`. A recycled server wakes on the next call, with 15 s to reconnect. | `_stdio_recycle_reason`; `_RECYCLED_RECONNECT_TIMEOUT` |
| Timeouts | Connect 60 s. Tool call 300 s by default, overridable per server. The error reads "MCP call timed out after X.Xs (configured timeout: Y.Ys)". | `models.py:145` `_DEFAULT_TOOL_TIMEOUT`; `runtime.py:146` |
| Tool list cache | **In memory and on disk.** Live tools sit in `tools.registry` under toolset `mcp-<server>`. Every registration also writes `~/.hermes/cache/mcp_schema_cache.json`, keyed by config fingerprint with an optional TTL. The disk cache is read only for `lazy` servers. Where a stale entry falls back to an eager connect is unverified (docs only). | `tools/mcp/schema.py:25,402` `_write_schema_cache`; `handlers.py` `_register_server_tools`; `website/docs/reference/mcp-config-reference.md` |
| list_changed | **Handled.** Hermes re-lists every page, deregisters removed tools, registers new ones and logs the diff. | `connection.py` `_make_message_handler` → `_refresh_tools` |
| Deferred vs always | **Every MCP tool may be deferred** behind `tool_search` (BM25), `tool_describe` and `tool_call`. `enabled: auto` turns this on when any deferrable tool exists. The listing budget is min(4000 tokens, 5% of context) and degrades in tiers. Core tools never defer. Per-server `tools.include` / `tools.exclude` take globs. | `tools/deferral.py` (`is_deferrable_tool_name`, `assemble_tool_defs`); `_make_tool_filter` |
| Call to a down server | **Tools vanish.** `check_fn` returns False with no live session. The result is cached 30 s, with a 60 s flap grace. A direct call asks for a reconnect and waits min(5 s, timeout). The errors read "MCP server '<name>' transport is down; reconnect requested. Do NOT retry this tool immediately…" or "…is not connected". A stdio child found dead before dispatch is respawned and the call retried once. A call cut off mid-flight is replayed only for `readOnlyHint` tools; other tools get "outcome is UNKNOWN". | `handlers.py:95` `_acquire_call_server`, `_make_check_fn`; `tools/registry.py:208-216`; `_handle_stdio_child_exited_and_retry` |

### 2.3 OpenClaw

| Topic | Finding | Source |
|---|---|---|
| Lifecycle | **Remote servers connect eagerly** and stay up. **Stdio is lazy.** One short-lived process lists the tools, shared across sessions, then exits. Each session starts its own process on the first call. Runtimes are per session, persist across turns, and are retired on reset, compaction, Stop or shutdown. At most 256 can be live. | `src/agents/agent-bundle-mcp-runtime.ts` (`startsOnFirstUse`); `agent-bundle-mcp-runtime-shared.ts` (`SESSION_MCP_MAX_LIVE_RUNTIMES`); `docs/gateway/config-extensions.md` |
| Idle | **Opt-in.** `mcp.sessionIdleTtlMs` defaults to 0 (never evict). A sweep runs every 60 s. | `resolveSessionMcpRuntimeIdleTtlMs`, `sweepIdleRuntimes` |
| Reconnect / backoff | When a transport closes, OpenClaw logs "closed; next request reconnects". Startup failures back off from 30 s, doubling to 10 min. After 3 call failures a server pauses for 60 s. An expired HTTP session (404) or repeated timeouts recycle the session. A call is never replayed. No keepalive was found (unverified). | `mcp-startup-backoff.ts`; `BUNDLE_MCP_FAILURE_THRESHOLD`, `BUNDLE_MCP_FAILURE_COOLDOWN_MS`; `runGuardedServerRequest` |
| Timeouts | Connect 30 s (`DEFAULT_CONNECTION_TIMEOUT_MS`), request 60 s (`DEFAULT_REQUEST_TIMEOUT_MS`), first listing waits up to 10 s. | `mcp-transport-config.ts`; `BUNDLE_MCP_CATALOG_LIST_TIMEOUT_MS` |
| Tool list cache | **In memory only,** per runtime plus a shared `serverCatalogs` map keyed by config fingerprint. It survives a hot reload and is lost on restart. Stdio catalogs refresh in the background after 10 min. | `agent-bundle-mcp-manager-catalog.ts` (`SERVER_CATALOG_REFRESH_MS`); docs `/tools/mcp` |
| list_changed | **Handled.** `listChanged.tools` with `autoRefresh:false`; `onChanged` calls `invalidateCatalog()`. | `mcp-catalog-listing.ts` `listenForMcpCatalogChanges` |
| Deferred vs always | **Tool search is on by default** (`tool_search`, `tool_describe`, `dispatch_action`). If every MCP tool fits in 8192 bytes, the full schemas are listed directly. Otherwise a "Deferred MCP tools" block gives each name with a compact signature. Selectors decide which tools defer. | `docs/tools/tool-search.md` |
| Call to a down server | **The last good schemas stay listed,** and a call fails loudly: `bundle-mcp server "X" is disconnected: <reason>`. The inventory shows one "server-unavailable" notice per server with its next retry time. The exception: after an OAuth failure the server's tools are hidden until sign-in. | `requireConnectedSession`, `getActiveSession`; docs `/tools/mcp` |

### 2.4 What we take from them

1. **Persist each server's tool list to disk, keyed by its config fingerprint, and serve it before connecting** (Copilot snapshots, Hermes schema cache). Botkins already has the fingerprint (`serverKey`).
2. **Keep tools listed when a server is down, and fail the call with a clear error** (Copilot, OpenClaw). We reject Hermes' "tools vanish" because it is exactly the failure Colt is reporting.
3. **Reconnect on call. Replay a call after an uncertain drop only when `readOnlyHint` is set** (Hermes, OpenClaw).
4. **Back off with a cap and jitter, and use backoff only to limit reconnect attempts, never to remove tools** (all three).
5. **Handle `tools/list_changed` with one refresh per server at a time, replacing the stored list** (all three).
6. **Keep idle eviction cheap and safe.** Closing a process is fine once the catalog no longer lives on the connection (OpenClaw has eviction off by default; Hermes recycles stdio only).

## 3. Design

### 3.1 Invariants (each is a test)

- **I1 Visible.** For every enabled server the bot may use (not `mcpOff`, policy not `off`) and that has catalog rows, every model-visible tool appears in the turn's tool list (always or deferred), and `tool_search` finds it. This holds regardless of connection, backoff, idle sweep or restart.
- **I2 Connection affects calls only.** No path from connection state (`upstreams`, `failed`, `loading`) leads into the tool list. `prepare()` no longer decides visibility.
- **I3 No pre-warm.** A turn with a populated catalog spends under 50 ms in `phases.mcp`, even with every server cold. `warm()`, `warmUp` and `warmRoute` may still connect ahead of time as an optimization, but no test or behavior may depend on them.
- **I4 Loud failures.** Every connect, list or call failure writes one log line and updates `mcp_server_state`. A failed call returns an error that names the server, says what went wrong, and says whether to retry.
- **I5 Fresh install.** Every behavior works with any user's servers. No test or default depends on Colt's Home Assistant, Composio account or keys. Tests use local fake MCP servers.

### 3.2 Persisted per-server tool list

**Storage.** New sibling tables in `workspace.db`, added by a migration in `workspace-sqlite.mjs`. They are separate from `tool_catalog` because `rebuildToolCatalog` deletes every row that isn't a built-in.

```sql
CREATE TABLE IF NOT EXISTS mcp_tool_catalog (
  server_id      TEXT NOT NULL,    -- integrations server id, "composio", or "plugin-mcp:<plugin>:<name>"
  server_key     TEXT NOT NULL,    -- serverKey(server) when listed (config fingerprint, secret refs only)
  server_name    TEXT NOT NULL,
  tool_name      TEXT NOT NULL,    -- the server's own name
  proxy_name     TEXT NOT NULL,    -- proxyName(server.name, tool.name), what the model sees
  family         TEXT NOT NULL,    -- mcpServerFamilyId(server.name), "composio" for Composio
  short_description TEXT NOT NULL,
  definition_json TEXT NOT NULL,   -- {name,title,description,inputSchema,annotations,_meta.ui}
  hash           TEXT NOT NULL,    -- sha256 of definition_json
  listed_at      INTEGER NOT NULL, -- the tools/list that last returned it
  PRIMARY KEY (server_id, tool_name)
);
CREATE INDEX IF NOT EXISTS idx_mcp_tool_catalog_proxy ON mcp_tool_catalog(proxy_name);

CREATE TABLE IF NOT EXISTS mcp_server_state (
  server_id      TEXT PRIMARY KEY,
  server_key     TEXT NOT NULL,
  last_list_at   INTEGER,          -- last successful tools/list
  last_ok_at     INTEGER,          -- last successful connect or call
  last_error     TEXT,             -- short reason, never a secret or a header
  last_error_code TEXT,            -- mcp_unreachable | mcp_auth | mcp_timeout | mcp_protocol
  last_error_at  INTEGER,
  failures       INTEGER NOT NULL DEFAULT 0,
  next_retry_at  INTEGER           -- backoff for background attempts only (3.5)
);
-- FTS5, when available, the same columns as tool_catalog_fts:
CREATE VIRTUAL TABLE IF NOT EXISTS mcp_tool_catalog_fts USING fts5(proxy_name, family, short_description, search_text);
```

**Write path.** `McpCatalog.replace(server, tools)` runs in one transaction:
- It upserts every returned tool.
- It deletes rows for that `server_id` that the list didn't return. A removed tool disappears on the next successful list, never on a failure.
- It updates `mcp_server_state.last_list_at` and `server_key`, and the FTS rows.

It is called on:
- every successful `Upstream.tools()`: turn lookups, view calls, discovery and refresh;
- `notifications/tools/list_changed`. Today the handler only nulls `list` (mcp-apps.mjs L229-237). It will start one re-list per server, sharing any re-list already in flight, then call `replace`.

**Read path.** `McpCatalog.toolsFor(server)` returns the stored rows. `Upstream.list` stays only as an in-memory copy of the last list, and the catalog is the source of truth. An in-memory map mirrors the tables, loaded at start, so a turn makes no SQLite query per server.

**Lifecycle of rows:**
- **Restart:** the rows persist.
- **Server removed** from integrations, or plugin uninstalled: its rows are deleted (`integrations` save hook and `plugins` uninstall hook).
- **Server disabled, `mcpOff` for a bot, or policy `off`:** rows are kept and not exposed.
- **Config changed** (`server_key` differs): rows are still served, marked stale in `mcp_server_state`. A background list starts at once, and its first success replaces them. A call to a tool the new server lacks returns `mcp_tool_missing` (3.3).
- **Never listed** (a new server, a fresh install): there are no rows. Settings starts a list when a server is added or edited. The first turn that finds a server with no rows waits up to `FIRST_LIST_MS` = 10 s for that server's first list. This is first contact, not warming: it happens once per server per config, and a timeout is logged and shown in Settings.
- **Staleness:** rows don't expire. A list older than 24 h gets a background refresh at the next turn that uses the server, without waiting for it.

**Turn path.** The `workspace.mjs` L3430-3478 block changes to:
1. Build `served` from `McpCatalog` for every allowed server (integrations, Composio and plugin servers), with no `await` on connections.
2. Run `mcpApps.tools(bot, chat, run, task, served)` as now. Each handler resolves the upstream lazily through `mcpApps.callTool(server, tool, args)` (3.3), not through an upstream captured at prepare time.
3. Mark `phases.mcp` after step 1.

`proactive.sourceTools` uses the routine catalog and approval policy. The host routes each connected tool so a successful result can supply a citation for that check. Annotations inform approvals and transport retries, not evidence eligibility.

### 3.3 Reconnect on call

`Upstream` becomes reusable. `open()` reconnects when `client` is null and the upstream isn't retired. `closed` means retired (settings changed, server removed), not "the connection dropped". Every call goes through `McpApps.call(server, tool, args)`:

1. **Approval** as now (`invoke`, mcp-apps.mjs L619-627).
2. **Get the connection.** `upstream(server).open()` with `OPEN_MS` = 15 s for connect plus initialize. A stdio program that won't start, a refused connection or a timeout counts as a connect failure. When the connect fails, wait 1 s and try once more. That makes **2 attempts, at most about 31 s**, and then the call fails with `mcp_unreachable`.
3. **Call** with `CALL_MS` = 120 s (unchanged) and `resetTimeoutOnProgress: true`, capped at `maxTotalTimeout` = 600 s.
4. **Drop during the call:**
   - When the server proves it never ran the call (HTTP 404 for an expired session, or a stdio process that had already exited before the request was written), reconnect once and send the call again.
   - When it is uncertain (the connection closed after the request went out), send it again only if `annotations.readOnlyHint === true`. Otherwise return `mcp_outcome_unknown`.
5. **401:** reauthorize once (already in `transport()`, mcp-apps.mjs L190-205). A second 401 returns `mcp_auth`.
6. **The tool is gone** (the server says it doesn't know the tool): refresh the catalog for that server, then return `mcp_tool_missing`.

**Error format.** Errors are thrown as `McpCallError` with `code`, `server` and `retry`. The message the model reads is one line:

```
MCP server "<name>" is unreachable: <reason> (2 attempts over <n>s). Its tools stay listed; try again in a minute or tell the person to check Settings > MCP servers.
MCP server "<name>" needs sign-in again: <reason>. Tell the person to open Settings > MCP servers > <name> and sign in.
MCP server "<name>" timed out on <tool> after <n>s.
MCP server "<name>" dropped while running <tool>; it may or may not have run. Check before you retry.
MCP server "<name>" no longer has <tool>. Its tool list was refreshed; search again.
```

`<reason>` is the transport's own message, cut to 160 characters, after the secret scrub `mcp-secret-isolation` already uses. It never contains URLs with credentials or header values.

**Logging.** Every failure writes one line to the host log (`mcp: <server> <code> <reason>`), updates `mcp_server_state`, and writes an `error` field on the call's span (`mcp-spans.mjs`). Successes update `last_ok_at` and reset `failures`.

### 3.4 Idle sweep

**The sweep stays, every 60 s, with `IDLE_MS` = 15 min.** It may close only a connection: a stdio process, or an HTTP session (best-effort `DELETE`). It may never touch `mcp_tool_catalog`, `served`, or an `Upstream`'s identity.

- After a close, the `Upstream` object stays in `upstreams` in a `cold` state, and the next call reconnects (3.3). This replaces drop-and-forget.
- Removed, disabled or re-keyed servers are retired as now.
- **No keepalive pings.** Reconnect on call covers a dead idle connection, and a sweep closes idle ones anyway. Pinging a connection we are about to close wastes requests, and each Composio ping is a billed request. If a held HTTP connection turns out stale, the server answers 404 with no side effect and step 4 retries it.
- The `plugin-mcp:` special case (L396-401) folds into the same rule.

### 3.5 Backoff

Per server, in `mcp_server_state`:
- After `failures` = n consecutive failures, `next_retry_at = now + min(30 s × 2^(n-1), 10 min) ± 20%`.
- One success resets `failures` to 0. A change to `server_key` clears backoff (as `failedKey` does now).

Backoff applies to **background work only**: the stale-list refresh, the first-contact list after a failure, and `warm()`. It never filters the tool list (I1/I2), and it never blocks a turn.

A **model's call during backoff** still tries to connect once (one attempt, `OPEN_MS`). The model asked for it, and the server may be back. Within 5 s of the last failed attempt, the call fails fast with the stored error, which stops a hot loop when a model fires several calls at a dead server.

`markFailed`, `inBackoff` and `failed` stop being used in `prepare()` and `ready()`.

### 3.6 Composio

- **Identity.** Composio is the remote HTTP server at `https://connect.composio.dev/mcp` (`composio.mjs` L17, L37-39). It is always routed through Botkins, under family `composio`. Its tool list is a small, stable set of meta-tools (search, multi-execute, manage connections), so its catalog rows rarely change.
- **Auth.** The server's API key header is held as a vault reference.
  - A rejected key (401 after one reauth) returns `mcp_auth` naming Composio and Settings > Connections.
  - An app connection that has expired inside Composio (Gmail token revoked, for example) is **not** a connection failure. It arrives as a tool result with `isError`, or as a `COMPOSIO_MANAGE_CONNECTIONS` state. It passes through as now, and `connectCards` (mcp-apps.mjs L641-667) shows a Connect card in a chat turn. Neither case removes Composio's tools.
- **Fresh install.** With no Composio configured there are no rows and no tools. Adding the server in Settings runs the first list (3.2).

### 3.7 Plugin MCP servers

- **Identity.** The id becomes `plugin-mcp:<pluginId>:<name>`; today it is `plugin-mcp:<name>`, workspace.mjs L3441, which collides when two plugins use the same server name. `server_key` comes from `serverKey(_directConfig)`.
- **Rows.** A plugin's rows are written on the first list after install, and once the catalog lands, at install time. They are deleted on uninstall and hidden while the plugin is disabled for the bot or the harness takes no plugin servers (`PLUGIN_RUNTIMES`).
- **Auth.** OAuth through `plugins.token(bot.id, …)`. An expired or refused token returns `mcp_auth` with "Tell the person to sign in to <plugin> again in Settings > Plugins."
- **Routing.** Today plugin servers go through Botkins only under Deferred (workspace.mjs L3439-3465). With the catalog they go through Botkins on every Botkins-routed turn, so I1 holds for them too.

### 3.8 Deferred vs always for MCP tools

The policy is **unchanged in kind and now stable in content.**

- `toolLoadingFor` (PR #724): `"auto"` resolves to `"deferred"` on the Botkins harness and `"always"` elsewhere.
- **Under `"deferred"`**, MCP tools default to `deferred`. `mcpServerPolicy` per bot and server (always, deferred, off) overrides that, as now. Composio's meta-tools default to `deferred`, like other servers.
- **Under `"always"`**, every allowed MCP tool is listed directly.
- **Routines and tasks:** `recentToolsForRun` still pins tools used in the last runs as `always`. With the catalog, a pinned tool exists even when its server is cold, which is the morning-brief case.
- **Why we don't adopt Copilot's 30-tool threshold or OpenClaw's 8 KB inline rule.** Both make the list depend on how many tools exist, so the list (and the prompt cache) would change whenever a server adds a tool. Botkins already defers per server, with a per-server override, and that is enough.
- **Prompt line.** The deferred prompt line (`formatDeferredPromptLine`) lists MCP servers from the catalog. A cold server is still named, so the model knows it can search for it.
- **Cache benefit.** The tool list no longer changes when a server is slow, which removes the "changes the tool list at most once" caveat (workspace.mjs L3516-3520) and its cache misses.
- **Harness-native servers.** On a harness under `"always"` that takes servers itself (Claude Code, Codex, Copilot native), servers that Botkins doesn't route are still handed over as `mcpServers`. Their lifecycle belongs to that harness; Copilot, for example, keeps its own snapshots (2.1). Botkins still lists those servers into the catalog in the background, so Settings shows their tools and status.

### 3.9 `total_deferred: 0` in the Claude gateway search

**Cause.** The cause is not an empty `session.liveDeferred`. The same turn's next search returned 94. `ClaudeDeferralRegistry.search()` (claude-defer.mjs L660-745) reports `total_deferred: candidates.length` *after* the family filter (L692-700). In run `ad859f91` the model searched `family:"Home_Assistant"`. Home Assistant had missed `READY_MS`, so no tool of family `mcp:home…` was live, and the count read 0. The count was misleading, and the real fault was root cause #2. The `family:"composio"` search on Dec 7 returned 1 for the same reason.

A second, latent gap: `search()` uses `extraTools` (the turn's deferred list) only when `liveDeferred` is empty. Its candidates are the gateway session's *live* tools, which come from the last request's tool list, so a server missing from the turn is missing from search.

**Fix.**
1. Return `total_deferred` as the count of all live deferred tools, and add `family_total` for the count after the filter.
2. When the family names a configured server with no live tools, add `unavailable: [{server, reason}]` from `mcp_server_state`, so the model reads "Home Assistant: no tools listed yet (unreachable since 07:59)" instead of silence. After 3.2 this should only happen for a server that has never listed.
3. Merge `extraTools` into candidates when they carry `mcpServer`, so search and the turn's list come from the same catalog. Apply the same count change to the bridge `tool_search` (tool-defer.mjs L523-548) for parity.

### 3.10 What is removed

- `READY_MS` gating in `prepare()`. `prepare()` becomes a thin catalog read, and the connecting moves into `call`.
- `markFailed` and `inBackoff` in the turn path.
- `Upstream.closed` meaning "never reopen" after an idle close.
- `knownTools()` reading `held.list`. It reads the catalog instead.

## 4. Build tasks

All three tasks are under Epic 45427c1a, status "later", assigned to Glory, and reviewed by Alfie. Order: **A → B → C**. B needs A's catalog, and C's regression test needs both.

### A. Persist MCP tool lists (ce0407f7)

Scope: 3.2, 3.6 identity, 3.7 identity and rows, and 3.8 prompt line.

Acceptance:
- The `mcp_tool_catalog`, `mcp_server_state` and `mcp_tool_catalog_fts` migration is idempotent. `rebuildToolCatalog` never touches the new tables.
- `replace()` runs on every successful `tools/list` and on `list_changed`. Removed tools disappear only after a successful list.
- A turn's MCP tools come from the catalog. `phases.mcp` is under 50 ms with every server cold and the catalog populated.
- Rows are deleted when a server is removed or a plugin uninstalled, kept but hidden when the server is disabled, `mcpOff` or `off`, and served while stale when the config changes.
- A first-contact list for a server with no rows waits at most 10 s and is logged on timeout.
- Plugin server ids are `plugin-mcp:<pluginId>:<name>`.

Tests:
- `test/mcp-catalog.test.mjs`, extended:
  - `persists list and survives reopen`
  - `list_changed replaces rows`
  - `failed list keeps rows`
  - `removed server deletes rows`
  - `disabled server hides rows`
  - `rekeyed server serves stale then replaces`
- `test/workspace-sqlite.test.mjs`: `mcp catalog migration idempotent and untouched by rebuildToolCatalog`.
- `test/mcp-apps.test.mjs`: `turn tools come from catalog with all upstreams cold` and `sweep never changes served tools`.

### B. Connect on call (ff3ae8f4)

Scope: 3.3, 3.4, 3.5, 3.6 auth, 3.7 auth, and 3.10.

Acceptance:
- An `Upstream` reopens after an idle close.
- Connect gets 2 attempts at 15 s each with 1 s between.
- The call timeout is 120 s, resetting on progress, with a 600 s cap.
- After a drop, the call is retried only when the server never ran it, or when the tool is read-only.
- The five error messages match 3.3, and each sets `code`.
- Every failure logs one line, updates `mcp_server_state` and puts an error on the span.
- Backoff follows 3.5. No backoff state reaches the tool list.
- The idle sweep closes connections only.
- No keepalive timers.

Tests, in `test/mcp-apps.test.mjs` with an in-process fake MCP server (stdio and streamable HTTP):
- `call reconnects after idle sweep`
- `connect retries once then mcp_unreachable`
- `401 twice gives mcp_auth`
- `expired http session (404) retried`
- `drop after send: readOnly retried, write gives mcp_outcome_unknown`
- `unknown tool refreshes catalog and gives mcp_tool_missing`
- `call during backoff tries once; within 5s fails fast`
- `backoff never hides tools`
- `failure writes log line and server state`

### C. Gateway search counts and cold-routine regression (0dd1ce69)

Scope: 3.9, plus the end-to-end regression.

Acceptance:
- `total_deferred` counts every live deferred tool, and `family_total` is added.
- A search on a family with no live tools returns `unavailable` with a reason.
- The bridge `tool_search` behaves the same.
- The regression test passes on the Botkins harness with toolLoading `"auto"` and no `warm`, `warmUp` or `prewarm` call.

Tests:
- `test/harness-claude-defer.test.mjs`: `total_deferred ignores family filter` and `family with no live tools reports unavailable`.
- `test/tool-defer.test.mjs`: `bridge search reports family_total`.
- **Regression**, new file `test/mcp-cold-routine.test.mjs`, `routine after 15+ min idle with every server cold sees and calls Home Assistant and Composio tools`:
  1. Start a workspace in a temp data folder with two local fake MCP servers: "Home Assistant" (stdio, tool `GetLiveContext`) and "Composio" (streamable HTTP, id `composio`, tools `COMPOSIO_SEARCH_TOOLS` and `COMPOSIO_MULTI_EXECUTE_TOOL`). Each fake waits 12 s before answering `initialize`, longer than the old `READY_MS`. Use fake timers, not real waits.
  2. List both once so the catalog is filled, then close the workspace and open a new one on the same folder (a restart).
  3. Advance the clock 16 min and run `sweep()`. Assert that no upstream is connected.
  4. Run one routine turn (`run.scheduleId` set, no chat opened) for a bot on the Botkins harness. Assert that `phases.mcp` is under 50 ms, both servers' proxy tools are in the turn's deferred list, and gateway `tool_search {family:"Home_Assistant"}` and `{family:"composio"}` each return their tools with `total_deferred > 0`.
  5. Call `Home_Assistant__GetLiveContext` and `composio__COMPOSIO_MULTI_EXECUTE_TOOL` through their handlers. Both connect and return the fake's result.
  6. Variant: stop the Home Assistant fake. Its tools are still listed, the call returns the `mcp_unreachable` message from 3.3, and a log line is written.

## 5. Open questions

- A plugin's servers could be listed at install time instead of on first list. That needs a short-lived connect during install. It is left to task A, and is not required by the bar.
- Copilot's default call timeout is unverified (30 s vs 180 s). It doesn't change our 120 s choice.
