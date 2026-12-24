// The pure functions: what a query, a reply, a file address or a title turns into.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { desktop, FIXED_NOW, R, rec } from "./lib.mjs";
import { terms } from "../../../../../desktop/desktop/session-search.mjs";
import { autoSummarizeField, titleFrom } from "../../../../../desktop/desktop/summaries.mjs";
import { parseFaq, searchFaq, words } from "../../../../../desktop/desktop/how-to-botkins.mjs";
import { pagePath, wikiPath } from "../../../../../desktop/desktop/wiki.mjs";
import { pastedName, pathsFromFileUrls, pathsFromPlist, readClipboardFilePaths } from "../../../../../desktop/desktop/pasted-files.mjs";
import { wikiExportName } from "../../../../../desktop/desktop/phonefiles.mjs";

export function run() {
  rec("pure", "terms", ["acme", "  acme  renewal ", "\"three year\" renewal", "\"a\" \"a\" a", "\"\"", "   ", "", 7, null, "UPPER lower Upper", "\"open quote", "x ".repeat(40), "tab\tsep\nline", "\"  padded  \" word", "“smart” quotes"], (query) => terms(query));
  rec("pure", "titleFrom", ["Planning the launch", "Title: Planning the launch.", "chat title: **Launch**", "\n\n  \"Quoted title\"  \nsecond line", "“Smart quotes”", "title", "Chat Title", "# Heading #", "`code`", "Plain.。", "", null, "x ".repeat(60), "a".repeat(100), "word ".repeat(30), "  \n  ", "Title:", "Launch   plan\t today"], (reply) => titleFrom(reply));
  rec("pure", "autoSummarize", [0, 5, 30, 10, 4, 31, 7.5, "10", null, -1, true], (v) => autoSummarizeField(v));
  rec("pure", "wikiPath", [" topics/acme.md ", "./topics\\acme/", "../x.md", "a/../../x.md", ".history/x.md", "a/.trash/b.md", "/", "a//b.md", "a/ b.md", 'a/"b".md', "x".repeat(300), "", "é/ü.md", "a/b/c/d/e/f/g.md", "a/b/c/d/e/f.md", "A\u0301/b", 7, null], (v) => wikiPath(v ?? undefined));
  rec("pure", "pagePath", ["topics/acme", "topics/acme.MD", "topics/acme.md", " x ", "", 3], (v) => pagePath(v));

  const faq = JSON.parse(readFileSync(join(desktop, "skills/how-to-botkins/faq.json"), "utf8"));
  rec("pure", "words", ["How do I install Botkins on my phone?", "what does it cost", "C++ and c# .net", "a b c", "", null, "the the the", "x ".repeat(40), "phone-app e-mail", "ÀÉ café"], (q) => words(q));
  const queries = ["install", "phone app", "price cost", "privacy", "limits", "how do I use voice", "", "zzzzzz", "wiki", "the", "backup"];
  rec("pure", "searchFaq", queries.flatMap((q) => [[q, null, null], [q, faq.sections[0].id, 3]]), ([q, section, limit]) => searchFaq(parseFaq(faq), q, { ...(section && { section }), ...(limit && { limit }) }));
  rec("pure", "parseFaq", [
    "@bundled",
    "{}", "[]", "null", JSON.stringify({ sections: [] }),
    JSON.stringify({ botkinsVersion: "1.2.3", built: "2026-01-01", sections: [{ id: "s", title: "T", items: [{ id: "a", question: "Q?", answer: "A.", url: "https://botkins.app/x" }, { id: "b", question: "Q2", answer: "A2", url: "https://evil.example/x" }, { id: "", question: "Q3", answer: "A3" }, { id: "c", question: "", answer: "A4" }, { id: "d", question: "Q5", answer: "x".repeat(3000) }] }, { id: "empty", items: [] }, null] }),
    JSON.stringify({ sections: [{ id: "s", items: [{ id: "a", question: "Q", answer: "A" }] }] }),
    JSON.stringify({ sections: Array.from({ length: 60 }, (_, n) => ({ id: "s" + n, title: "T" + n, items: [{ id: "i" + n, question: "Q" + n, answer: "A" + n }] })) }),
  ], (text) => parseFaq(text === "@bundled" ? JSON.stringify(faq) : text));

  rec("pure", "pastedName", [
    [undefined, "image/png"], ["", "image/png"], ["Screenshot.png", "image/png"], ["a/b\\c.txt", "text/plain"], [null, "application/pdf"], [undefined, "image/jpeg"], [undefined, "image/webp"], [undefined, "image/gif"],
    [undefined, "text/plain"], [undefined, "application/octet-stream"], [undefined, null], ["  spaced name .md ", ""], ["..", "image/png"], ["x".repeat(300) + ".txt", "text/plain"], ["émoji 😀.png", "image/png"], [undefined, "audio/mpeg"], [undefined, "video/mp4"], [undefined, "application/zip"], ["noext", "image/png"], [undefined, "text/markdown"],
  ], ([name, type]) => pastedName(name ?? undefined, type, new Date(FIXED_NOW)));
  rec("pure", "fileUrls", ["file:///tmp/a.txt", "file:///tmp/a%20b.txt\nfile:///tmp/c.txt", "FILE:///tmp/up.txt", "file://localhost/tmp/l.txt", "file://host/tmp/h.txt", "http://x/y\nfile:///ok", "  file:///trim  \r\n\r\nfile:///two\0file:///three", "", null, "file:///tmp/%E2%82%AC.txt", "file:///tmp/%zz", "file:///tmp/a%2Fb"], (t) => pathsFromFileUrls(t ?? undefined));
  rec("pure", "plist", ["<array><string>/a/b</string><string>/c &amp; d</string></array>", "<string></string>", "no strings", "<string>&lt;x&gt; &quot;q&quot; &apos;s&apos;</string>", "<string>a\nb</string>", "", null], (x) => pathsFromPlist(x ?? undefined));
  rec("pure", "clipboard", [
    ["darwin", { NSFilenamesPboardType: "<string>/a/one</string><string>/a/two</string><string>/a/one</string>" }, 10],
    ["darwin", { "public.file-url": "file:///b/one\nfile:///b/two" }, 10],
    ["darwin", { NSFilenamesPboardType: "nothing", "public.file-url": "file:///c/x" }, 10],
    ["darwin", { NSFilenamesPboardType: "throw", "public.file-url": "file:///d/x" }, 10],
    ["darwin", { NSFilenamesPboardType: "<string>/a/1</string><string>/a/2</string><string>/a/3</string>" }, 2],
    ["darwin", { NSFilenamesPboardType: "<string>relative/x</string><string>/abs/y</string><string>~/z</string>" }, 10],
    ["linux", { "text/uri-list": "file:///l/one\nfile:///l/two" }, 10],
    ["linux", { "x-special/gnome-copied-files": "copy\nfile:///g/one" }, 10],
    ["linux", {}, 10],
    ["win32", { FileNameW: "latin:C:\\Users\\a\\b.txt" }, 10],
    ["win32", {}, 10],
  ], ([platform, formats, limit]) => {
    const made = Object.fromEntries(Object.entries(formats).map(([k, v]) => [k, v.startsWith("latin:") ? v.slice(6) : v]));
    const fake = { readBuffer: (format) => { const v = made[format]; if (v === "throw") throw new Error("no"); if (v === undefined) return Buffer.alloc(0); return format === "FileNameW" ? Buffer.from(v + "\0", "utf16le") : Buffer.from(v, "utf8"); } };
    return readClipboardFilePaths(fake, platform, limit);
  });
  rec("pure", "wikiExportName", [null, "", "  ", "My wiki", "a/b\\c:d*e?f\"g<h>i|j", "tab\t\nnew\u0001line", "x".repeat(200), "  lead and trail  ", "é ".repeat(60), 42, true, "a".repeat(79) + " b", "a".repeat(79) + "   b", ["a", "b"], "😀".repeat(50)], (v) => wikiExportName(v ?? undefined));
}
