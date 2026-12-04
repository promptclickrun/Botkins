// Copy-format conversion (src/shared/messageExport.ts, also built into the phone): shareable Markdown, iMessage Unicode styling,
// plain text, and print-ready PDF HTML.
import assert from "node:assert/strict";
import test from "node:test";
import {
  COPY_FORMATS,
  formatAsPlainText,
  formatForIMessage,
  formatMessageHtmlForPdf,
  pdfFileSlug,
  repairFences,
  shareableMarkdown,
  styleUnicode,
  transcriptMarkdown,
} from "../src/shared/messageExport.ts";

test("repairFences closes an unclosed backtick fence", () => {
  assert.equal(repairFences("Here:\n```js\nconst a = 1;"), "Here:\n```js\nconst a = 1;\n```");
  assert.equal(repairFences("```\ncode\n\n\n"), "```\ncode\n```");
});

test("repairFences matches a longer fence and does not close it with a shorter one", () => {
  assert.equal(repairFences("````md\n```\ninner\n```"), "````md\n```\ninner\n```\n````");
  assert.equal(repairFences("`````\nx\n`````"), "`````\nx\n`````");
});

test("repairFences closes tilde fences with tildes and ignores backticks inside them", () => {
  assert.equal(repairFences("~~~~\n```\nstill code"), "~~~~\n```\nstill code\n~~~~");
  assert.equal(repairFences("~~~\na\n~~~\n```py\nb"), "~~~\na\n~~~\n```py\nb\n```");
});

test("repairFences leaves closed fences and inline backticks alone", () => {
  for (const md of ["```\na\n```\n\nafter", "Use ``` `code` ``` inline", "plain text", "```ts\nx\n```\n~~~\ny\n~~~"]) {
    assert.equal(repairFences(md), md);
  }
});

test("transcriptMarkdown repairs each message so a cut-off fence does not swallow the next", () => {
  const out = transcriptMarkdown("Fix it", [
    { speaker: "You", text: "show me" },
    { speaker: "Alfie", text: "```sh\nnpm test" },
    { speaker: "You", text: "thanks\nMEDIA:/x.png" },
    { speaker: "Alfie", text: "  " },
  ]);
  assert.equal(out, "# Fix it\n\n---\n\n**You**\n\nshow me\n\n---\n\n**Alfie**\n\n```sh\nnpm test\n```\n\n---\n\n**You**\n\nthanks\n");
});

test("COPY_FORMATS exposes Markdown, iMessage, PDF, and TXT", () => {
  assert.deepEqual(
    COPY_FORMATS.map((f) => f.id),
    ["markdown", "imessage", "pdf", "txt"],
  );
});

test("shareableMarkdown strips MEDIA lines and botkins card blocks", () => {
  const src = "Hi\nMEDIA:/a/b.png\n\n\n```botkins-card\n{}\n```\n\nBye";
  assert.equal(shareableMarkdown(src), "Hi\n\nBye");
});

test("formatForIMessage renders headings, bold, italic, bold-italic, mono, strike, lists, tables, and links", () => {
  assert.equal(styleUnicode("Az0", { bold: true }), "𝗔𝘇𝟬");
  assert.equal(styleUnicode("Az", { italic: true }), "𝘈𝘻");
  assert.equal(styleUnicode("Az9", { bold: true, italic: true }), "𝘼𝙯𝟵");
  assert.equal(styleUnicode("Az9", { monospace: true }), "𝙰𝚣𝟿");

  const md = [
    "# Title",
    "",
    "**Bold** *Ital* ***Both*** ~~Strike~~ `code` [Site](https://botkins.app)",
    "",
    "- One",
    "  - Sub",
    "1. First",
    "",
    "| Col1 | Col2 |",
    "| --- | --- |",
    "| X | Y |",
  ].join("\n");

  const out = formatForIMessage(md);
  assert.match(out, /𝗧𝗶𝘁𝗹𝗲/);
  assert.match(out, /𝗕𝗼𝗹𝗱/);
  assert.match(out, /𝘐𝘵𝘢𝘭/);
  assert.match(out, /𝘽𝙤𝙩𝙝/);
  assert.match(out, /S\u0336t\u0336r\u0336i\u0336k\u0336e\u0336/);
  assert.match(out, /𝚌𝚘𝚍𝚎/);
  assert.match(out, /Site \(https:\/\/botkins\.app\)/);
  assert.match(out, /• One\n    • Sub/);
  assert.match(out, /1\. First/);
  assert.match(out, /𝗖𝗼𝗹𝟭  ·  𝗖𝗼𝗹𝟮\nX  ·  Y/);
});

test("formatAsPlainText strips markup and keeps list/table structure", () => {
  const md = "# Head\n\n**Hi** *there* [Link](https://example.com) and [example.com](https://example.com)\n\n- A\n1. B";
  const out = formatAsPlainText(md);
  assert.equal(out, "Head\n\nHi there Link (https://example.com) and example.com\n\n• A\n1. B");
});

test("formatMessageHtmlForPdf renders safe HTML and slugifies filenames", () => {
  const html = formatMessageHtmlForPdf("## Notes\n\n> Quoted <script>", "Team Update #4");
  assert.match(html, /<h2>Notes<\/h2>/);
  assert.match(html, /<blockquote><p>Quoted &lt;script&gt;<\/p><\/blockquote>/);
  assert.equal(pdfFileSlug("Team Update #4"), "team-update-4");
});
