// The marks beside the typing dots (src/shared/liveMark.ts) and the bubble as a control (src/LiveSegment.tsx).
import test from "node:test";
import assert from "node:assert/strict";
import { unlinkSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { build } from "esbuild";
import { activeCalls, bubbleSize, groupMarks, liveMark, liveMarks, markLeft, markWords } from "../src/shared/liveMark.ts";

globalThis.window ??= { botkins: {} };
const outFile = join(new URL(".", import.meta.url).pathname, `.live-mark-bundle-${process.pid}.mjs`);
await build({
  stdin: { contents: `export { LiveSegment, Reconnecting } from "./LiveSegment"; export { Ripple } from "./Ripple";`, resolveDir: new URL("../src/", import.meta.url).pathname, loader: "ts" },
  outfile: outFile, bundle: true, format: "esm", platform: "node", jsx: "automatic", loader: { ".css": "empty", ".woff2": "empty", ".ttf": "empty" },
  external: ["react", "react-dom", "react-dom/server", "react/jsx-runtime"],
  // Both lead to modules only Vite can load. What counts here is their place in the bubble.
  plugins: [{ name: "stand-ins", setup(b) {
    b.onLoad({ filter: /\/src\/ChatActivity\.tsx$/ }, () => ({ contents: 'export const StepDetailBody = () => null, KindIcon = ({ kind }) => kind;' }));
    b.onLoad({ filter: /\/src\/Avatar\.tsx$/ }, () => ({ contents: 'export const BotAvatar = () => "face", Avatar = BotAvatar, useAvatarAnimations = () => true;' }));
  } }],
});
let mod;
try {
  mod = await import(pathToFileURL(outFile).href);
} finally {
  for (const file of [outFile, outFile.replace(/\.mjs$/, ".css")]) try { unlinkSync(file); } catch {}
}

const bots = [{ id: "proof", name: "Proof" }];
const call = (id, name, more = {}) => ({ id, name, label: name, status: "Running", started: 1, ...more });
const mark = (step, more = {}) => liveMark(step, { run: undefined, bots, line: { marks: [] }, iconOf: (name) => (name === "GitHub" ? "github" : undefined), tool: "tool", ...more });

test("an app shows its icon, a search its kind, a bot its face, and anything else an icon for its kind of work", () => {
  assert.deepEqual(mark(call("1", "list_issues"), { line: { marks: ["GitHub"] } }), { kind: "app", key: "app:github", id: "github", name: "GitHub" });
  assert.equal(mark(call("1", "web_search"), { line: { marks: [], icon: "web" } }).key, "tool:web");
  assert.equal(mark(call("1", "web_search"), { line: { marks: ["GitHub", "Reddit"] } }).key, "tool:web", "no one site stands for a search across several");
  assert.equal(mark(call("1", "read"), { tool: "read" }).key, "tool:read");
  assert.deepEqual(mark(call("1", "mystery"), { line: { marks: ["Acme"] } }), { kind: "app", key: "app:acme", id: "acme", name: "Acme" }, "an app without an icon here gets its lettered tile");
  assert.equal(mark(call("1", "web_search"), { line: { marks: ["Acme"], icon: "web" } }).key, "tool:web", "a search keeps the globe");
  assert.equal(mark(call("1", "vault"), { line: { marks: ["botkins"] } }).key, "tool:tool", "the app's own tools");

  const run = { teamwork: [{ toolCallId: "1", botId: "proof" }, { toolCallId: "2", botId: "node:mac" }, { toolCallId: "3", botId: "gone" }] };
  assert.equal(mark(call("1", "ask_teammate"), { run }).key, "bot:proof");
  assert.equal(mark(call("2", "node_exec"), { run, tool: "command" }).key, "tool:command", "a tool on another computer is not a bot");
  assert.equal(mark(call("3", "ask_teammate"), { run }).key, "tool:helper");
  assert.equal(mark(call("9", "mcp__botkins__ask_teammate", { input: '{"teammate":"@proof"}' })).key, "bot:proof", "before the ask is linked to its call");
  assert.equal(mark(call("9", "ask_teammate", { input: "{" })).key, "tool:helper");
  assert.equal(mark(call("9", "subagent_run")).key, "tool:helper");
});

test("a Composio call shows the apps it works in, with the logos of the Apps screen", () => {
  const kits = new Map([["composio", "Composio"], ["gmail", "Gmail"], ["googlecalendar", "Google Calendar"], ["reddit", "Reddit"], ["reddit_ads", "Reddit Ads"], ["microsoft_teams", "Microsoft Teams"]]
    .map(([slug, name]) => [slug, { slug, name, logo: "https://logos.composio.dev/api/" + slug }]));
  const of = (tool, input, more = {}) => liveMarks(call("1", "composio__" + tool, { input: typeof input === "string" ? input : JSON.stringify(input) }), { run: undefined, bots, line: { marks: ["composio"] }, iconOf: () => undefined, tool: "tool", kits, ...more });
  const keys = (...args) => of(...args).map((one) => one.key).join(" ");
  const slugs = (...names) => ({ tools: names.map((tool_slug) => ({ tool_slug, arguments: {} })) });
  assert.equal(of("COMPOSIO_MULTI_EXECUTE_TOOL", slugs("GMAIL_FETCH_EMAILS"))[0].logo, "https://logos.composio.dev/api/gmail");
  assert.equal(keys("COMPOSIO_MULTI_EXECUTE_TOOL", slugs("GMAIL_FETCH_EMAILS", "GOOGLECALENDAR_EVENTS_LIST", "GMAIL_SEND_EMAIL")), "logo:gmail logo:googlecalendar", "one for each app");
  assert.equal(keys("COMPOSIO_MULTI_EXECUTE_TOOL", slugs("REDDIT_ADS_GET_REPORT", "MICROSOFT_TEAMS_LIST_CHATS")), "logo:reddit_ads logo:microsoft_teams", "the longest name wins");
  assert.equal(keys("COMPOSIO_MULTI_EXECUTE_TOOL", '{"tools":[{"tool_slug":"GMAIL_SEND_EMAIL","arguments":{"body":"cut sh'), "logo:gmail", "an input that was cut short");
  assert.equal(keys("COMPOSIO_GET_TOOL_SCHEMAS", { tool_slugs: ["GMAIL_SEND_EMAIL"], session_id: "x" }), "logo:gmail");
  assert.equal(keys("COMPOSIO_REMOTE_WORKBENCH", { code_to_execute: `r, e = run_composio_tool("GMAIL_FETCH_EMAILS", {})\ns = run_composio_tool('REDDIT_GET', {})` }), "logo:gmail logo:reddit");
  assert.equal(keys("COMPOSIO_PROXY_EXECUTE", { toolkit_slug: "reddit", endpoint: "/x" }), "logo:reddit");
  assert.equal(keys("COMPOSIO_MANAGE_CONNECTIONS", { toolkits: [{ name: "gmail", action: "add" }] }), "logo:gmail");
  assert.equal(keys("GMAIL_SEND_EMAIL", {}), "logo:gmail", "a server with the app's own tools");
  assert.equal(keys("COMPOSIO_SEARCH_TOOLS", { queries: [{ use_case: "GMAIL_SEND_EMAIL" }] }), "logo:composio", "a search is Composio's own");
  assert.equal(keys("COMPOSIO_MULTI_EXECUTE_TOOL", slugs("NOT_AN_APP")), "logo:composio", "a name that isn't in the catalog is never drawn");
  assert.equal(keys("COMPOSIO_MULTI_EXECUTE_TOOL", slugs("GMAIL_FETCH_EMAILS"), { kits: new Map() }), "app:composio", "before the apps are loaded");
  assert.equal(liveMarks(call("1", "read", { input: '{"tool_slug":"GMAIL_X"}' }), { run: undefined, bots, line: { marks: [] }, iconOf: () => undefined, tool: "read", kits })[0].key, "tool:read", "another tool's input says nothing");
  assert.equal(markWords(of("COMPOSIO_MULTI_EXECUTE_TOOL", slugs("GMAIL_A", "REDDIT_B"))), "Using Gmail and Reddit");
  assert.equal(markWords(liveMarks(call("1", "read"), { run: undefined, bots, line: { marks: [] }, iconOf: () => undefined, tool: "read", kits })), undefined);
});

test("only the turn's own calls count, and each leaves when it ends, however it ends", () => {
  const steps = [call("a", "read"), call("b", "read", { status: "Done", finished: 2 }), call("c", "read", { status: "Failed" }), call("d", "read", { status: "Stopped" }),
    call("e", "read", { agentId: "helper" }), call("f", "bash", { background: true }), call("g", "read", { finished: 3 })];
  assert.deepEqual(activeCalls(steps).map((step) => step.id), ["a"]);
  assert.deepEqual(activeCalls(undefined), []);
});

test("three marks at most: the same source shares one, and the rest are counted by call", () => {
  const of = (...keys) => groupMarks(keys.map((key) => ({ kind: "tool", key, tool: key })));
  const shape = ({ shown, more }) => [shown.map((one) => one.key).join(" "), more];
  assert.deepEqual(shape(of()), ["", 0]);
  assert.deepEqual(shape(of("web", "web", "web")), ["web", 0]);
  assert.deepEqual(shape(of("web", "read", "web", "git", "edit", "edit", "ask")), ["web read git", 3]);
});

test("the bubble has room for what it shows", () => {
  assert.equal(bubbleSize(0, 0).width, 76, "the plain bubble keeps its size");
  for (const count of [1, 2, 3]) {
    const { width, dots } = bubbleSize(count, 0);
    assert.ok(dots >= markLeft(count - 1) + 20 && width >= dots + 34);
  }
  assert.ok(bubbleSize(3, 4).dots >= markLeft(3) + 20, "+N sits between the marks and the dots");
});

const segment = (props) => renderToStaticMarkup(React.createElement(mod.LiveSegment, {
  lineKey: "c:" + Math.random(), work: "lines", bots, jobs: [], openJob() {}, open() {}, showThinking: true, showTools: true, ...props,
}, React.createElement(mod.Ripple, { animate: true })));
const run = (steps) => ({ id: "r", chatId: "c", title: "", time: 0, status: "Working", steps });

test("the bubble names the newest call and opens the log; with nothing to open it is only said", () => {
  const html = segment({ run: run([call("1", "read", { label: "Reading cover" }), call("2", "ask_teammate", { input: '{"teammate":"Proof"}' })]) });
  assert.match(html, /<button type="button" aria-label="Asking Proof, 2 calls under way" aria-expanded="false"/);
  assert.equal(html.match(/class="ripple-mark"/g).length, 2);
  assert.doesNotMatch(html, /live-work-history/);

  const pending = segment({ run: run([]) });
  assert.doesNotMatch(pending, /<button/);
  assert.match(pending, /<span class="visually-hidden">Working<\/span>/);
  assert.match(segment({ run: run([]), intent: "Checking  rotation…" }), />Checking rotation</);
});

test("Work in chat, Tool calls and Thinking decide what the bubble and its log show", () => {
  const steps = [call("1", "read", { label: "Reading cover" })];
  const thoughts = [{ id: "t", text: "The credits are on page two.", started: 1 }];
  const off = segment({ run: run(steps), work: "off" });
  assert.doesNotMatch(off, /ripple-mark|<button|Reading cover/);
  const full = segment({ run: { ...run(steps), reasoning: thoughts }, work: "full" });
  assert.match(full, /aria-expanded="true" aria-controls=/);
  assert.match(full, /live-work-now.*Reading cover/);
  assert.match(full, /page two/);
  assert.doesNotMatch(segment({ run: { ...run(steps), reasoning: thoughts }, work: "full", showThinking: false }), /page two/);
  assert.doesNotMatch(segment({ run: { ...run(steps), reasoning: thoughts }, work: "full", showTools: false }), /Reading cover|ripple-mark/);
});

test("a computer that can't be reached says so in the bubble's place", () => {
  assert.match(renderToStaticMarkup(React.createElement(mod.Reconnecting)), /role="status">Reconnecting…</);
});
