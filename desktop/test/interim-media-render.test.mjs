// Desktop interim update and ActivityPanel MEDIA: rendering tests:
// InterimUpdate and ActivityPanel must pass ChatFiles (`files`) into RichText so that
// MEDIA: attachments in interim messages resolve and render via ChatMedia instead of raw text.
import test from "node:test";
import assert from "node:assert/strict";
import { unlinkSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { build } from "esbuild";
import { renderKitStub } from "./render-kit-stub.mjs";

globalThis.window ??= { botkins: {} };
globalThis.matchMedia ??= () => ({ matches: false, addEventListener() {}, removeEventListener() {} });

const outFile = join(new URL(".", import.meta.url).pathname, `.interim-media-bundle-${process.pid}.mjs`);
const srcDir = new URL("../src/", import.meta.url).pathname;

await build({
  stdin: {
    contents: [
      `export { InterimUpdate } from "./ChatActivity";`,
      `export { ActivityPanel, ChapterSummary, CrewPanel } from "./ActivityInspector";`,
      `export { storyChapters } from "./activityStory";`,
    ].join("\n"),
    resolveDir: srcDir,
    loader: "ts",
  },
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
        b.onResolve({ filter: /^\.\/Backdrop$/ }, () => ({ path: "Backdrop", namespace: "test-backdrop" }));
        b.onLoad({ filter: /.*/, namespace: "test-backdrop" }, () => ({ contents: `export const Backdrop = () => null; export const BackdropPreview = () => null;`, loader: "js" }));
        b.onResolve({ filter: /^\.\.?\/Avatar$/ }, () => ({ path: "Avatar", namespace: "test-avatar" }));
        b.onLoad({ filter: /.*/, namespace: "test-avatar" }, () => ({
          contents: `import React from "react";
export function BotAvatar() { return React.createElement("span", { className: "avatar-stub" }); }
export const useAvatarAnimations = () => false;`,
          loader: "js",
        }));
        b.onResolve({ filter: /^\.\/Pages$/ }, () => ({ path: "Pages", namespace: "test-pages" }));
        b.onLoad({ filter: /.*/, namespace: "test-pages" }, () => ({
          contents: `export const useAsk = () => ({ ask: async () => null, node: null });`,
          loader: "js",
        }));
        b.onResolve({ filter: /^\.\/RichText$/ }, () => ({ path: "RichText", namespace: "test-richtext" }));
        b.onLoad({ filter: /.*/, namespace: "test-richtext" }, () => ({
          contents: `import React from "react";
export { RichText as UserText };
export function RichText({ text, files }) {
  return React.createElement("div", {
    className: "rich-text-stub",
    "data-has-files": files ? "yes" : "no",
    "data-chat-id": files?.chatId ?? "",
  }, text);
}`,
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

const { InterimUpdate, ActivityPanel, ChapterSummary, storyChapters } = mod;
const sampleFiles = { chatId: "chat-1", botId: "pip", remote: false, revision: 1, preview() {} };
const mediaLine = "Preview ready:\nMEDIA:/opt/data/files/pip/shot.png";
const longUpdate = [
  "I checked how checkout calculates the total before and after applying the coupon.",
  "",
  "The first purchase applies it once. A renewal currently applies the same coupon twice.",
  "",
  "I am checking the renewal path next, including the case where a customer changes plans.",
].join("\n");

test("Crew shows the teammate's own tool and shared thinking when the worker has left Agents", () => {
  const run = {
    id: "r", chatId: "c", time: 1, finished: 10, status: "Completed",
    agents: [{ id: "ask", name: "Scout", status: "Done", started: 2, finished: 9 }],
    teamwork: [{ id: "ask", steps: [{ id: "s", name: "bash", label: "Checking tests", input: '{"command":"npm test"}', started: 4, finished: 8, status: "Done" }],
      reasoning: [{ id: "t", text: "Reviewing coverage", started: 3 }] }],
  };
  const html = renderToStaticMarkup(React.createElement(mod.CrewPanel, { run, chatId: "c", botName: "Pip", canStop: false }));
  assert.match(html, /Reviewing coverage/);
  assert.match(html, /npm test/);
});

test("InterimUpdate forwards ChatFiles to RichText so MEDIA: resolves instead of showing raw text", () => {
  const html = renderToStaticMarkup(React.createElement(InterimUpdate, { text: mediaLine, files: sampleFiles }));
  assert.match(html, /data-has-files="yes"/, "InterimUpdate must pass files to RichText");
  assert.match(html, /data-chat-id="chat-1"/);
});

test("ActivityPanel forwards ChatFiles to RichText and shows full interim updates inline without a button toggle", () => {
  const workingRun = {
    id: "run-1",
    chatId: "chat-1",
    title: "Generate chart",
    status: "Working",
    time: 1000,
    steps: [{ id: "s1", name: "bash", label: "render chart", status: "Running", started: 1200 }],
  };
  const updates = [{ key: "interim-1", at: 1100, text: mediaLine }];
  const liveHtml = renderToStaticMarkup(
    React.createElement(ActivityPanel, {
      run: workingRun,
      botName: "Pip",
      workers: [
        { id: "s1", runId: "run-1", label: "Reviewer", status: "running", started: 1200, intent: "Reviewing chart" },
        { id: "s2", runId: "other", label: "Other worker", status: "running", started: 1100 },
      ],
      updates,
      files: sampleFiles,
      target: { runId: "run-1", select: "update-interim-1", seq: 1 },
    }),
  );
  assert.match(liveHtml, /data-has-files="yes"/, "ActivityPanel must pass files to RichText for live interim updates");
  assert.match(liveHtml, /Reviewing chart/);
  assert.doesNotMatch(liveHtml, /Other worker/);
  assert.equal(liveHtml.match(/class="insp-now-row"/g)?.length, 1, "a worker and its launch step share one pin");

  const doneRun = { ...workingRun, status: "Completed", finished: 2000, steps: [{ ...workingRun.steps[0], status: "Done", finished: 1800 }] };
  const doneHtml = renderToStaticMarkup(
    React.createElement(ActivityPanel, {
      run: doneRun,
      workers: [],
      updates: [{ key: "interim-1", at: 1100, text: longUpdate }],
      files: sampleFiles,
    }),
  );
  assert.match(doneHtml, /class="insp-update"/, "ActivityPanel renders interim updates inline as full blocks");
  assert.doesNotMatch(doneHtml, /insp-row update/, "ActivityPanel must not truncate interim updates into single-line buttons");
  assert.ok(doneHtml.includes(longUpdate), "ActivityPanel renders the full multi-paragraph interim text inline");
  assert.match(doneHtml, /data-has-files="yes"/, "ActivityPanel forwards ChatFiles to inline interim RichText");
});

test("ActivityPanel says a thought's title once: the heading, then the thought from after it", () => {
  const thought = (text) => ({ id: "run-t", chatId: "chat-1", title: "Plan", status: "Completed", time: 1000, finished: 9000, reasoning: [{ id: "t1", text, started: 1200, finished: 1900 }] });
  const panel = (text) => renderToStaticMarkup(React.createElement(ActivityPanel, { run: thought(text), botName: "Pip", workers: [], updates: [], files: sampleFiles }));

  const titled = panel("**Reading the plan**\n\nThe file lists three legs.\n\n**Checking fares**\n\nCheapest first.");
  assert.match(titled, /<h3 class="insp-sel-title">Reading the plan<\/h3>/);
  assert.match(titled, /<div class="insp-thought"><div class="rich-text-stub"[^>]*>The file lists three legs\.\n\n\*\*Checking fares\*\*\n\nCheapest first\.<\/div><\/div>/, "the whole thought from after its title, later titles and all");
  assert.doesNotMatch(titled, /\*\*Reading the plan\*\*/, "the title is not said again under its heading");

  const bare = panel("**Inspecting the files**");
  assert.match(bare, /<h3 class="insp-sel-title">Inspecting the files<\/h3>/);
  assert.doesNotMatch(bare, /insp-thought|No thinking was shared/, "a title with nothing after it has nothing more to show");

  const prose = panel("Why the test fails. The discount runs twice.");
  assert.match(prose, /<div class="insp-thought"><div class="rich-text-stub"[^>]*>Why the test fails\. The discount runs twice\.<\/div><\/div>/, "a thought with no title reads whole");
});

test("ChapterSummary renders full interim updates without truncation or a click-to-read button", () => {
  const run = {
    time: 1000,
    finished: 2000,
    status: "Completed",
    reasoning: [{ id: "r1", text: "**Check checkout**\nInspecting coupon math.", started: 1010 }],
    steps: [{ id: "s1", name: "view", label: "Read checkout.ts", status: "Done", started: 1020, finished: 1050 }],
  };
  const chapters = storyChapters(run, [
    { key: "interim-1", at: 1060, text: longUpdate },
    { key: "interim-2", at: 1080, text: mediaLine },
  ]);
  const html = renderToStaticMarkup(React.createElement(ChapterSummary, { chapters, open() {}, files: sampleFiles }));
  assert.ok(html.includes(longUpdate), "ChapterSummary includes the entire first interim update");
  assert.ok(html.includes(mediaLine), "ChapterSummary includes every interim update in the chapter");
  assert.match(html, /class="chapter-summary-update"/);
  assert.match(html, /data-has-files="yes"/, "ChapterSummary forwards ChatFiles to interim RichText");

  const updateOnly = storyChapters({ time: 1000, finished: 1500, status: "Completed" }, [{ key: "interim-1", at: 1100, text: longUpdate }]);
  const updateOnlyHtml = renderToStaticMarkup(React.createElement(ChapterSummary, { chapters: updateOnly, open() {}, files: sampleFiles }));
  assert.ok(updateOnlyHtml.includes(longUpdate), "update-only chapters render full interim text directly");
  assert.doesNotMatch(updateOnlyHtml, /<button/, "update-only chapters do not require pressing a button to read the response");
});
