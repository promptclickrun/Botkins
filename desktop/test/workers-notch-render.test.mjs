// Workers belong in the originating transcript, not in the contextual composer rail.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { build } from "esbuild";

globalThis.window ??= { botkins: {} };

const outFile = join(new URL(".", import.meta.url).pathname, `.workers-notch-bundle-${process.pid}.mjs`);
const srcDir = new URL("../src/", import.meta.url).pathname;

await build({
  stdin: { contents: `export { ThreadWorkers } from "./ChildWork"; export * from "./WorkJobs";`, resolveDir: srcDir, loader: "ts" },
  outfile: outFile,
  bundle: true,
  format: "esm",
  platform: "node",
  jsx: "automatic",
  external: ["react", "react-dom", "react-dom/server", "react/jsx-runtime", "lucide-react"],
  plugins: [
    {
      name: "test-stubs",
      setup(b) {
        b.onLoad({ filter: /\.css$/ }, () => ({ contents: "", loader: "js" }));
        for (const name of ["Avatar", "ChatActivity", "Pages", "RequestPanel"]) {
          b.onResolve({ filter: new RegExp(`^\\./${name}$`) }, () => ({ path: name, namespace: "stub" }));
        }
        b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
          contents: `export const BotAvatar = () => null; export const StepDetailBody = () => null;
export const useNow = () => Date.now(); export const useAsk = () => ({ ask: async () => null, node: null });
export default function RequestPanel() { return null; }`,
          loader: "js",
        }));
      },
    },
  ],
});

let mod;
try {
  mod = await import(pathToFileURL(outFile).href);
} finally {
  try { unlinkSync(outFile); } catch {}
}
const { ThreadWorkers, WorkJobs, WorkNotices, backgroundWork, runningJobs } = mod;

const row = (id, status, runId = "r1") => ({ id, kind: "subagent", label: id, chatId: "c1", runId, botId: "alfie", status, started: 1, steps: 1 });
const run = { id: "r1", chatId: "c1", status: "Completed" };
const render = (component, jobs, requests) => renderToStaticMarkup(React.createElement(component, { jobs, requests, open() {} }));

test("a command under a rolled-up helper does not count twice", () => {
  const parent = row('parent','running');
  const run = {id: parent.runId, chatId: parent.chatId, agents: [{id:'child', parentAgentId:'parent', name:'Check', status:'Running', started:1}],
    steps: [{id:'nested',agentId:'child',name:'bash',label:'Build',background:true,status:'Running',started:2}]};
  assert.deepEqual(backgroundWork(run,[parent]).map(r => r.id), ['parent']);
  assert.deepEqual(backgroundWork(run,[]).map(r => r.id), ['child','nested']);
});

test("work stays with its own turn, including waiting and terminal history", () => {
  const jobs = backgroundWork(run, [row("old", "running", "r0"), row("active", "running"), row("queued", "waiting"), row("previous", "done"), { ...row("speaker", "running"), kind: "agent" }]);
  assert.equal(runningJobs(jobs), 1);
  assert.equal(render(WorkJobs, []), "");
  const html = render(WorkJobs, jobs);
  assert.doesNotMatch(html, /old|speaker|cw-rail/);
  assert.match(html, /Waiting on you/);
  assert.equal((html.match(/<button/g) ?? []).length, 3);
});

test("one waiting notice for a mirrored request, none if already in the request panel", () => {
  const jobs = backgroundWork(run, ["a", "b"].map(id => ({ ...row(id, "waiting"), requests: ["q"] })));
  assert.equal((render(WorkNotices, jobs).match(/needs you/g) ?? []).length, 1);
  assert.equal(render(WorkNotices, jobs, [{ id: "q" }]), "");
  assert.match(readFileSync(new URL("../src/chat.css", import.meta.url), "utf8"), /\.work-notice\[data-status="waiting"\] \{ color: var\(--warning\)/);
});

test("a failed helper or command is a row in the activity, never a notice beside it", () => {
  const jobs = backgroundWork(run, [row("broken", "failed"), row("asks", "waiting")]);
  const notices = render(WorkNotices, jobs);
  assert.match(notices, /asks needs you/);
  assert.doesNotMatch(notices, /broken/);
  assert.match(render(WorkJobs, jobs), /broken.*Failed/);
});

test("the composer keeps room for the rail, the capsule sits centred over it, and nothing moves with reduced motion", () => {
  const css = readFileSync(new URL("../src/childwork.css", import.meta.url), "utf8");
  const rule = (selector) => css.split("}").find((r) => r.trim().replace(/\/\*[^]*?\*\//g, "").trim().startsWith(selector + " {")) ?? "";
  assert.match(rule(".cw-rail"), /position:\s*relative/, "the rail reserves its own height above the composer");
  assert.match(rule(".cw-rail"), /padding-bottom:\s*8px/, "a gap above the composer");
  assert.match(rule(".cw-rail-seg"), /height:\s*44px/);
  assert.match(rule(".cw-rail-seg"), /min-width:\s*44px/);
  assert.match(rule(".cw-rail"), /justify-content:\s*center/);
  assert.match(rule(".cw-rail"), /pointer-events:\s*none/, "the empty band over the composer passes clicks through");
  assert.match(rule(".cw-rail-capsule"), /pointer-events:\s*auto/);
  assert.match(rule(".cw-rail-seg"), /font-variant-numeric:\s*tabular-nums/);
  const reduced = css.slice(css.indexOf("@media (prefers-reduced-motion: reduce)"));
  assert.match(reduced, /\.cw-rail-capsule \{ transition: none; \}/);
  assert.match(reduced, /\.cw-rail-seg, \.cw-rail-seg\.leaving, \.cw-rail-icon\.busy \{ animation: none; \}/);
  assert.match(rule(".cw-rail-icon.busy"), /animation-play-state:\s*var\(--visible-animation-state, paused\)/, "it breathes only while on screen");
});

test("ThreadWorkers shows person-gated task rows as Waiting on you with their gate reason", () => {
  const html = renderToStaticMarkup(
    React.createElement(ThreadWorkers, {
      rows: [
        { ...row("t-ship", "waiting"), kind: "task", label: "Ship PR", gateReason: "bring_in", detail: "Ready to bring in" },
      ],
      bots: [],
      open: () => {},
    }),
  );
  assert.match(html, /Waiting on you/);
  assert.match(html, /Ready to bring in/);
  assert.match(html, /cw-kid-reason/);
});

test("the chat keeps distinct finished threads for one teammate visible and openable", () => {
  const threads = ["Review patch", "Run tests"].map((title, i) => ({
    ...row("job-" + i, "done"), kind: "teammate", delegated: true, label: "Scout", threadId: "thread-" + i, title,
  }));
  const list = renderToStaticMarkup(React.createElement(ThreadWorkers, { rows: [...threads, row("other", "done")], bots: [], open() {} }));
  const transcript = render(WorkJobs, backgroundWork(run, threads));
  for (const thread of threads) {
    assert.ok(list.includes("Scout · " + thread.title));
    assert.ok(transcript.includes("Scout · " + thread.title));
  }
  assert.equal((transcript.match(/<button/g) ?? []).length, 2);
  assert.doesNotMatch(list, />other</);
});
