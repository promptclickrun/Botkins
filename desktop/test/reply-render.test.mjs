import test from "node:test";
import assert from "node:assert/strict";
import { unlinkSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { build } from "esbuild";

globalThis.window ??= { botkins: {} };
const bundle = new URL(`.reply-render-${process.pid}.mjs`, import.meta.url);
await build({
  stdin: {
    contents: 'export { AnswerText } from "./StreamingText"; export { LiveSegment } from "./LiveSegment"; export { WorkStory } from "./WorkStory";',
    resolveDir: fileURLToPath(new URL("../src/", import.meta.url)),
  },
  outfile: fileURLToPath(bundle),
  bundle: true, platform: "node", format: "esm", jsx: "automatic",
  external: ["react", "react-dom", "react/jsx-runtime"],
  loader: { ".css": "empty", ".wav": "empty" },
  plugins: [{
    name: "activity-inspector",
    setup(b) {
      b.onLoad({ filter: /\/ChatActivity\.tsx$/ }, () => ({
        contents: "export const StepDetailBody = () => null, KindIcon = () => null;",
      }));
      b.onLoad({ filter: /\/src\/Avatar\.tsx$/ }, () => ({ contents: "export const BotAvatar = () => null, Avatar = BotAvatar, useAvatarAnimations = () => true;" }));
    },
  }],
});
const { AnswerText, LiveSegment, WorkStory } = await import(bundle.href).finally(() => unlinkSync(bundle));
const render = (component, props) => renderToStaticMarkup(createElement(component, props));

test("the desktop bubble says the call under way, then one line says what the turn did", () => {
  const step = { id: "s", name: "web_search", input: '{"domains":["notion.so","linear.app"]}', started: 10, status: "Running" };
  const run = { chatId: "chat", id: "r", status: "Working", time: 0, steps: [step] };
  const work = render(LiveSegment, { lineKey: "chat:r", run, bots: [], jobs: [], showTools: true, showThinking: true });
  assert.match(work, /aria-label="Searching 2 websites"/);
  assert.doesNotMatch(work, /<img|domains/);
  Object.assign(step, { status: "Done", finished: 15000 });
  const saved = render(WorkStory, { run: { ...run, status: "Completed", finished: 15000 }, updates: [], persons: [] });
  assert.match(saved, />Completed · 1 action · 15s</);
});

test("live Markdown and the saved answer share gallery and list structure without loading remote markup", () => {
  const text = "My **pick**.\n\n### [Lunch](https://dinner.example)\n![Meal](https://dinner.example/lunch.jpg)\n★ 4.3 · $$\nTry the **soup**.\n\n#### [Another](https://other.example)\nOpen for dinner.";
  for (const streaming of [true, false]) {
    const html = render(AnswerText, { text, previews: true, streaming });
    assert.match(html, /<strong>pick<\/strong>/);
    assert.match(html, /class="reply-place"/);
    assert.match(html, /class="reply-place compact"/);
    assert.match(html, /★ 4.3 · \$\$/);
    assert.match(html, /<strong>soup<\/strong>/);
    assert.equal(html.includes("ink-new"), streaming);
    assert.doesNotMatch(html, /<img src="https?:/);
  }
  const plain = render(AnswerText, { text, previews: false });
  assert.doesNotMatch(plain, /reply-place|preview-pending|<img/);
  assert.match(plain, /<strong>soup<\/strong>/);
  assert.match(render(AnswerText, { text: "[Book](https://dinner.example)", previews: true }), /preview-pending/);
});
