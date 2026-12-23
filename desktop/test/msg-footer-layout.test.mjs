// The work disclosure is separate from the reply footer and its hover actions.
import assert from "node:assert/strict";
import { readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { build } from "esbuild";
import { renderKitStub } from "./render-kit-stub.mjs";
import { visibleActivity } from "../desktop/activity.mjs";
import { parseCss } from "../scripts/gates/css.mjs";

globalThis.window ??= { botkins: {} };
globalThis.matchMedia ??= () => ({ matches: false, addEventListener() {}, removeEventListener() {} });

const outFile = join(new URL(".", import.meta.url).pathname, `.msg-footer-bundle-${process.pid}.mjs`);
const srcDir = new URL("../src/", import.meta.url).pathname;

await build({
  stdin: { contents: `export { MessageFooter } from "./ChatActivity"; export { WorkStory, setLineOpen } from "./WorkStory"; export * from "./WorkJobs"; export { ChatDisplaySettings, ChatMoreSettings } from "./Preferences"; export { activeThoughtHeadline } from "./activityStory";`, resolveDir: srcDir, loader: "ts" },
  outfile: outFile,
  bundle: true,
  format: "esm",
  platform: "node",
  jsx: "automatic",
  external: ["react", "react-dom", "react-dom/server", "react/jsx-runtime"],
  plugins: [
    renderKitStub,
    {
      name: "test-stubs",
      setup(b) {
        b.onLoad({ filter: /\.css$/ }, () => ({ contents: "", loader: "js" }));
        b.onResolve({ filter: /^(\.\/(A2uiSurface|ConnectCard|McpAppCard|RichText|Today|Backdrop|GlisseUI|ProviderSetup)|\.\.?\/Avatar)$/ }, (args) => ({ path: args.path, namespace: "stub-ui" }));
        b.onLoad({ filter: /.*/, namespace: "stub-ui" }, () => ({
          contents: `export default function Stub() { return null; }
export const BotAvatar = Stub; export const useAvatarAnimations = () => false;
export const activityLabel = Stub; export const botActivity = Stub; export const chatActivity = Stub;
export const ConnectCard = Stub; export const McpAppCard = Stub; export const QuietApp = Stub; export const RichText = Stub; export const Block = Stub;
export const BackdropPreview = Stub; export const GlassSegmented = Stub; export const tabWidthCss = () => ({}); export const ProviderInstall = Stub;`,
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
const { MessageFooter, WorkStory, ChatDisplaySettings, ChatMoreSettings, setLineOpen, activeThoughtHeadline } = mod;

const actions = React.createElement("div", { className: "msg-actions", role: "toolbar" }, React.createElement("button", null, "Copy"));
const run = { id: "r1", chatId: "c1", time: 0, finished: 42_000, status: "Completed", steps: [{ id: "s1", name: "bash", label: "npm test", status: "Done", started: 1000, finished: 2000 }] };
const line = ({ opened = false, ...props } = {}) => {
  setLineOpen("c1:r1", opened);
  return renderToStaticMarkup(React.createElement(WorkStory, { chatId: "c1", run, updates: [], persons: [], open() {}, ...props }));
};

test("the standalone disclosure says how the turn ended and what it did, and leaves actions to the reply", () => {
  const html = line({});
  assert.match(html, />Completed · 1 event · 42s</);
  assert.match(html, /aria-label="Completed, 1 event, 42 seconds"/);
  assert.match(html, /aria-expanded="false"/);
  assert.doesNotMatch(html, /msg-footer|msg-actions/);
  assert.doesNotMatch(html, /work-story-list/, "folded: no list");
  assert.match(line({run: {...run, status: 'Stopped'}}), />Stopped · 1 event · 42s</);
});

test("background counts follow the originating run, prefer worker state, and never count waiting or finished jobs", () => {
  const job = { ...run.steps[0], background: true, finished: undefined, status: 'Running' };
  const helper = {id:'a', name:'Review', status:'Running', started:1};
  const origin = {...run, agents:[helper], steps:[job, {...job,id:'old', finished:500}]};
  const worker = { ...helper, label:'Glory', chatId:'c1', runId:'r1', status:'running' };
  const jobs = status => mod.backgroundWork(origin, [{...worker, status}, {...worker,id:'b',runId:'r2'}]);
  assert.equal(jobs('running').length, 3);
  assert.match(line({run:origin, jobs:jobs('running')}), /2 still running/);
  assert.match(line({run:origin, jobs:jobs('waiting')}), /1 still running/);
  const notice = status => renderToStaticMarkup(React.createElement(mod.WorkNotices, {jobs:jobs(status), open() {}}));
  assert.equal((notice('waiting').match(/needs you/g) ?? []).length, 1);
  assert.equal(notice('failed'), '', 'a failed helper stays inside the activity');
  assert.equal(notice('done'), '');
});

test("expanded work counts only the unrelated command in a mixed reaction turn", () => {
  const mixed = visibleActivity({ ...run, steps: [...run.steps, { id: "s2", name: "react", label: "React", status: "Done", output: "Reaction saved." }] });
  const html = line({ run: mixed, opened: true });
  assert.match(html, /· 1 event ·/);
  assert.match(html, /Ran a command/);
  assert.doesNotMatch(html, /Reaction saved|>React</);
});

test("a call the turn stopped on, and work that waits, stay outside the closed line", () => {
  const failed = { ...run, status: "Failed", ending: "failed", steps: [...run.steps, { id: "s2", name: "bash", label: "npm run deploy", status: "Failed", started: 3000, finished: 4000, output: "error: denied" }] };
  const html = line({ run: failed });
  assert.match(html, /Failed · 2 events · 42s/);
  assert.match(html, /class="work-notice" data-status="failed">.*npm run deploy failed/);
  assert.doesNotMatch(line({ run: failed, opened: true }), /class="work-notice"/, "the open log has it already");
  assert.doesNotMatch(line({ run: { ...failed, status: "Completed", ending: undefined } }), /class="work-notice"/);
  assert.match(line({ jobs: [{ id: "a", label: "Glory", status: "waiting", started: 1 }] }), /Needs attention · 2 events/);
});

test("Opening finished work reveals the list and Log", () => {
  const html = line({ opened: true });
  assert.match(html, /aria-expanded="true"/);
  assert.match(html, /<ol class="work-story-list">/);
  assert.match(html, /aria-label="Log"/);
});

test("a line sits in the left group of a plain footer, and the actions are the row's own right child", () => {
  const inner = React.createElement("div", { className: "work-story-line" }, "Completed · 9 actions · 42s");
  const html = renderToStaticMarkup(React.createElement(MessageFooter, { actions }, inner));
  assert.equal(html, '<div class="msg-footer"><div class="msg-footer-main"><div class="work-story-line">Completed · 9 actions · 42s</div></div><div class="msg-actions" role="toolbar"><button>Copy</button></div></div>');
});

test("a reply with no receipt keeps the same row: an empty left group, then the actions", () => {
  const html = renderToStaticMarkup(React.createElement(MessageFooter, { actions }));
  assert.equal(html, '<div class="msg-footer"><div class="msg-footer-main"></div><div class="msg-actions" role="toolbar"><button>Copy</button></div></div>');
});

test("a turn's line with no reply has no actions beside it", () => {
  assert.doesNotMatch(line({}), /msg-actions/);
});

const rules = (file) => parseCss(readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8"));
const decls = (list, selector, media) =>
  Object.fromEntries(list.filter((r) => r.selectors.includes(selector) && (media === undefined ? !r.atRules.length : r.atRules.some((m) => m.includes(media)))).flatMap((r) => r.decls.map((d) => [d.prop, d.value.trim()])));

test("the footer row reserves nothing for the actions: they sit absolutely at its right edge", () => {
  const canvas = rules("canvas.css");
  assert.equal(decls(canvas, ".msg-footer").position, "relative");
  const main = decls(canvas, ".msg-footer-main");
  assert.equal(main.flex, "1");
  assert.equal(main["min-width"], "0");
  const acts = decls(canvas, ".msg-footer > .msg-actions");
  assert.equal(acts.position, "absolute");
  assert.equal(acts.right, "0");
  assert.equal(decls(rules("chat.css"), ".work-story-line").display, "inline-flex");
});

test("hover and focus-within both mask the row's end, and Reduce Motion drops the fade", () => {
  const canvas = rules("canvas.css");
  const masked = (sel) => decls(canvas, sel)["mask-image"];
  const hover = masked("article:hover .msg-footer > .msg-footer-main");
  const focus = masked("article:focus-within .msg-footer > .msg-footer-main");
  assert.match(hover ?? "", /linear-gradient/);
  assert.equal(focus, hover, "the keyboard twin masks the same way");
  assert.equal(decls(canvas, ".msg-actions", "prefers-reduced-motion").transition, "none");
});

test("a thought's headline is its title, or one sentence of its newest paragraph", () => {
  const show = activeThoughtHeadline;

  // A model that titles its thoughts: the title is the line, and it holds while its paragraphs stream.
  const titled = show([{ text: "**Checking the settings file**\n\nThe theme key is read in two places, and only one of them falls back to the default." }]);
  assert.match(titled, /^Checking the settings file$/, "the title alone is the headline");
  assert.doesNotMatch(titled, /theme key|\*\*/, "its paragraphs and its marks stay in Activity");

  // A model that writes prose: the newest paragraph's first sentence, not the paragraph.
  const paraOne = "First paragraph checking the settings file.";
  const paraTwo = "Second paragraph has five sentences to verify the row, and its first one runs well past the eighty characters an Activity heading gets. Sentence two checks desktop CSS. Sentence three checks mobile LiveThought. Sentence four checks scroll follow. Sentence five ends it.";
  const prose = show([{ text: paraOne + "\n\n" + paraTwo }]);
  assert.match(prose, /^Second paragraph has five sentences to verify the row, and its first one runs well past the eighty characters an Activity heading gets$/, "one whole sentence of the newest paragraph, with room for 200 characters");
  assert.doesNotMatch(prose, /Sentence two|First paragraph/, "the rest of it, and the paragraph before, stay in Activity");
});

test("WorkStory hides only thoughts or tool calls when their switch is off, and ChatDisplaySettings renders all four controls", () => {
  const richRun = {
    ...run,
    reasoning: [{ id: "r1", text: "Comparing two implementation approaches.", started: 500 }],
  };
  const updates = [{ key: "u1", at: 1500, text: "Running verification now." }];

  const noThinking = line({ run: richRun, updates, opened: true, showThinking: false, showTools: true });
  assert.doesNotMatch(noThinking, /Comparing two implementation approaches/);
  assert.match(noThinking, /Ran a command/);
  assert.match(noThinking, /Running verification now/);

  const noTools = line({ run: richRun, updates: [], opened: true, showThinking: true, showTools: false });
  assert.match(noTools, />Completed · 42s</);
  assert.match(noTools, /Comparing two implementation approaches/);
  assert.doesNotMatch(noTools, /Ran a command/);
  assert.doesNotMatch(noTools, /action/);

  const settingsHtml = renderToStaticMarkup(
    React.createElement(ChatDisplaySettings, {
      windowState: { settings: {}, projects: [] },
      settings: { work: "lines", showUpdates: true, showThinking: true, tools: true, completionPosition: "latest", botTap: "main", busyDelivery: "steer" },
      change: async () => {},
      fail: () => {},
    }),
  );
  assert.match(settingsHtml, /Work in chat/);
  assert.match(settingsHtml, />Updates</);
  assert.match(settingsHtml, />Thinking</);
  assert.match(settingsHtml, />Tool calls</);

  // What few people change is in More, at the end of the page.
  const moreHtml = renderToStaticMarkup(
    React.createElement(ChatMoreSettings, { settings: {}, change: async () => {}, fail: () => {}, learning: null, owner: true, sharing: false }),
  );
  assert.match(moreHtml, /Real-time emoji reactions/);
  assert.match(moreHtml, /When off, your bot sees reactions with your next message/);
  assert.match(moreHtml, /Animate replies/);
});
