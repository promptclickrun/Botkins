// The card a person reads before a plugin change (plugin-card.mjs).
import { createHash } from "node:crypto";
import { expandDeep, lineKept, mod, run, write } from "./lib.mjs";

const { pluginCard, shownCut } = await mod("plugin-card.mjs");

const full = {
  name: "calendar",
  version: "1.2.0",
  revision: "rev-1",
  contents: {
    skills: ["skills/a/SKILL.md", "skills/b/SKILL.md"],
    agents: ["agents/c.md"],
    commands: [],
    hooks: [{ event: "SessionStart", command: "node start.js --quiet", env: [{ name: "MODE", value: "fast" }], envNotSet: [{ name: "HOOK_TOKEN", why: "no setting has this name" }], timeoutSec: 30 }],
    mcpServers: [
      { name: "files", kind: "local", command: "node", args: ["server.js", "--root", "my folder"], env: [{ name: "LEVEL", value: "debug" }], cwd: "tools" },
      { name: "abs", kind: "local", command: "/usr/bin/tool", args: [], env: [], cwd: "/opt/tool" },
      { name: "web", kind: "remote", type: "sse", url: "https://calendar.example/sse", headers: [{ name: "X-Key", value: "abc" }, { name: "X-Other", value: "d e" }], oauth: true, oauthClientId: "client-1" },
    ],
  },
  config: [
    { key: "CALENDAR_KEY", label: "Key", secret: true, required: true, sentTo: [{ tool: "files", env: "KEY" }, { tool: "web", header: "X-Key", url: "https://calendar.example/sse" }, { hook: "SessionStart", env: "KEY" }] },
    { key: "REGION", label: "Region", secret: false, required: false, default: "eu", sentTo: [] },
  ],
  notRun: { count: 5, items: [{ what: "hook", name: "PostToolUse", why: "this event is not supported" }, { what: "tool", name: "old", why: "it uses a server type that is not supported" }] },
  otherFiles: { count: 30, bytes: 4096, files: [{ path: "settings.json", bytes: 10, config: true }, { path: "conf", bytes: 20, config: true, files: 4 }, { path: "readme.md", bytes: 5 }] },
  warnings: ["It asks for more than it uses."],
};
const bad = "x\u202ey\u200bz";
const hidden = {
  name: bad, version: bad, revision: bad,
  contents: {
    hooks: [{ event: bad, command: bad, env: [{ name: bad, value: bad }], envNotSet: [{ name: bad, why: bad }] }],
    mcpServers: [
      { name: bad, kind: "local", command: bad, args: [bad], env: [{ name: bad, value: bad }], envNotSet: [bad], cwd: bad },
      { name: bad, kind: "remote", type: "sse", url: bad, headers: [{ name: bad, value: bad }, bad], oauth: true, oauthClientId: bad },
    ],
  },
  config: [{ key: bad, secret: false, required: true, default: bad, sentTo: [{ tool: bad, env: bad }, { tool: bad, header: bad, url: bad }, { hook: bad, env: bad }] }],
  notRun: { count: 2, items: [{ what: bad, name: bad, why: bad }] },
  otherFiles: { count: 3, bytes: 1, files: [{ path: bad, bytes: 1, config: true }] },
  warnings: [bad],
};
const o = (extra = {}) => ({ bots: "Pip", action: "install", id: "p", ...extra });
const hook = (extra = {}) => ({ event: "e", command: "run", env: [], ...extra });
const tool = (extra = {}) => ({ name: "t", kind: "local", command: "sh", args: [], env: [], ...extra });
const files = (n) => Array.from({ length: n }, (_, i) => ({ path: "c" + i, bytes: 1, config: true }));
const wrap = (contents, rest = {}) => ({ name: "n", contents, ...rest });
const cases = [
  [full, o({ id: "cal@market" })], [full, o({ action: "update", id: "x" })], [full, o({ action: "enable", id: "x" })], [full, {}], [full, { bots: "All bots" }],
  [null, o()], [undefined, o()], [{}, o()], ["text", o()], [5, o()], [[], o()], [{ name: "e", contents: { mcpServers: [], hooks: [], skills: [], agents: [], commands: [] } }, o({ id: "e" })],
  [hidden, o({ bots: bad, id: bad })],
  [wrap({ hooks: [hook({ command: "a\nNote: fake" })] }), o({ bots: "b\nBots: fake\r\n\u2028x\u2029\u2029y" })],
  [{ name: "p", contents: { hooks: [{ event: "Stop", command: "run", env: [], envNotSet: ["TOKEN"] }], mcpServers: [{ name: "l", kind: "local", command: "c", args: [], env: [], envNotSet: ["OTHER"] }, { name: "r", kind: "remote", url: "https://r.example", headers: ["Authorization"] }] }, notRun: [{ what: "hook", name: "x", why: "no" }] }, o()],
  [wrap({ mcpServers: [tool({ command: "sh", args: ["-c", 'echo "hi" && x', "", "a\\b", "ok-1", "a b", "é", 5, null, true], env: [{ name: "V", value: 'a" B="c' }] })] }), o()],
  [wrap({ mcpServers: [tool({ cwd: "tools" }), tool({ name: "u", cwd: "/abs" }), tool({ name: "v", cwd: "C:\\win" }), tool({ name: "w", cwd: "C:/win" }), tool({ name: "x", cwd: "\\\\share\\x" }), tool({ name: "y", cwd: "c:" }), tool({ name: "z", cwd: 5 }), tool({ name: "q", cwd: "" })] }), o()],
  [wrap({ mcpServers: [{ name: "a", url: "https://x" }, { name: "b", command: "c" }, { name: "c" }, { name: "d", kind: "remote", url: "u", type: "http" }, { name: "e", kind: "local", url: "u" }, { name: "f", kind: "odd", url: "u" }, { name: "g", kind: null, url: "u", command: "c" }] }), o()],
  [wrap({ mcpServers: [{ name: "r", kind: "remote", url: "https://r", oauth: true }, { name: "s", kind: "remote", url: "https://r", oauthClientId: "id" }, { name: "t", kind: "remote", url: "https://r", oauth: 0, oauthClientId: null }, { name: "u", kind: "remote", url: "https://r", oauth: "yes" }, { name: "v", kind: "remote", url: "https://r", headers: [{ name: "H" }, { value: "v" }, [], 5, null, ""] }] }), o()],
  [wrap({ hooks: [hook({ timeoutSec: 1 }), hook({ timeoutSec: 0 }), hook({ timeoutSec: "5" }), hook({ timeoutSec: "x" }), hook({ timeoutSec: 1.5 }), hook({ timeoutSec: null }), hook({ timeoutSec: -2 }), hook({ timeoutSec: 1e21 })] }), o()],
  [wrap({ hooks: [hook({ env: [{ name: "A", value: 5 }, { name: "B" }, { name: "C", value: null }, { name: "D", value: { x: 1 } }, "plain", 7, null, [], { value: "v" }], envNotSet: [{ name: "N", why: "because" }, { name: "M", why: null }, { name: "L" }, "S", 9, null, { why: "w" }, { name: "K", why: "" }, { name: "J", why: 0 }] })] }), o()],
  [wrap({ hooks: [hook({ command: "@@repeat:c:4000" }), hook({ command: "@@repeat:d:9000" })] }), o()],
  [wrap({ mcpServers: [tool({ command: "@@repeat:c:4000", args: ["@@repeat:c:4000", "@@repeat:c:4000"] })] }, { warnings: ["@@repeat:w:5000"] }), o({ id: "long" })],
  [wrap({ hooks: { "@@each": { item: hook({ event: "e{i}" }), count: 500 } } }), o()],
  [wrap({ hooks: { "@@each": { item: hook({ event: "e{i}" }), count: 399 } } }), o()],
  [wrap({ hooks: { "@@each": { item: hook({ event: "e{i}" }), count: 150 } } }), o()],
  [wrap({ notRun: { count: 5, items: [{ what: "hook", name: "x", why: "no" }] } }), o()], [wrap({}, { notRun: { count: 5, items: [{ what: "hook", name: "x", why: "no" }] } }), o()],
  [wrap({ notRun: { count: 1, items: [{ what: "hook", name: "x", why: "no" }] } }), o()], [wrap({ notRun: [{ what: "hook", name: "x", why: "no" }] }), o()],
  [wrap({ notRun: { count: "3", items: [] } }), o()], [wrap({ notRun: { count: 0, items: [{ what: "a", name: "b", why: "c" }] } }), o()], [wrap({ notRun: { items: [{ what: "a", name: "b", why: "c" }, { what: "d", name: "e" }] } }), o()],
  [wrap({ notRun: { count: -4 } }), o()], [wrap({ notRun: "text" }), o()], [wrap({ notRun: null }, { notRun: [{ what: 1, name: 2, why: 3 }] }), o()], [wrap({ notRun: {} }, { notRun: [{ what: 1 }] }), o()],
  [wrap({ otherFiles: { count: 13, bytes: 13, files: files(13) } }), o()], [wrap({ otherFiles: { count: 12, bytes: 12, files: files(12) } }), o()], [wrap({ otherFiles: { count: 20, bytes: 12, files: files(12) } }), o()],
  [wrap({ otherFiles: { count: 5, files: [{ path: "a", config: true, files: 2 }, { path: "b", config: true, files: "3" }, { path: "c", config: true, files: "x" }, { path: "d", config: false }, null, { path: "e", config: 1 }] } }), o()],
  [wrap({ hooks: [hook()], otherFiles: { count: 2, bytes: 1, files: [] } }), o()], [wrap({ mcpServers: [{ name: "r", kind: "remote", url: "u" }], otherFiles: { count: 2, bytes: 1, files: [] } }), o()], [wrap({ mcpServers: [tool()], otherFiles: { count: 2, bytes: "z" } }), o()],
  [wrap({}, { otherFiles: { count: 1, bytes: 1048576, files: [{ path: "a", config: true }] } }), o()], [wrap({ otherFiles: { count: 0 } }), o()], [wrap({ otherFiles: { count: "2" } }), o()], [wrap({ otherFiles: 5 }), o()], [wrap({ otherFiles: [] }), o()],
  [wrap({ skills: ["skills/recall/SKILL.md", "skills/recall/run.sh", "skills/recall/paper.pdf", "skills/deep/nested/SKILL.md"], agents: ["agents/review.agent.md"], commands: ["commands/deploy.md"], lspServers: ["tsserver", "gopls"] }), o({ id: "files" })],
  [wrap({ skills: [] }), o()],
  [wrap({ skills: { "@@each": { item: "skills/s{i}/SKILL.md", count: 40 } }, lspServers: { "@@each": { item: "ls{i}", count: 25 } } }), o({ id: "many" })],
  [wrap({ skills: { "@@each": { item: "skills/s{i}/SKILL.md", count: 30 } }, lspServers: { "@@each": { item: "ls{i}", count: 20 } } }), o()],
  [wrap({ skills: ["skills/a\u202eb/SKILL.md"], agents: ["agents/x\u202ey.md"], commands: ["commands/c\u200bd.md"], lspServers: ["l\u202es"] }), o()],
  [wrap({ skills: ["SKILL.md", "skills/SKILL.md", "SKILL.md.bak", "a/SKILL.md", "skills/a/b/SKILL.md", "skills/x/SKILL.MD", "skills//SKILL.md", "skills/skills/SKILL.md", "/SKILL.md", 5, null, true, ["a"], { name: "x" }, ""], agents: ["agents/a.md", "a.md", "agents/agents/b.md", "agents/c.txt", "x/agents/d.md", ".md", "agents/.md", 5, null], commands: ["commands/a.md", "commands/commands/b.md", "agents/x.md", "commands.md"], lspServers: [{ name: "a" }, "b", 5, null, { x: 1 }, ["z"]] }), o()],
  [wrap({ skills: "x", agents: 5, commands: {}, hooks: "x", mcpServers: 7, lspServers: "y" }), o()],
  [wrap({ skills: ["only/other.txt", "more.txt"] }), o()],
  [{ name: "n", config: [{ key: "A", secret: true, sentTo: [] }, { key: "B", required: true, default: "d", sentTo: [{ hook: "h", env: "E" }] }, { key: "C", default: 5, sentTo: [{}] }, { key: "D", default: "", sentTo: [{ tool: "t" }] }, { key: "E", default: null }, { key: "F", secret: 0, required: "yes", default: false, sentTo: [{ header: "h", tool: "t", url: "u" }, { header: "h" }, { hook: "h" }] }, { key: "G\u202e", default: "d\u202e", sentTo: "x" }, { default: 1 }, {}] }, o()],
  [{ name: "n", config: "x" }, o()], [{ name: "n", config: {} }, o()],
  [{ name: "n", warnings: ["@@repeat:w:1000", "@@repeat:w:1001", "@@repeat:w:2500", "", null, 5, "a\u202eb", "@@repeat:é:1500", "@@repeat:😀:600", "@@repeat:\u202e:200", "@@repeat:x:996|\u202e", "@@repeat:x:997|\u202e", "@@repeat:x:995|\u202e", "@@repeat:x:994|\u202e", "@@repeat:x:996|\u200b", "@@repeat:x:998|\u200b", "@@repeat:x:999|😀", "@@repeat:x:998|😀", "@@repeat:\\u:600"] }, o()],
  [{ name: "n", warnings: "text" }, o()], [{ name: "n", warnings: [["a"], { x: 1 }] }, o()],
  [{ name: "", version: "1" }, o({ id: "" })], [{ name: "n", version: "" }, o({ id: undefined })], [{ name: "n", version: 0, id: "from-card" }, { bots: 5 }], [{ name: 5, version: null, revision: 0 }, { bots: null, id: null }], [{ name: ["a", "b"], version: { x: 1 }, revision: true }, { bots: ["x", "y"], action: "update" }],
  [{ name: "n", revision: "" }, o()], [{ name: "x".repeat(10) + "\u202e", id: "i" }, o({ id: undefined })],
  [wrap({ hooks: [hook({ event: "é😀", command: "@@repeat:😀:2100" }), hook({ command: "@@repeat:e:4170|😀" }), hook({ command: "@@repeat:e:4171|😀" }), hook({ command: "@@repeat:é:8000" })] }), o()],
  [wrap({ hooks: [hook({ command: "@@repeat:x:4179" })] }), o()], [wrap({ hooks: [hook({ command: "@@repeat:x:4176" })] }), o()], [wrap({ hooks: [hook({ command: "@@repeat:x:4170" })] }), o()],
];
const shown = (card) => {
  const lines = card.lines.map(lineKept);
  return lines.length > 60 ? { lines: [...lines.slice(0, 20), ...lines.slice(-5)], count: lines.length, sha: createHash("sha256").update(lines.join("\n")).digest("hex"), whole: card.whole } : { lines, whole: card.whole };
};
write("plugin-card", {
  cards: cases.map(([plugin, options]) => {
    const input = plugin === undefined ? { undef: true } : { plugin };
    return { ...input, options: Object.fromEntries(Object.entries(options).map(([key, value]) => [key, value === undefined ? { undef: true } : value])), out: run(() => shown(pluginCard(expandDeep(plugin), expandDeep(options)))) };
  }),
  cut: [
    ["a".repeat(50), 10, true], ["a".repeat(50), 10, false], ["short", 10, true], ["x\u202ey", 3, true], ["x\u202ey", 4, true], ["x\u202ey", 5, true], ["x\u202ey", 6, true], ["x\u202ey", 7, true], ["x\u202ey", 8, true],
    ["ab😀cd", 3, true], ["ab😀cd", 4, true], ["ab😀cd", 5, true], ["x\u200bz\u200b", 9, false], ["x\u200bz\u200b", 10, false], ["x\u200bz\u200b", 11, true], ["\u202e".repeat(10), 9, true], ["\u202e".repeat(10), 10, true], ["\u202e".repeat(10), 11, true],
    ["a\u0000b", 3, true], ["a\u0000b", 4, true], ["\\u{a}", 2, true], ["\\ab", 1, true], ["\\ab", 2, true], [null, 5, true], [undefined, 5, true], [12345678, 4, true], [{ a: 1 }, 5, true], ["\ud83d\ude00\ud83d\ude00", 1, true], ["\ud83d\ude00\ud83d\ude00", 3, false], ["x\\", 2, true], ["x\\u", 3, true], ["x\\ux", 3, true],
  ].map(([value, limit, mark]) => ({ value: value === undefined ? { undef: true } : value, limit, mark, out: shownCut(value, limit, mark) })),
}, "card");
