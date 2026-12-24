// Moving to a backup model: what an error means, the holds ledger and its file, recent health, and whether a backup can stand in.
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { contentFilterError, isContentFilterError } from "../../../../../desktop/desktop/providers/content-filter.mjs";
import {
  ModelHealth, ModelHolds, capabilityParity, hasImages, healthFailure, holdEnds, holdKey, holdKindOf, isRequestTooLarge, normalizeBackup, sameChoice, turnNeeds,
} from "../../../../../desktop/desktop/providers/failover.mjs";
import { play } from "./run.mjs";

// The dates in words depend on the zone: fix it, and say which in the steps.
process.env.TZ = "America/Los_Angeles";
const dir = mkdtempSync(join(tmpdir(), "botkins-failover-gen-"));
const where = (path) => (typeof path === "string" ? path.replace("$tmp", dir) : path);
const H = 3_600_000;
const T0 = Date.UTC(2026, 11, 5, 12);
const call = (name, ...args) => ({ call: name, args });

const table = {
  contentFilter: (list) => list.map((each) => isContentFilterError(each)),
  filterError: (message) => {
    const error = contentFilterError(message);
    return { message: error.message, code: error.code };
  },
  holdKind: (list, provider) => list.map((each) => holdKindOf(each, provider)),
  healthFailure: (list) => list.map((each) => healthFailure(each)),
  tooLarge: (list) => list.map((each) => isRequestTooLarge(each)),
  holdKey: (list) => list.map(([kind, choice]) => holdKey(kind, choice)),
  same: (list) => list.map(([a, b]) => sameChoice(a, b)),
  backup: (list) => list.map(([backup, offered, first]) => normalizeBackup(backup, offered, first)),
  images: (list) => list.map((each) => hasImages(each)),
  needs: (list) => list.map((each) => turnNeeds(each)),
  parity: (list) => list.map(([needs, offered, runner]) => capabilityParity(needs, offered, runner)),
  ends: (list) => list.map(([until, now]) => holdEnds(until, now)),
  // A file of `count` holds that none is over, the i-th since T0 + (i * 7 mod count).
  seedCrowd: (path, count) =>
    writeFileSync(where(path), JSON.stringify({ version: 1, holds: Array.from({ length: count }, (_, i) => ({ kind: "quota", key: "model:p/m" + i, provider: "p", model: "m" + i, since: T0 + ((i * 7) % count), until: T0 + 6 * H, strikes: 1 })) })),
  seed: (path, text) => writeFileSync(where(path), text),
  text: (path) => (existsSync(where(path)) ? readFileSync(where(path), "utf8") : null),
  holds(file, now) {
    const state = { now, changes: 0 };
    state.holds = new ModelHolds(file === null ? undefined : where(file), { now: () => state.now, onChange: () => (state.changes += 1) });
    return state;
  },
  at: (ref, now) => void (ref.now = now),
  record: (ref, kind, choice, options) => ref.holds.record(kind, choice, options),
  heldFor: (ref, choice) => ref.holds.heldFor(choice),
  list: (ref) => ref.holds.list(),
  succeeded: (ref, choice) => ref.holds.succeeded(choice),
  signedIn: (ref, provider) => ref.holds.signedIn(provider),
  clearQuota: (ref, provider) => ref.holds.clearProviderQuota(provider),
  clear: (ref, key) => ref.holds.clear(key),
  reload: (ref) => void ref.holds.load(),
  changes: (ref) => ref.changes,
  size: (ref) => ref.holds.entries.size,
  health(rules) {
    const state = { now: T0 };
    state.health = new ModelHealth({ now: () => state.now, ...rules });
    return state;
  },
  healthRecord: (ref, choice, ok, now) => {
    ref.now = now;
    ref.health.record(choice, ok);
  },
  stats: (ref, choice, now) => ((ref.now = now), ref.health.stats(choice)),
  unhealthy: (ref, choice, now) => ((ref.now = now), ref.health.unhealthy(choice)),
  // `count` quota holds, one a millisecond: the i-th on model m<i> of provider p<i mod 7>.
  fillHolds: (ref, count) => {
    for (let i = 0; i < count; i++) {
      ref.now = T0 + i;
      ref.holds.record("quota", { provider: "p" + (i % 7), model: "m" + i });
    }
  },
  // `count` failures, each on a model of its own, then none of the same.
  fillHealth: (ref, count) => {
    for (let i = 0; i < count; i++) ref.health.record({ provider: "p", model: "m" + i }, false);
  },
  // `count` outcomes on one model: a good one every third, a millisecond apart from `from`.
  runHealth: (ref, choice, count, from) => {
    for (let i = 0; i < count; i++) {
      ref.now = from + i;
      ref.health.record(choice, i % 3 === 0);
    }
  },
  healthSize: (ref) => ref.health.outcomes.size,
};

const e = (message, extra = {}) => ({ message, ...extra });

export async function steps() {
  const list = [];
  const push = (...items) => list.push(...items);
  push(call("contentFilter", [
    "Provider finish_reason: content_filter", "finish_reason:\u00a0content-filter", "finish_reason content_filter", "Provider stopped with: sensitive", "The model refused to complete the request", "Provider stopped with: SAFETY", "Provider stopped with: PROHIBITED_CONTENT", "Provider stopped with: IMAGE_SAFETY", "Provider stopped with: MAX_TOKENS",
    "Provider stopped with: SAFETYX", "Provider stopped with: safety!", "Copilot declined to answer this.", "declined to answer this", "declined to answer this.\n", "x declined to answer this. more", "The response was filtered due to the prompt triggering content filter policy", "blocked by content filtering.", "blocked by the content filters", "blocked by the content filterer",
    "content_filtered", "xcontent_filter", "content-filteredx", "CONTENT FILTER", "contentFilterTriggered", "CONTENTFILTERTRIGGERED", "content management policy", "Response incomplete: content_filter", "Provider finish_reason: network_error", "rate limited", "session disconnected", "", "ſafety content ſilter", "content\u212Afilter", "contentfilter",
    "content filtering", "content filteringg", "content filters",
    { message: "x", data: { finishReason: "content_filter" } }, { message: "x", data: { finish_reason: "Content-Filtered" } }, { finishReason: "refusal" }, { message: "Request failed", data: { errorType: "content_filter" } }, { data: { errorCode: "safety" } }, { data: { providerErrorCode: "sensitive" } }, { data: { providerErrorType: "content_filter_triggered" } },
    { data: { providerErrorType: "content_filter_triggeredx" } }, { data: { errorType: "model_call", statusCode: 200 } }, { data: { contentFilterTriggered: true } }, { data: { contentFilterTriggered: "true" } }, { code: "BOTKINS_CONTENT_FILTER" }, { code: "botkins_content_filter" }, { message: "Provider finish_reason: content_filter" }, { data: { message: "blocked by content filtering" } },
    { message: 5, data: { message: ["content filter"] } }, { data: "content_filter" }, { data: null, message: "ok" }, null, 0, false, 5, [], {}, { message: "" }, ["content_filter"],
  ]));
  push(call("filterError", undefined), call("filterError", ""), call("filterError", "The provider said no."), call("filterError", null));

  const cases = [
    { status: 429 }, { statusCode: "429" }, { status: "429 " }, { data: { status: 429 } }, { data: { statusCode: 429 } }, { status: null, statusCode: 429 }, { status: 500, statusCode: 429 }, { status: 401 }, { statusCode: 401 }, { status: " 401" }, { status: 402 },
    e("429 Too Many Requests"), e("error 4290"), e("a429b"), e("code=429."), e("You exceeded your current quota, please check your plan and billing details."), e("Rate limit reached for gpt-x in organization"), e("RATE-LIMITED"), e("rate_limits"), e("ratelimit exceeded"), e("rate limiting"), e("rate  limit"),
    e("You've hit your usage limit. Try again later."), e("You have reached the weekly limit"), e("It has hit its session limit"), e("you hit your limit"), e("Usage limit"), e("out of credits"), e("Out of premium requests"), e("premium model allowance"), e("premium request quota"), e("RESOURCE_EXHAUSTED: quota"), e("resource exhausted"),
    e("insufficient quota"), e("Insufficient_Quota"), e("quota exceeded"), e("quota reached"), e("quota almost"), e("exceeded the rate"), e("exceeded your usage"), e("exceeded the current limit"),
    e("Too many requests"), e("too  many requests"),
    { code: "insufficient_quota" }, { code: "RATE_LIMIT" }, { code: "rate_limit_error" }, { code: "rate_limit_exceeded" }, { code: "rate_limit_exceeded2" }, { code: "usage_limit_reached" }, { code: "usage_limit" }, { type: "too_many_requests" }, { type: "resource_exhausted" }, { data: { errorType: "rate_limit", statusCode: 429 } }, { data: { errorCode: "quota_exceeded" } }, { data: { providerErrorCode: "rate_limit" } }, { data: { providerErrorType: "usage_limit" } },
    { code: 429 }, { code: ["rate_limit"] },
    e("Request failed", { status: 401 }), e("Claude isn't signed in. Open Settings › Model providers and sign in to Claude."), e("authentication_error: invalid x-api-key"), e("Your refresh token has expired"), e("The OAuth token was revoked"), e("token expired"), e("tokens expired"), e("session has expired"), e("sign-in expired"), e("sign in has been revoked"), e("credentials is no longer valid"),
    e("Unauthorized"), e("unauthorised"), e("Authentication failed"), e("authentication required"), e("authentication_error"), e("not signed in"), e("Not logged in"), e("sign in again"), e("signed out first"), e("Please run /login"), e("please run /login now"), e("invalid api key"), e("Invalid API-key"), e("invalid x-api-key"), e("invalid token"), e("invalid bearer"), e("invalid credentials"), e("401"), e("a401"), e("error 401:"), e("revoked"), e("signed out"), e("you were Signed Out"), e("sign out"),
    { code: "authentication_error" }, { code: "unauthorized" }, { code: "INVALID_API_KEY" }, { code: "token_expired" }, { code: "auth_expired" }, { code: "not_authenticated" }, { code: "signed_out" }, { code: "needs-auth" }, { code: "needs_auth" }, { data: { errorType: "authentication_error" } }, { data: { errorCode: "signed_out" } },
    e("401-like: unauthorized burst", { status: 429 }), e("Too many requests while signed in; rate limit"), e("rate limit and revoked"), e("revoked", { code: "rate_limit" }),
    e("Provider finish_reason: content_filter"), e("session disconnected"), e("ECONNRESET"), e("Provider stopped with: MAX_TOKENS"), e("content filter, 429", { status: 429 }), e("billing_error"), e("credits_required"), e("out of extra usage"), e("credit balance is too low"), e("extra usage limit"), e("extra usage is disabled"), e("429: out of credits"), e("429 Too Many Requests"),
    { status: 402, message: "x" }, { code: "billing_error" }, { code: "credits_required" }, { data: { code: "billing_error" } }, { type: "billing_error", status: 429 },
    "429 Too Many Requests", "Unauthorized", "plain text", "", null, undefined, 0, 429, [], {}, { data: { error: "rate limit" } }, { data: { error: { message: "rate limit" } } }, { data: { error: { message: 5 } } }, { data: { message: "revoked" } }, { message: "", data: { message: "429" } }, { data: { error: 7 } }, { message: ["429"] }, { message: "ok", data: { error: "unauthorized" } },
    { status: "oops", message: "rate limit" }, { status: [429] }, { status: [401, 2] }, { status: true }, { status: {} }, { status: "0x1ad" },
  ];
  // What a provider changes: Claude's billing words and codes, and the plain 402.
  const claudeCases = cases.filter((each) => /billing|credit|extra usage|429|402|401|usage limit/i.test(JSON.stringify(each))).slice(0, 24);
  push(call("holdKind", cases, undefined), call("holdKind", claudeCases, "claude"), call("holdKind", claudeCases.slice(0, 8), "copilot"));
  push(call("healthFailure", [...cases.slice(0, 40), e("aborted"), e("The turn was stopped"), e("Cancelled by the user"), e("cancelled by the user."), e("canceled by the user"), e("abortedx"), e("this was aborted"), e("not abort"), { code: "aborted" }, { code: "ABORT" }, { code: "stopped" }, { code: "cancelled" }, { code: "canceled" }, { code: "cancel" }, { type: "abort" },
    e("request entity too large"), { status: 413 }, e("boom"), e("content filter"), "boom", "aborted", "", null, {}, 0]));
  push(call("tooLarge", [{ status: 413 }, { status: "413" }, { statusCode: 413 }, { data: { status: 413 } }, { data: { statusCode: "413" } }, { status: 4130 }, { status: 412 }, { status: null, statusCode: 413 }, { code: "request_too_large" }, { type: "PAYLOAD_TOO_LARGE" }, { data: { code: "entity_too_large" } }, { data: { errorType: "request_too_large" } }, { code: 7, type: "payload_too_large" },
    e("HTTP 413"), e("a413"), e("4130"), e("error 413: x"), e("Request Entity Too Large"), e("payload too large"), e("content too large"), e("request_too_large"), e("the request is too large"), e("Too large"), { message: 5, data: { message: "payload too large" } }, { data: { error: "payload too large" } }, { data: { error: { message: "payload too large" } } },
    "413", "payload too large", "", null, undefined, 0, {}, []]));
  push(call("holdKey", [["quota", { provider: "claude", model: "opus" }], ["signed_out", { provider: "claude", model: "opus" }], ["quota", { provider: "a" }], ["quota", {}], ["quota", null], ["signed_out", null], ["other", { provider: "p", model: "m" }], ["quota", { provider: 5, model: 7 }], ["quota", { provider: null, model: null }], ["signed_out", { provider: "p/q" }]]));
  push(call("same", [[{ provider: "a", model: "m" }, { provider: "a", model: "m" }], [{ provider: "a", model: "m" }, { provider: "b", model: "m" }], [{ model: "m" }, { provider: "", model: "m" }], [{ model: "m" }, { provider: null, model: "m" }], [{ provider: "a" }, { provider: "a" }], [{ provider: "a", model: null }, { provider: "a" }], [null, { model: "m" }], [{ model: "m" }, undefined], [{}, {}], [{ model: "m" }, { model: "n" }], [0, 0], ["x", "x"], [{ provider: 5, model: "m" }, { provider: "5", model: "m" }]]));

  const offered = { provider: "claude", source: "key", efforts: ["low", "high"], fastModes: { on: true, auto: false, x: 1 } };
  push(call("backup", [
    [{ model: "m" }, null, {}], [{ model: "m" }, undefined, undefined], [{ model: "m", provider: "p", source: "s" }, {}, {}], [{ model: "m", provider: "p" }, offered, {}], [{ model: "m" }, offered, { reasoningEffort: "high", fastMode: "on" }], [{ model: "m" }, offered, { reasoningEffort: "max", fastMode: "auto" }], [{ model: "m" }, offered, { reasoningEffort: "low", fastMode: "off" }],
    [{ model: "m", reasoningEffort: "low", fastMode: "on" }, offered, { reasoningEffort: "high", fastMode: "x" }], [{ model: "m", reasoningEffort: null }, offered, { reasoningEffort: "low" }], [{ model: "m", fastMode: "" }, offered, { fastMode: "on" }], [{ model: "m" }, { efforts: "high" }, { reasoningEffort: "h" }], [{ model: "m" }, { efforts: ["high"] }, { reasoningEffort: "high" }], [{ model: "m" }, { fastModes: { on: 0 } }, { fastMode: "on" }],
    [{}, { provider: "", source: "" }, {}], [{ model: "m", provider: "p" }, { provider: "" }, {}], [{ model: "m", provider: "p" }, { provider: null }, {}], [{ model: null }, null, {}], [{ model: "m" }, { source: "k" }, { fastMode: 5 }],
  ]));
  push(call("images", [[{ mime: "image/png" }, { type: "image/x" }, { name: "a.PNG" }, { path: "/x/a.JPeG" }, { path: "a.tif" }, { path: "a.tiff" }, { path: "a.tiffx" }, { path: "a.png.txt" }, { name: "a.heic" }, { kind: "directory", path: "a.png" }, { kind: "directory", mime: "image/png" }, { mime: "text/plain", path: "a.png" }, { mime: "", name: "a.gif" }, { mime: null, type: "image/", name: "" }, null, 5, "a.png", {}].map((each) => [each]).map(([each]) => [each]), ].flat().map((each) => each)));
  const attachments = [[], null, undefined, "x", {}, [null], [0, ""], [{}], [{ mime: "image/png" }], [{ name: "a.txt" }, { path: "b.webp" }], [{ kind: "directory", name: "x.png" }, { kind: "file", mime: 5 }], [{ type: "image/jpeg", path: "a.txt" }], [{ path: "x.PNG\n" }], [{ path: "x.pngx" }, { name: "x.bmp" }]];
  list.pop();
  push(call("images", attachments));
  const needsCases = [{}, undefined, { tools: [], mcpServers: [], files: false }, { tools: ["Read", "browser_open", "computer_click"] }, { tools: [{ name: "browser_x" }, { name: "" }, null, 5, {}, { name: 9 }, "computer_"] }, { tools: [], mcpServers: ["a", "b", "a"] }, { tools: ["x"], mcpServers: [], files: true, images: true }, { files: null, images: 1 }, { files: 0 }, { files: "" }, { files: undefined, images: "yes" }, { tools: ["Browser_x", " browser_y", "xbrowser_"], mcpServers: [1, "1", 1] }, { tools: [], mcpServers: [null] }];
  push(call("needs", needsCases));
  const need = (over) => ({ tools: false, browser: false, computer: false, mcpServers: [], files: false, images: false, ...over });
  const good = { available: true, name: "Opus" };
  push(call("parity", [
    [need({}), good, {}], [need({}), { available: false }, {}], [need({}), null, {}], [need({ tools: true }), { ...good, tools: false }, {}], [need({ tools: true }), { ...good, tools: true }, {}], [need({ files: true }), good, { capabilities: { files: false } }], [need({ files: true }), good, { capabilities: { files: true } }], [need({ files: true }), good, { capabilities: {} }], [need({ files: true }), good, undefined],
    [need({ mcpServers: ["a", "b"] }), good, { capabilities: { mcp: false } }], [need({ mcpServers: ["a"] }), { ...good, tools: false }, {}], [need({ mcpServers: ["a"] }), good, {}], [need({ browser: true }), good, { capabilities: { tools: false } }], [need({ browser: true }), { ...good, tools: false }, {}], [need({ computer: true }), good, { capabilities: { tools: false } }], [need({ images: true }), { ...good, vision: false }, {}], [need({ images: true }), { ...good, vision: true }, {}], [need({ images: true }), good, {}],
    [need({ tools: true, files: true, mcpServers: ["m"], browser: true, computer: true, images: true }), { available: false, id: "x1", tools: false, vision: false }, { capabilities: { files: false, mcp: false, tools: false } }], [need({ tools: true, files: true, images: true }), { available: false, tools: false, vision: false }, { capabilities: { files: false } }], [need({ images: true, files: true }), { name: "Sonnet", available: 1, vision: false }, { capabilities: { files: false } }], [need({ browser: true }), { available: true, id: 7, tools: false }, {}], [need({ files: true }), { available: true, name: null, id: null }, { capabilities: { files: false } }], [{}, { available: true }, {}],
  ]));
  const ends = [[T0, T0], [T0 - 1, T0], [T0 + 1, T0], [T0 + 60_000, T0], [T0 + 60_001, T0], [T0 + 29 * 60_000, T0], [T0 + 30 * 60_000, T0], [T0 + 89 * 60_000, T0], [T0 + 90 * 60_000, T0], [T0 + 6 * H, T0], [T0 + 47 * H, T0], [T0 + 47.5 * H, T0], [T0 + 48 * H, T0], [T0 + 49 * H + 12345, T0], [Date.UTC(2027, 0, 1, 3), T0 - 100 * H], [Date.UTC(2026, 11, 31, 23, 59), T0 - 100 * H], [Date.UTC(2026, 2, 8, 9, 59), Date.UTC(2026, 2, 1)], [Date.UTC(2026, 6, 4, 6, 59), Date.UTC(2026, 6, 1)], [Date.UTC(2026, 6, 4, 7, 0), Date.UTC(2026, 6, 1)], [T0 + 40.5 * 24 * H, T0], [T0 + 1.5, T0]];
  push(call("ends", ends));

  // The ledger, with its file.
  push(call("seed", "$tmp/none.json", ""));
  list.pop();
  push({ call: "holds", args: [null, T0], id: "mem" });
  push({ call: "holds", args: ["$tmp/sub/holds.json", T0], id: "h" });
  const claude = { provider: "claude", model: "claude-opus-5-5" };
  const codex = { provider: "codex", model: "gpt-6" };
  const gem = { provider: "copilot", model: "gemini-4" };
  push(call("text", "$tmp/sub/holds.json"), call("record", { $obj: "h" }, "quota", codex, undefined), call("text", "$tmp/sub/holds.json"), call("changes", { $obj: "h" }));
  push(call("record", { $obj: "h" }, "quota", codex, { reason: "r".repeat(400) }), call("record", { $obj: "h" }, "quota", gem, { reason: "" }), call("record", { $obj: "h" }, "quota", claude, {}));
  push(call("record", { $obj: "h" }, "quota", claude, { resetAt: T0 + 2 * H }), call("record", { $obj: "h" }, "quota", { provider: "claude", model: "other" }, { resetAt: T0 - 5, reason: "old reset" }), call("record", { $obj: "h" }, "quota", { provider: "claude", model: "third" }, { resetAt: "soon" }));
  push(call("record", { $obj: "h" }, "signed_out", { provider: "copilot" }, { reason: "token expired" }), call("record", { $obj: "h" }, "signed_out", { provider: "copilot" }, undefined));
  push(call("record", { $obj: "h" }, "weird", codex, undefined), call("record", { $obj: "h" }, "quota", {}, undefined), call("record", { $obj: "h" }, "quota", null, undefined), call("record", { $obj: "h" }, "quota", { provider: "" }, undefined), call("record", { $obj: "h" }, "quota", { provider: "nomodel" }, undefined));
  push(call("heldFor", { $obj: "h" }, codex), call("heldFor", { $obj: "h" }, { provider: "codex", model: "other" }), call("heldFor", { $obj: "h" }, { provider: "copilot", model: "anything" }), call("heldFor", { $obj: "h" }, {}), call("heldFor", { $obj: "h" }, null), call("heldFor", { $obj: "h" }, claude));
  push(call("list", { $obj: "h" }), call("text", "$tmp/sub/holds.json"));
  push(call("at", { $obj: "h" }, T0 + 61_000), call("heldFor", { $obj: "h" }, claude), call("list", { $obj: "h" }));
  push(call("at", { $obj: "h" }, T0 + 7 * H), call("list", { $obj: "h" }), call("changes", { $obj: "h" }), call("text", "$tmp/sub/holds.json"));
  push(call("record", { $obj: "h" }, "signed_out", { provider: "copilot" }, undefined), call("at", { $obj: "h" }, T0 + 40 * H), call("heldFor", { $obj: "h" }, gem), call("record", { $obj: "h" }, "signed_out", { provider: "copilot" }, undefined));
  push(call("succeeded", { $obj: "h" }, gem), call("succeeded", { $obj: "h" }, gem), call("succeeded", { $obj: "h" }, {}), call("signedIn", { $obj: "h" }, "copilot"), call("signedIn", { $obj: "h" }, "claude"));
  push(call("record", { $obj: "h" }, "quota", codex, undefined), call("record", { $obj: "h" }, "quota", gem, undefined), call("clearQuota", { $obj: "h" }, "codex"), call("clearQuota", { $obj: "h" }, "codex"), call("clearQuota", { $obj: "h" }, ""), call("clearQuota", { $obj: "h" }, undefined));
  push(call("clear", { $obj: "h" }, "model:copilot/gemini-4"), call("clear", { $obj: "h" }, "model:copilot/gemini-4"), call("list", { $obj: "h" }));
  // The file is read again, damaged or not.
  push(call("record", { $obj: "h" }, "quota", codex, { reason: "again" }), call("reload", { $obj: "h" }), call("list", { $obj: "h" }));
  const old = { version: 1, holds: [
    { kind: "quota", key: "model:claude/old", provider: "claude", model: "old", since: T0, until: T0 + 6 * H, strikes: 1 },
    { kind: "quota", key: "model:claude/reset", provider: "claude", model: "reset", since: T0, until: T0 + 6 * H, strikes: 1, resetAt: T0 + 3 * H },
    { kind: "quota", key: "model:codex/gpt", provider: "codex", model: "gpt", since: T0, until: T0 + 6 * H, strikes: 2, extra: { kept: true } },
    { kind: "quota", key: "model:codex/ended", provider: "codex", model: "ended", since: T0 - 7 * H, until: T0 - 1, strikes: 1 },
    { kind: "signed_out", key: "provider:copilot", provider: "copilot", since: T0 - 25 * H, until: T0 - H, strikes: 1 },
    { kind: "signed_out", key: "provider:gone", provider: "gone", since: T0 - 60 * 24 * H, until: T0 - 31 * 24 * H, strikes: 1 },
    { kind: "quota", key: "model:bad/1", provider: "bad", since: "x", until: T0 + H },
    { kind: "weird", key: "model:bad/2", provider: "bad", since: T0, until: T0 + H },
    { kind: "quota", key: 5, provider: "bad", since: T0, until: T0 + H }, { kind: "quota", key: "model:bad/3", since: T0, until: T0 + H }, null, 5, [], "x",
    { kind: "quota", key: "model:codex/gpt", provider: "codex", model: "gpt", since: T0 + 5, until: T0 + 6 * H, strikes: 9 },
  ] };
  push(call("seed", "$tmp/old.json", JSON.stringify(old)), { call: "holds", args: ["$tmp/old.json", T0 + 1000], id: "old" }, call("list", { $obj: "old" }), call("size", { $obj: "old" }), call("text", "$tmp/old.json"), call("changes", { $obj: "old" }));
  push(call("record", { $obj: "old" }, "quota", { provider: "codex", model: "gpt" }, undefined), call("text", "$tmp/old.json"));
  for (const [name, text] of [["bad", "{not json"], ["empty", ""], ["list", "[]"], ["holds", '{"holds":5}'], ["null", "null"]]) {
    push(call("seed", `$tmp/${name}.json`, text), { call: "holds", args: [`$tmp/${name}.json`, T0], id: name }, call("list", { $obj: name }), call("record", { $obj: name }, "quota", codex, undefined), call("text", `$tmp/${name}.json`));
  }
  push({ call: "holds", args: ["$tmp/missing.json", T0], id: "missing" }, call("list", { $obj: "missing" }), call("text", "$tmp/missing.json"));
  push(call("record", { $obj: "mem" }, "quota", codex, undefined), call("list", { $obj: "mem" }), call("changes", { $obj: "mem" }));
  // A ledger keeps 200 entries: the oldest go first.
  push({ call: "holds", args: ["$tmp/many.json", T0], id: "many" });
  push(call("fillHolds", { $obj: "many" }, 203));
  push(call("size", { $obj: "many" }));
  // The stored file past the limit.
  push(call("seedCrowd", "$tmp/crowd.json", 203), { call: "holds", args: ["$tmp/crowd.json", T0], id: "crowd" }, call("size", { $obj: "crowd" }));

  // Health.
  const a = { provider: "claude", model: "opus" };
  const b = { provider: "codex", model: "gpt" };
  push({ call: "health", args: [undefined], id: "hl" });
  push(call("stats", { $obj: "hl" }, a, T0), call("unhealthy", { $obj: "hl" }, a, T0));
  for (const [choice, ok, at] of [[a, true, T0], [a, false, T0 + 1000], [a, false, T0 + 2000]]) push(call("healthRecord", { $obj: "hl" }, choice, ok, at));
  push(call("stats", { $obj: "hl" }, a, T0 + 3000), call("unhealthy", { $obj: "hl" }, a, T0 + 3000));
  push(call("healthRecord", { $obj: "hl" }, a, false, T0 + 4000), call("unhealthy", { $obj: "hl" }, a, T0 + 5000), call("healthRecord", { $obj: "hl" }, a, true, T0 + 5000), call("healthRecord", { $obj: "hl" }, a, true, T0 + 5000), call("unhealthy", { $obj: "hl" }, a, T0 + 6000), call("stats", { $obj: "hl" }, a, T0 + 6000));
  push(call("unhealthy", { $obj: "hl" }, a, T0 + 30 * 60_000 + 1000), call("stats", { $obj: "hl" }, a, T0 + 30 * 60_000 + 1000), call("stats", { $obj: "hl" }, a, T0 + 30 * 60_000 + 4000), call("stats", { $obj: "hl" }, a, T0 + 30 * 60_000 + 4001));
  push(call("stats", { $obj: "hl" }, b, T0), call("unhealthy", { $obj: "hl" }, b, T0), call("stats", { $obj: "hl" }, {}, T0), call("unhealthy", { $obj: "hl" }, null, T0), call("stats", { $obj: "hl" }, { provider: "x" }, T0));
  push(call("runHealth", { $obj: "hl" }, b, 25, T0 + 100_000));
  push(call("stats", { $obj: "hl" }, b, T0 + 200_000), call("unhealthy", { $obj: "hl" }, b, T0 + 200_000));
  for (let i = 0; i < 3; i++) push(call("healthRecord", { $obj: "hl" }, { provider: "t", model: "third" }, false, T0 + 300_000 + i));
  push(call("unhealthy", { $obj: "hl" }, { provider: "t", model: "third" }, T0 + 300_010), call("healthRecord", { $obj: "hl" }, {}, false, T0), call("healthRecord", { $obj: "hl" }, { provider: "x" }, false, T0), call("healthSize", { $obj: "hl" }));
  push({ call: "health", args: [{ window: 4, maxAgeMs: 1000, errorRate: 0.75, minSamples: 2 }], id: "h2" });
  for (const [ok, at] of [[false, 0], [false, 100], [true, 200], [false, 300], [false, 400]]) push(call("healthRecord", { $obj: "h2" }, a, ok, T0 + at));
  push(call("stats", { $obj: "h2" }, a, T0 + 500), call("unhealthy", { $obj: "h2" }, a, T0 + 500), call("unhealthy", { $obj: "h2" }, a, T0 + 1250), call("stats", { $obj: "h2" }, a, T0 + 1300));
  push({ call: "health", args: [undefined], id: "h3" });
  push(call("fillHealth", { $obj: "h3" }, 205));
  push(call("healthSize", { $obj: "h3" }), call("stats", { $obj: "h3" }, { provider: "p", model: "m0" }, T0), call("stats", { $obj: "h3" }, { provider: "p", model: "m5" }, T0));
  try {
    return await play(list, table);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
