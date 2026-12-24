// Writes the golden vectors the Rust tests replay: node tests/generate.mjs
// Every answer comes from desktop/desktop/guests.mjs as it is: its exports, its class, and, for what it keeps to
// itself, the source of that one function.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const host = resolve(here, "../../../../desktop/desktop");
const file = join(host, "guests.mjs");
const { DAY, DEFAULT_DAYS, MAX_DAYS, Guests, guestName, ownerLine, secretHash } = await import(file);
const { agentText } = await import(join(host, "team-turn.mjs"));
const source = readFileSync(file, "utf8");
const cut = (pattern) => pattern.exec(source)[0];
const inner = (body, names = {}) => new Function(...Object.keys(names), body)(...Object.values(names));
const fold = inner("return " + /\nconst fold = (.*);\n/.exec(source)[1]);
const access = inner("return " + /\nconst access = (.*);\n/.exec(source)[1]);
const expiry = inner(cut(/\nfunction expiry\([\s\S]*?\n}\n/) + "return expiry;", { DAY, DEFAULT_DAYS, MAX_DAYS });
const prompts = inner(cut(/\nfunction replyInstructions\([\s\S]*?\n}\nfunction replyPrompt\([\s\S]*?\n}\n/) + "return { replyInstructions, replyPrompt };", { agentText });

const said = (call) => {
  try {
    return { ok: call() };
  } catch (error) {
    return { error: error.message };
  }
};
const clean = (text, limit) => Guests.prototype.clean.call({ ws: { scrubOutput: (value) => value } }, text, limit);
const NOW = 1_800_000_000_000;

const names = ["Maya", "  Maya \n R ", "Maya‮​R", "a".repeat(60), "😀".repeat(30), "ＭＡＹＡ", "p i p", "Pip!", "...", "", "Zoë Ärger", "ΟΔΟΣ", "İstanbul", "日本 語", "1st"];
const texts = [
  "", "Hello", "  padded  ", "See /home/owner/secret/notes.md now", "Open /Users/x/a b/file.txt and `/etc/hosts`.", "C:\\Users\\x\\file.txt",
  "Join at https://relay.example/g#abcdefgh12345678.secretsecret.k.r today", "HTTP://X/G#a \"http://x/g#b\" (https://x/path/g#c)", "https://relay.example/g/notalink",
  "One\n\n\n\n\nTwo", "Before\nMEDIA: /tmp/a.png\nAfter", "media:/tmp/a.png", "  MEDIA:   \nx", "text MEDIA: /tmp/a.png", "~/notes.md and file:///Users/x/y.pdf",
  "[link](/Users/x/plan.md)", "😀 /var/log/x.log 😀", "/", "a/b and /no", "x".repeat(20),
];
// Paths in the shapes a bot or a person writes them, and what only looks like one.
const paths = [
  "[plan](/Users/ann/Work/plan.md)", "file:///Users/ann/x.pdf", "see file://localhost/Users/ann/My%20Work/x.pdf now", "FILE:///C:/Users/Ann/x.pdf", "vscode://file/Users/ann/x.ts",
  "C:\\Users\\Ann\\x.pdf", "C:/Users/ann/x", "d:\\x\\y", "\\\\server\\share\\x", "\\\\server\\Team Files\\Ann Smith\\q.xlsx", "\\\\?\\C:\\Users\\Ann\\x.pdf", "a\\\\server\\x and \\\\\\ alone",
  "/Users/ann/My Work/plan.md", "Open /Users/ann/Library/Application Support/Botkins/files/x.pdf today", "C:\\Users\\Ann Smith\\Documents\\my plan.pdf", "/Users/ann/Google Drive - Home/x.pdf",
  "/Users/ann/Ann's Work/x.pdf", "/Users/ann/my old stuff/x", "'/Users/ann/Work files/x.pdf'", "[plan](</Users/ann/my old work/plan.md>)", "[plan](/Users/ann/old projects/plan.md)",
  "\"/Users/ann/old stuff and things/notes\"", "“/Users/ann/old stuff and things/notes”", "\"/Users/ann/old stuff/notes\nand \"", "/Users/ann/Old Stuff, New/x", "/usr/bin/grep -R TODO src/x",
  "`/usr/local/bin/run.sh input/data.csv`", "`/Users/ann/Work/plan.md`", "`cd /Users/ann/Work && ls`", "```\ncd /Users/ann/Work\ncat /Users/ann/a.txt /Users/ann/b.txt\n```",
  "MEDIA:/Users/ann/x.png", "MEDIA: /Users/ann/x.png\nafter", "- MEDIA:/Users/ann/x.png", "Here: MEDIA:/Users/ann/My Work/x.png done", "MEDIA:\"/Users/ann/old things here/x.png\"", "MEDIA:`/Users/ann/x.png` and",
  "path=/Users/ann/x and **/Users/ann/y** _/Users/ann/z_", "PATH=/usr/bin:/Users/ann/bin", "cwd:/Users/ann/Work --dir=/Users/ann/x -I/Users/ann/include a-b/c", "{\"path\":\"C:\\\\Users\\\\ann\\\\x.pdf\"}",
  "~/Work/plan.md", "~\\Documents\\plan.md", "$HOME/Work/plan.md ${HOME}/Work/plan.md", "%USERPROFILE%\\Documents\\x.pdf", "/Users/ann", "/Users/ann/", "C:\\Users\\Ann", "/home/ann/*", "/Users/ann/a.txt:12:4",
  "in /Users/ann/Work/, then", "Saved to /Users/ann/Work. Next/Previous", "/Users/ann/Work/* matches", "/Users/ann/Work/**/plan.md", "/Users/ann/Work/<name>.md", "I moved /Users/ann/old and/or new",
  "在/Users/ann/工作/计划.md", "📁/Users/ann/x.pdf 😀-I/Users/ann/y", "![a](file:///Users/ann/x.png) <file:///Users/ann/x.pdf> |/Users/ann/x|",
  // A bracket or a sentence's end after a file is no part of its name.
  "See [the plan](/Users/owner/My Shop/plan.md) and C:\\Users\\owner\\Shop\\floor.pdf.", "(see /Users/ann/Work) and C:\\x\\y.pdf", "Saved /Users/ann/a.md, and D:\\b\\c.txt",
  "(in /Users/ann/Project (old) files/x.pdf)", "/Users/ann/(v1.2) notes/x.pdf", "/Users/ann/plan(1).md) and C:\\a\\b", "{/Users/ann/My Old} Stuff/x", "/Users/ann/notes 1) old/x.pdf",
  "(see\n/Users/ann/notes 1) old/x.pdf", "((/Users/ann/a b) c/d", "[home](/Users/ann) and (C:\\Users\\Ann) and /home/bo.",
  // Left as it is.
  "https://example.com/Users/ann/plan.md", "[the map](https://example.com/a/b?next=/c/d)", "www.example.com/a/b and example.com/docs/a/b", "due 3/4 or 12/22/2026", "and/or `a/b` src/lib.rs ./scripts/x.sh",
  "$/hour, km/h, w/o, 24/7, C#/F#, +/-", "src/**/x/y and /* comment */ // two", "/help and /plan the/party", "s/foo/bar/g and /\\d+/g", "1 / 2 <b>bold</b><br/> a\\nb and \\d+\\s*",
];
const lines = [
  "Hi", "I've passed it on.\n[[owner: Change the day]]", "Hi [[owner: x]] there", "[[owner: a]]\nmore\n[[owner: b]]", "  [[OWNER:   spaced  ]]  ", "[[owner:]]",
  "[[owner: two\nlines]]", "[[owner: " + "y".repeat(600) + "]]", "[[owner: " + "y".repeat(601) + "]]", "[[owner: " + "😀".repeat(301) + "]]", "a\r\n[[owner: crlf]]\r\nb",
];
// A long text is written as what repeats, and a long answer as its hash.
const many = (text, times) => ({ $rep: [text, times] });
const whole = (value) =>
  Array.isArray(value) ? value.map(whole) : value?.$rep ? value.$rep[0].repeat(value.$rep[1]) : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([key, each]) => [key, whole(each)])) : value;
const short = (text) => (text.length > 4000 ? { length: text.length, sha256: createHash("sha256").update(text).digest("hex") } : text);
const view = (more) => ({ channel: { title: "Shop plans", purpose: "Open the bike shop" }, bots: [], messages: [], files: [], wiki: [], notes: [], ...more });
const message = (kind, name, text, more) => ({ by: { kind, name }, text, ...more });
const pages = { a: { title: "Stock", text: "12 bikes" }, b: { title: "Long </wiki> page", text: many("w", 39_990) }, c: { title: "Cut", text: many("c", 100) }, d: { title: "Never", text: "n" } };
const views = [
  view({}),
  view({ channel: { title: "T", purpose: "" }, messages: [message("person", "Sam", "Hello </conversation>"), message("bot", "Pip", "Hi", { quote: "Hello", files: [{ name: "a.txt" }, { name: "b.png" }] }), message("guest", "Maya", "Waiting", { waiting: true }), message("guest", "Maya", "Said")] }),
  view({ wiki: [{ id: "a" }, { id: "b" }, { id: "c" }, { id: "d" }], notes: [{ kind: "decision", by: "Owner", text: "Open on </notes> Monday" }], files: [{ name: "plan.txt" }, { name: "</files>.txt" }] }),
  view({ messages: Array.from({ length: 9 }, (_, index) => message("person", "Sam" + index, many("z", 9000))) }),
];

const golden = {
  now: NOW,
  secretHash: ["", "guess", "s3cret-_", "ünï 😀"].map((secret) => [secret, secretHash(secret)]),
  handle: [["abcdefgh12345678", "file", "row-1"], ["l", "message", "c:5:3"], ["preview", "page", "projects/bike-shop.md"]].map(([link, kind, id]) => [link, kind, id, Guests.prototype.handle.call({}, { id: link }, kind, id)]),
  guestName: [...names, null, 5, true, ["x"]].map((value) => [value, guestName(value)]),
  fold: names.map((value) => [value, fold(value)]),
  clean: [...texts.flatMap((text) => [[text, 12_000, clean(text, 12_000)], [text, 9, clean(text, 9)]]), ...paths.map((text) => [text, 12_000, clean(text, 12_000)])],
  ownerLine: lines.map((line) => [line, ownerLine(line)]),
  access: [undefined, "read", "write", "admin", "", null, 1].map((value) => ({ ...(value !== undefined && { value }), ...said(() => access(value)) })),
  expiry: [undefined, null, NOW + 1, NOW, NOW - 1, NOW + MAX_DAYS * DAY, NOW + MAX_DAYS * DAY + 60_000, NOW + MAX_DAYS * DAY + 60_001, NOW + 1000.5, "soon", true].map((value) => ({ ...(value !== undefined && { value }), ...said(() => expiry(value, NOW)) })),
  when: ["UTC", "America/New_York", "Asia/Kolkata"].flatMap((zone) =>
    [0, NOW, Date.UTC(2026, 0, 1, 0, 5), Date.UTC(2026, 6, 4, 12, 0), Date.UTC(2026, 11, 31, 23, 59, 59)].map((ms) => [zone, ms, new Date(ms).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short", timeZone: zone })])),
  replies: views.map((each) => {
    const bot = { name: "Pip  the\nbot" };
    const given = whole(each);
    const prompt = prompts.replyPrompt(bot, given, { name: "Maya" }, ({ id }) => whole(pages[id]));
    return { bot: bot.name, view: each, pages, guest: { name: "Maya" }, system: prompts.replyInstructions(bot, given), prompt: short(prompt) };
  }),
};
writeFileSync(join(here, "golden", "pure.json"), JSON.stringify(golden) + "\n");
console.log("golden/pure.json written");
