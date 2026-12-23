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
    contents: 'export { AnswerText } from "./StreamingText"; export { Ink } from "./replyInk"; export { LiveSegment } from "./LiveSegment"; export { WorkStory } from "./WorkStory";',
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
const { AnswerText, Ink, LiveSegment, WorkStory } = await import(bundle.href).finally(() => unlinkSync(bundle));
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
    assert.doesNotMatch(html, /ink-word/);
    assert.doesNotMatch(html, /<img src="https?:/);
  }
  const plain = render(AnswerText, { text, previews: false });
  assert.doesNotMatch(plain, /reply-place|preview-pending|<img/);
  assert.match(plain, /<strong>soup<\/strong>/);
  assert.match(render(AnswerText, { text: "[Book](https://dinner.example)", previews: true }), /preview-pending/);
});

const inked = (html) => [...html.matchAll(/<span class="ink-word"[^>]*>(.*?)<\/span>/gs)].map((match) => match[1].replace(/<[^>]+>/g, "")).join("");
const plain = (html) => html.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();

test("only the new words fade, and the reply reads and lays out as it would without it", () => {
  const seen = "Here is the **short** answer, ";
  const text = seen + "with `some code`, a [link](https://dinner.example) and an \u{1f468}\u200d\u{1f373}.";
  const release = { from: seen.length, to: text.length, pace: 2, at: Date.now() };
  for (const streaming of [true, false]) {
    const html = render(AnswerText, { text, streaming, ink: true, release });
    assert.equal(inked(html).trim(), "with some code, a link and an \u{1f468}\u200d\u{1f373}.");
    assert.match(html, /<p>Here is the <strong>short<\/strong> answer,/);
    assert.equal(html.replace(/<span class="ink-word"[^>]*>(.*?)<\/span>/gs, "$1"), render(AnswerText, { text, streaming }));
    assert.match(html, /<span class="ink-word"[^>]*><code>some code<\/code><\/span>/, "code fades whole");
  }
});

test("code blocks and tables have no fade, and a block that was there stays still", () => {
  const first = "Settled words.\n\n", rest = "```js\nlet a = 1;\n```\n\n| A | B |\n| - | - |\n| cell | cell |\n\nNew words.";
  const html = render(AnswerText, { text: first + rest, streaming: true, ink: true, release: { from: first.length, to: first.length + rest.length, pace: 1, at: Date.now() } });
  assert.equal(inked(html).trim(), "New words.");
  assert.match(plain(html), /Settled words\..*let a = 1;.*cell.*New words\./);
});

test("right-to-left words stay whole, and long text without spaces fades in short pieces", () => {
  const release = (to, pace = 12) => ({ from: 0, to, pace, at: Date.now() });
  const arabic = "\u0627\u0644\u0645\u0633\u062a\u0634\u0641\u064a\u0627\u062a\u0648\u0627\u0644\u0645\u062f\u0627\u0631\u0633 \u0645\u0631\u062d\u0628\u0627";
  assert.equal(render(AnswerText, { text: arabic, streaming: true, ink: true, release: release(arabic.length) }).match(/ink-word/g).length, 2);
  const chinese = "\u6f22\u5b57".repeat(18);
  const html = render(AnswerText, { text: chinese, streaming: true, ink: true, release: release(36) });
  assert.equal(html.match(/ink-word/g).length, 3);
  assert.equal(plain(html), chinese);
  const fast = render(AnswerText, { text: "one two three four five six", streaming: true, ink: true, release: release(27, .5) });
  assert.equal(fast.match(/ink-word/g).length, 1, "words that start in the same frame share one animation");
});

test("words go on from one release to the next, and are plain text once they have come in", () => {
  const ink = new Ink();
  const starts = (text) => {
    const tree = { type: "root", children: [{ type: "text", value: text }] };
    ink.mark(tree);
    return tree.children.filter((node) => node.tagName).map((node) => [node.children[0].value.trim(), Math.round(node.properties["data-ink"])]);
  };
  ink.write("One two", { from: 0, to: 7, pace: 10, at: 1000 }, () => "");
  assert.deepEqual(starts("One two"), [["One", 1000], ["two", 1030]]);
  ink.write("One two three", { from: 7, to: 13, pace: 10, at: 1050 }, () => "");
  assert.deepEqual(starts("One two three"), [["One", 1000], ["two", 1030], ["three", 1070]], "after the words before it");
  ink.write("One two three four", { from: 13, to: 18, pace: 10, at: 1900 }, () => "");
  assert.deepEqual(starts("One two three four"), [["four", 1900]]);
  ink.write("One two three four, all at once", undefined, () => "");
  assert.deepEqual(starts("One two three four, all at once"), []);
});
