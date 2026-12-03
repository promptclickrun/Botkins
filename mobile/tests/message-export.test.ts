// Copy-format conversion (src/features/chat/messageExport.ts, a re-export of the desktop app's
// desktop/src/shared/messageExport.ts): shareable Markdown, iMessage Unicode styling, plain text,
// HTML-for-PDF, and that the phone builds the desktop's one implementation.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  COPY_FORMATS,
  formatAsPlainText,
  formatForIMessage,
  formatMessageHtmlForPdf,
  pdfFileSlug,
  shareableMarkdown,
  styleUnicode,
} from "../src/features/chat/messageExport";

test("COPY_FORMATS exposes Markdown, iMessage, PDF, and TXT in order", () => {
  assert.deepEqual(
    COPY_FORMATS.map((f) => [f.id, f.label]),
    [
      ["markdown", "Markdown"],
      ["imessage", "iMessage"],
      ["pdf", "PDF"],
      ["txt", "TXT"],
    ],
  );
});

test("shareableMarkdown strips MEDIA lines and hidden card fences and normalizes blank lines", () => {
  const raw = [
    "Hello world",
    "MEDIA:/tmp/screenshot.png",
    "",
    "",
    "",
    "```botkins-card",
    '{"title":"hidden"}',
    "```",
    "",
    "After card",
  ].join("\n");
  assert.equal(shareableMarkdown(raw), "Hello world\n\nAfter card");
});

test("styleUnicode converts ASCII letters and digits to Mathematical Sans-Serif / Monospace and combines strikethrough", () => {
  assert.equal(styleUnicode("Ab1", { bold: true }), "𝗔𝗯𝟭");
  assert.equal(styleUnicode("Ab1", { italic: true }), "𝘈𝘣1");
  assert.equal(styleUnicode("Ab1", { bold: true, italic: true }), "𝘼𝙗𝟭");
  assert.equal(styleUnicode("Ab1", { monospace: true }), "𝙰𝚋𝟷");
  assert.equal(styleUnicode("hi", { strike: true }), "h\u0336i\u0336");
  // Non-ASCII characters pass through untouched in math styles.
  assert.equal(styleUnicode("café!", { bold: true }), "𝗰𝗮𝗳é!");
});

test("formatForIMessage formats headings, inline styles, links, lists, quotes, code blocks, and tables", () => {
  const md = [
    "# Weekly Report",
    "",
    "Read **bold**, *italic*, ***both***, ~~old~~, and `npm test`.",
    "",
    "See [Docs](https://botkins.app/docs) and [https://example.com](https://example.com).",
    "",
    "- First item",
    "  - Nested item",
    "1. Step one",
    "2. Step two",
    "",
    "> Keep it brief",
    "",
    "```ts",
    "const x = 1;",
    "```",
    "",
    "| Tool | Status |",
    "| --- | --- |",
    "| Mobile | Ready |",
  ].join("\n");

  const out = formatForIMessage(md);
  assert.match(out, /𝗪𝗲𝗲𝗸𝗹𝘆 𝗥𝗲𝗽𝗼𝗿𝘁/);
  assert.match(out, /𝗯𝗼𝗹𝗱/);
  assert.match(out, /𝘪𝘵𝘢𝘭𝘪𝘤/);
  assert.match(out, /𝙗𝙤𝙩𝙝/);
  assert.match(out, /o\u0336l\u0336d\u0336/);
  assert.match(out, /𝚗𝚙𝚖 𝚝𝚎𝚜𝚝/);
  assert.match(out, /Docs \(https:\/\/botkins\.app\/docs\)/);
  assert.ok(!out.includes("https://example.com (https://example.com)"), "self-describing URL is not duplicated");
  assert.match(out, /• First item/);
  assert.match(out, /    • Nested item/);
  assert.match(out, /1\. Step one/);
  assert.match(out, /2\. Step two/);
  assert.match(out, /Keep it brief/);
  assert.match(out, /𝚌𝚘𝚗𝚜𝚝 𝚡 = 𝟷;/);
  assert.match(out, /𝗧𝗼𝗼𝗹  ·  𝗦𝘁𝗮𝘁𝘂𝘀/);
  assert.match(out, /Mobile  ·  Ready/);
});

test("formatAsPlainText strips Markdown and Unicode styling while preserving structure and URLs", () => {
  const md = [
    "## Summary",
    "",
    "Check **important** `code` and [Guide](https://botkins.app/guide).",
    "",
    "- Alpha",
    "  - Beta",
    "1. One",
    "",
    "| Key | Val |",
    "| --- | --- |",
    "| A | 1 |",
  ].join("\n");

  const out = formatAsPlainText(md);
  assert.equal(
    out,
    [
      "Summary",
      "",
      "Check important code and Guide (https://botkins.app/guide).",
      "",
      "• Alpha",
      "    • Beta",
      "1. One",
      "",
      "Key  ·  Val",
      "A  ·  1",
    ].join("\n"),
  );
});

test("formatMessageHtmlForPdf escapes HTML and renders headings, tables, and code blocks", () => {
  const html = formatMessageHtmlForPdf("# Plan <1>\n\n- **Done** `ok`\n\n| A | B |\n| - | - |\n| 1 | 2 |", "My <Title>");
  assert.match(html, /<title>My &lt;Title&gt;<\/title>/);
  assert.match(html, /<h1>Plan &lt;1&gt;<\/h1>/);
  assert.match(html, /<strong>Done<\/strong> <code>ok<\/code>/);
  assert.match(html, /<table>[\s\S]*<th>A<\/th>[\s\S]*<td>1<\/td>[\s\S]*<\/table>/);
  assert.equal(pdfFileSlug("Weekly Status: Q2!"), "weekly-status-q2");
  assert.equal(pdfFileSlug("   "), "message");
});

test("the phone's formatter only re-exports the desktop's shared module", () => {
  const phone = readFileSync(new URL("../src/features/chat/messageExport.ts", import.meta.url), "utf8");
  const code = phone.split("\n").filter((line) => line.trim() && !line.trim().startsWith("//"));
  assert.deepEqual(code, ['export * from "../../../../desktop/src/shared/messageExport";']);
});
