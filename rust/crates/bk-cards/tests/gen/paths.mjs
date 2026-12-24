import { findPathSpans, isLinkablePath } from "../../../../../desktop/desktop/path-detector.mjs";
import { rec } from "./lib.mjs";

const texts = [
  "See /tmp/report.pdf and ~/Pictures/photo.png and MEDIA: /tmp/movie.mp4.",
  "`/tmp/with space/report.pdf`",
  "C:\\Users\\demo\\file.txt",
  "https://example.com/a /tmp/a/b a/b 16/9 file:///tmp/a \\\\server\\share",
  "```\n/tmp/whole-line.txt\nsee /tmp/inside.txt\n```",
  "```\n'/tmp/a b/c.txt'\n```\nafter /x/y",
  "MEDIA:/Users/me/Library/Application Support/Botkins/a.png",
  "- MEDIA:/Users/me/Library/Application Support/Botkins/a.png  ",
  "> MEDIA: /tmp/a.png and the source is /tmp/b.txt",
  "MEDIA:\"/tmp/a b.png\" then MEDIA:'/tmp/c d.png' and MEDIA:`/tmp/e f.png`",
  "xMEDIA:/tmp/a.png MEDIA:/tmp/b.png)",
  "MEDIA:C:\\Users\\A B\\file name.png",
  "MEDIA:/tmp/a.png MEDIA:/tmp/b.png",
  "[link](/tmp/a.txt) (/tmp/b.txt) “/tmp/c d.txt” ‘/tmp/e.txt’ \"/tmp/f g.txt\" '/tmp/h i.txt'",
  "``/tmp/a`b.txt`` and `` /tmp/x`` and ``/tmp/y`",
  "😀 /tmp/émoji/😀.txt, then ~/a/b/c.d!",
  "//double/slash /single /a/./b /a/../b /a//b ~/ ~/x",
  "line one\r\n/tmp/crlf.txt\r\n```\r\n/tmp/fenced.txt\r\n```",
  "~~~\n\"/tmp/q a\"\n~~~\n/tmp/z",
  "a`/tmp/x`b /tmp/y)).",
  "(/tmp/paren.txt) [/tmp/br.txt] {/tmp/cu.txt} </tmp/an.txt>",
  "",
  "   ",
  "/",
  "/a",
  "/a/b/",
  "D:/x/y.txt and d:\\x\\y.txt and 1:/x",
];
rec("paths", "spans", texts, (text) => findPathSpans(text));
const values = ["/a/b", "/a", "//a/b", "~/a", "~/", "C:\\a", "C:/", "C:", "/a b/c", " /a/b", "/a/b ", "/a/ b", "/a/b\u0001", "/a/\u007fb", "/a\u00a0/b", "http://x/y", "/" + "a".repeat(1100), "/" + "a/".repeat(500), "~/a/./b", "~/a//b", "C:\\a\\\\b", "/é/ü", "/a/b/c/"];
rec("paths", "linkable", values, (v) => [isLinkablePath(v), isLinkablePath(v, true)]);
