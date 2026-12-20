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

globalThis.window ??= { botkins: {} };
globalThis.matchMedia ??= () => ({ matches: false, addEventListener() {}, removeEventListener() {} });

const outFile = join(new URL(".", import.meta.url).pathname, `.interim-media-bundle-${process.pid}.mjs`);
const srcDir = new URL("../src/", import.meta.url).pathname;

await build({
  stdin: {
    contents: [
      `export { InterimUpdate } from "./ChatActivity";`,
      `export { ActivityPanel, ChapterSummary } from "./ActivityInspector";`,
      `export { IslandFullList } from "./ActivityIsland";`,
      `export { storyChapters } from "./activityStory";`,
      `export { islandLines } from "./island";`,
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
    {
      name: "test-stubs",
      setup(b) {
        b.onLoad({ filter: /\.css$/ }, () => ({ contents: "", loader: "js" }));
        b.onResolve({ filter: /^\.\/Backdrop$/ }, () => ({ path: "Backdrop", namespace: "test-backdrop" }));
        b.onLoad({ filter: /.*/, namespace: "test-backdrop" }, () => ({ contents: `export const Backdrop = () => null; export const BackdropPreview = () => null;`, loader: "js" }));
        b.onResolve({ filter: /^\.\/Avatar$/ }, () => ({ path: "Avatar", namespace: "test-avatar" }));
        b.onLoad({ filter: /.*/, namespace: "test-avatar" }, () => ({
          contents: `import React from "react";
export function BotAvatar() { return React.createElement("span", { className: "avatar-stub" }); }`,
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

const { InterimUpdate, ActivityPanel, ChapterSummary, IslandFullList, storyChapters, islandLines } = mod;
const sampleFiles = { chatId: "chat-1", botId: "pip", remote: false, revision: 1, preview() {} };
const mediaLine = "Preview ready:\nMEDIA:/opt/data/files/pip/shot.png";
const longUpdate = [
  "I checked how checkout calculates the total before and after applying the coupon.",
  "",
  "The first purchase applies it once. A renewal currently applies the same coupon twice.",
  "",
  "I am checking the renewal path next, including the case where a customer changes plans.",
].join("\n");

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
      updates,
      files: sampleFiles,
      target: { runId: "run-1", select: "update-interim-1", seq: 1 },
    }),
  );
  assert.match(liveHtml, /data-has-files="yes"/, "ActivityPanel must pass files to RichText for live interim updates");

  const doneRun = { ...workingRun, status: "Completed", finished: 2000, steps: [{ ...workingRun.steps[0], status: "Done", finished: 1800 }] };
  const doneHtml = renderToStaticMarkup(
    React.createElement(ActivityPanel, {
      run: doneRun,
      updates: [{ key: "interim-1", at: 1100, text: longUpdate }],
      files: sampleFiles,
    }),
  );
  assert.match(doneHtml, /class="insp-update"/, "ActivityPanel renders interim updates inline as full blocks");
  assert.doesNotMatch(doneHtml, /insp-row update/, "ActivityPanel must not truncate interim updates into single-line buttons");
  assert.ok(doneHtml.includes(longUpdate), "ActivityPanel renders the full multi-paragraph interim text inline");
  assert.match(doneHtml, /data-has-files="yes"/, "ActivityPanel forwards ChatFiles to inline interim RichText");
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

test("IslandFullList renders interim updates in full instead of truncated clickable rows", () => {
  const run = {
    id: "run-2",
    chatId: "chat-1",
    time: 1000,
    finished: 2000,
    status: "Completed",
    steps: [{ id: "s1", name: "view", label: "Read checkout.ts", status: "Done", started: 1200, finished: 1400 }],
  };
  const lines = islandLines(run, { thoughts: true, updates: [{ key: "interim-1", at: 1100, text: longUpdate }] });
  const html = renderToStaticMarkup(
    React.createElement(IslandFullList, {
      lines,
      chatId: "chat-1",
      runId: "run-2",
      files: sampleFiles,
      close() {},
      onOpen() {},
    }),
  );
  assert.match(html, /class="island-item island-update"/);
  assert.ok(html.includes(longUpdate), "IslandFullList renders the entire multi-paragraph update");
  assert.match(html, /data-has-files="yes"/, "IslandFullList forwards ChatFiles to interim RichText");
  const openButtons = html.match(/class="island-item-open"/g) ?? [];
  assert.equal(openButtons.length, 1, "only the tool step renders a clickable open button");
});
