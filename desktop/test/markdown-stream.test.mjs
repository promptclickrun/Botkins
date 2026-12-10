// The streaming reply's block splitter works on what arrived, not on the whole text again
// (src/markdownBlocks.ts, createBlockSplitter): its blocks match splitting the whole text, it scans
// each character about once as the text grows, and it says when the last block is an open code fence.
import test from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeHighlight from "rehype-highlight";
import { createBlockSplitter, splitMarkdownBlocks, streamBlocks } from "../src/markdownBlocks.ts";

const render = (source) =>
  renderToStaticMarkup(createElement(Markdown, { remarkPlugins: [[remarkGfm, { singleTilde: false }]], rehypePlugins: [[rehypeHighlight, { detect: false }]] }, source));
const html = (source) => render(source).replace(/>\s+</g, "><").trim();

const samples = [
  "# Title\n\nFirst paragraph with `code` and **bold**.\n\nSecond [link](https://example.com).",
  "- one\n- two\n\n- loose three\n\n  continued\n\nAfter the list.",
  "```ts\nconst a = 1;\n\n\nconst b = 2;\n```\n\nafter\n\n~~~\nx\n\n~~~~\n\ny\n~~~\n\nend",
  "- a\n\n  ```\n  x\n\n```\n\nb",
  "- a\n\n  ```\n  x\n\ny\n\n  ```\n\nb",
  "```a``` is inline.\n\nprose\n\n```\none\n\ntwo\n```\n\nafter",
  "Intro\n\n```py\nprint(1)\n```\nRight after the fence.\n\n```\nopen to the end",
  "para\n\n    indented code\n\nnext",
  "text [x]: not a definition\n\n[x]: https://example.com\n\nafter",
];

test("growing text split piece by piece gives the same blocks as splitting it whole", () => {
  for (const text of samples) {
    const splitter = createBlockSplitter();
    for (let end = 0; end <= text.length; end++) {
      const source = text.slice(0, end);
      assert.deepEqual(splitter.split(source)?.blocks ?? null, splitMarkdownBlocks(source), JSON.stringify(source));
    }
  }
});

test("each streamed prefix still renders as the whole text does, with the splitter", () => {
  for (const text of samples) {
    const splitter = createBlockSplitter();
    for (let end = 0; end <= text.length; end++) {
      const source = text.slice(0, end);
      assert.equal(streamBlocks(source, splitter).map(html).join(""), html(source), JSON.stringify(source));
    }
  }
});

test("a growing text is scanned about once, not again on every tick", () => {
  const text = "## Plan\n\n" + "Some words about the plan. ".repeat(40) + "\n\n```ts\n" + Array.from({ length: 200 }, (_, i) => `plant(${i});`).join("\n") + "\n```\n\nDone.";
  const splitter = createBlockSplitter();
  for (let end = 0; end <= text.length; end += 7) splitter.split(text.slice(0, end));
  splitter.split(text);
  // Each tick rescans at most the line it is in; whole-text splitting would scan ~n²/14 characters.
  assert.ok(splitter.scanned < text.length * 3, `scanned ${splitter.scanned} for ${text.length}`);
});

test("text that changed before its end (a redacted secret) starts the split again", () => {
  const splitter = createBlockSplitter();
  splitter.split("key sk-abcdef\n\nmore");
  assert.deepEqual(splitter.split("key [redacted]\n\nmore and more").blocks, ["key [redacted]\n\n", "more and more"]);
});

test("an open code fence at the start of the last block is reported with its language and code", () => {
  const splitter = createBlockSplitter();
  assert.deepEqual(splitter.split("intro\n\n```ts title\nconst a = 1;\nconst b").openFence, { language: "ts", code: "const a = 1;\nconst b" });
  assert.equal(splitter.split("intro\n\n```ts title\nconst a = 1;\nconst b\n```").openFence, undefined);
  // A fence inside a list item is not reported: its block is a list.
  assert.equal(createBlockSplitter().split("- a\n\n  ```\n  x").openFence, undefined);
  assert.deepEqual(createBlockSplitter().split("```").openFence, { language: "", code: "" });
});

test("a closed fence that opened its block ends the block, so later text leaves it as it is", () => {
  const blocks = createBlockSplitter().split("```js\nx()\n```\nnext line").blocks;
  assert.deepEqual(blocks, ["```js\nx()\n```\n", "next line"]);
  assert.equal(streamBlocks("```js\nx()\n```\nnext line")[0], "```js\nx()\n```");
});

test("blank lines at the end of the open block are left off while no fence is open", () => {
  assert.deepEqual(streamBlocks("first\n\nsecond\n\n"), ["first", "second"]);
  assert.deepEqual(streamBlocks("```\ncode\n\n"), ["```\ncode\n\n"]);
});
