// Desktop TodoItems / TaskDrawer & summarizeTodos tests:
// - summarizeTodos pure helper covering single in_progress, multi in_progress,
//   single/multi blocked and failed, mixed blocked+failed, all done, pending-only, empty
// - SSR rendering of TodoItems & TaskDrawer: NOW/BLOCKED/FAILED pills, summary header,
//   and aria-current="step" only when exactly one task is in_progress (plain aria-label for multi)
import assert from "node:assert/strict";
import { unlinkSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { build } from "esbuild";

globalThis.window ??= { botkins: {} };
globalThis.matchMedia ??= () => ({ matches: false, addEventListener() {}, removeEventListener() {} });

const outFile = join(new URL(".", import.meta.url).pathname, `.todo-list-bundle-${process.pid}.mjs`);
const srcDir = new URL("../src/", import.meta.url).pathname;

await build({
  stdin: {
    contents: [
      `export * from "./activityModel";`,
      `export { TodoControl, TodoPanel } from "./ChatTodos";`,
      `export { TodoItems, TaskDrawer } from "./ChatActivity";`,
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
        b.onResolve({ filter: /^\.\/(A2uiSurface|ConnectCard|McpAppCard|RichText|Today)$/ }, (args) => ({
          path: args.path,
          namespace: "stub-ui",
        }));
        b.onLoad({ filter: /.*/, namespace: "stub-ui" }, () => ({
          contents: `export default function Stub() { return null; }
export const ConnectCard = Stub;
export const McpAppCard = Stub;
export const QuietApp = Stub;
export const RichText = Stub;
export const UserText = Stub;
export const Block = Stub;`,
          loader: "js",
        }));
      },
    },
  ],
});

const mod = await import(pathToFileURL(outFile).href);
try {
  unlinkSync(outFile);
} catch {
  // Ignore cleanup errors if already removed.
}

const { summarizeTodos, TodoItems, TaskDrawer } = mod;
const todo = (id, title, status) => ({ id, title, status });

test("chat header counts successes only and exposes the controlled Todos drawer", () => {
  const todos = ["done", "failed", "cancelled", "blocked"].map(status => todo(status, status, status));
  const html = renderToStaticMarkup(React.createElement(mod.TodoControl, { todos, open: true, id: "one", toggle() {} }));
  assert.match(html, /aria-label="Todos, 1 of 4 completed, 1 failed, 1 blocked, 1 cancelled"/);
  assert.match(html, /aria-expanded="true"/);
  assert.match(html, /aria-controls="one"/);
  assert.match(html, /1\/4/);
  assert.doesNotMatch(html, /canvas-chip|spin/);
  const panel = renderToStaticMarkup(React.createElement(mod.TodoPanel, { todos, id: "one", close() {}, transfer() {} }));
  assert.match(panel, /<dialog[^>]+id="one"/);
  assert.match(panel, /Close Todos/);
  assert.match(panel, /Transfer and continue todos/);
  assert.match(panel, />Failed</);
});

test("desktop summarizeTodos covers single running, parallel running, blocked/failed, all done, and pending-only", () => {
  assert.deepEqual(
    summarizeTodos([
      todo("1", "Read A2UI table renderer", "done"),
      todo("2", "Stack rows under 430 pt", "in_progress"),
      todo("3", "Open the PR", "pending"),
    ]),
    {
      lead: "Step 2 of 3",
      detail: "Stack rows under 430 pt",
      text: "Step 2 of 3 · Stack rows under 430 pt",
    },
  );

  assert.deepEqual(
    summarizeTodos([
      todo("1", "Read files", "done"),
      todo("2", "Edit mobile", "in_progress"),
      todo("3", "Edit desktop", "in_progress"),
      todo("4", "Open PR", "pending"),
    ]),
    {
      lead: "2 running",
      detail: "1 of 4 done",
      text: "2 running · 1 of 4 done",
    },
  );

  assert.deepEqual(
    summarizeTodos([todo("1", "Done", "done"), todo("2", "Needs key", "blocked")]),
    { lead: "Blocked:", detail: "Needs key", text: "Blocked: Needs key" },
  );

  assert.deepEqual(
    summarizeTodos([todo("1", "Done", "done"), todo("2", "Tests crashed", "failed")]),
    { lead: "Failed:", detail: "Tests crashed", text: "Failed: Tests crashed" },
  );

  assert.deepEqual(
    summarizeTodos([
      todo("1", "Done", "done"),
      todo("2", "Wait A", "blocked"),
      todo("3", "Wait B", "blocked"),
      todo("4", "Later", "pending"),
    ]),
    { lead: "2 blocked", detail: "1 of 4 done", text: "2 blocked · 1 of 4 done" },
  );

  assert.deepEqual(
    summarizeTodos([
      todo("1", "Err A", "failed"),
      todo("2", "Err B", "failed"),
    ]),
    { lead: "2 failed", detail: "0 of 2 done", text: "2 failed · 0 of 2 done" },
  );

  assert.deepEqual(
    summarizeTodos([
      todo("1", "Done", "done"),
      todo("2", "Blocked step", "blocked"),
      todo("3", "Failed step", "failed"),
    ]),
    { lead: "1 blocked, 1 failed", detail: "1 of 3 done", text: "1 blocked, 1 failed · 1 of 3 done" },
  );

  assert.deepEqual(
    summarizeTodos([todo("1", "A", "done"), todo("2", "B", "done")]),
    { lead: "All 2 done", text: "All 2 done" },
  );

  assert.deepEqual(
    summarizeTodos([todo("1", "A", "done"), todo("2", "B", "pending"), todo("3", "C", "cancelled")]),
    { lead: "1 of 3 done", text: "1 of 3 done" },
  );

  assert.deepEqual(summarizeTodos([]), { lead: "", text: "" });
});

test("desktop TaskDrawer renders summary header, NOW/BLOCKED/FAILED pills, and aria-current only for single in_progress", () => {
  const singleHtml = renderToStaticMarkup(
    React.createElement(TaskDrawer, {
      todos: [
        todo("1", "Read files", "done"),
        todo("2", "Fix drawer", "in_progress"),
        todo("3", "Run tests", "pending"),
      ],
    }),
  );
  assert.match(singleHtml, /<div class="todo-summary"><b>Step 2 of 3<\/b><span> · Fix drawer<\/span><\/div>/);
  assert.match(singleHtml, /<li class="todo in_progress" aria-current="step">/);
  assert.match(singleHtml, /<span class="todo-pill now">Now<\/span>/);
  assert.doesNotMatch(singleHtml, /aria-label="Fix drawer, in progress"/);

  const multiHtml = renderToStaticMarkup(
    React.createElement(TaskDrawer, {
      todos: [
        todo("1", "Read files", "done"),
        todo("2", "Update mobile", "in_progress"),
        todo("3", "Update desktop", "in_progress"),
        todo("4", "Wait for review", "blocked"),
        todo("5", "Flaky check", "failed"),
        todo("6", "Cleanup", "pending"),
      ],
    }),
  );
  assert.match(multiHtml, /<div class="todo-summary"><b>2 running<\/b><span> · 1 of 6 done<\/span><\/div>/);
  assert.doesNotMatch(multiHtml, /aria-current="step"/, "multi-running rows must not set aria-current=step");
  assert.match(multiHtml, /<li class="todo in_progress" aria-label="Update mobile, in progress">/);
  assert.match(multiHtml, /<li class="todo in_progress" aria-label="Update desktop, in progress">/);
  assert.equal((multiHtml.match(/class="todo-pill now"/g) ?? []).length, 2);
  assert.equal((multiHtml.match(/class="todo-pill blocked"/g) ?? []).length, 1);
  assert.equal((multiHtml.match(/class="todo-pill failed"/g) ?? []).length, 1);

  const itemsOnly = renderToStaticMarkup(
    React.createElement(TodoItems, {
      todos: [todo("1", "Blocked task", "blocked")],
    }),
  );
  assert.match(itemsOnly, /<li class="todo blocked">/);
  assert.match(itemsOnly, /<span class="todo-pill blocked">Blocked<\/span>/);
});
