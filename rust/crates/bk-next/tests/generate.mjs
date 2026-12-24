// Writes tests/golden/*.json from the JavaScript host's own modules: each case is an input and what the
// JavaScript made of it. The Rust tests (tests/golden.rs) replay the inputs and compare. Run with
//   /opt/homebrew/opt/node@24/bin/node rust/crates/bk-next/tests/generate.mjs
// It only reads the modules under desktop/desktop, and writes only into tests/golden.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..", "..", "..", "desktop", "desktop");
const load = (path) => import(pathToFileURL(join(root, path)).href);
const out = join(here, "golden");
mkdirSync(out, { recursive: true });
const save = (name, cases) => writeFileSync(join(out, name + ".json"), JSON.stringify(cases));
const attempt = (run) => {
  try {
    const value = run();
    return { ok: value === undefined ? null : value };
  } catch (error) {
    return { error: String(error?.message ?? error) };
  }
};

const caps = await load("providers/botkins/output-caps.mjs");
const numbered = (from, to, width = 0) => Array.from({ length: to - from + 1 }, (_, i) => `${from + i}: ${"line ".padEnd(5 + width, "x")}${from + i}`).join("\n");
const reads = [];
const readText = (header, body) => `${header}\n${body}`;
for (const [count, input] of [
  [3, {}], [500, {}], [501, {}], [560, {}], [560, { limit: 100 }], [560, { limit: 560 }], [560, { limit: 0 }],
]) reads.push({ text: readText(`Read file /w/a.txt, lines 1-${count}`, numbered(1, count)), input });
reads.push({ text: readText("Read file /w/b.txt, lines 1-40", numbered(1, 27, 800)), input: {} });
reads.push({ text: readText("Read file /w/c.txt, lines 1-1", `1: ${"é".repeat(11000)}`), input: {} });
reads.push({ text: readText("Read file /w/c.txt, lines 1-1", `1: ${"y".repeat(22000)}`), input: {} });
reads.push({ text: readText("Read file /w/a.txt, lines 1-600", numbered(1, 600)) + "\n[Output truncated. Continue reading with offset: 901]", input: {} });
for (const text of ["a folder\nsrc/\nREADME.md", "Read file /x, lines 1-2\nnot numbered", "", "Error: no such file"]) reads.push({ text, input: {} });
save("cap-read", reads.map((c) => ({ ...c, want: caps.capBotkinsRead(c.text, c.input) })));

const shells = [];
const lines = (n, prefix = "out") => Array.from({ length: n }, (_, i) => `${prefix} ${i + 1}`).join("\n");
for (const text of [
  "short", lines(10), lines(500), lines(501), lines(520) + "\n", lines(520) + "\nCommand timed out after 30s\nExit code: 124",
  lines(520) + "\n\n[showing lines 1-2000 of 2400; full output saved to /tmp/out.txt]", lines(520) + "\n\n[showing the last 20.0KB of the last line (60.0KB); full output saved to /tmp/x]\nExit code: 2",
  lines(520) + "\n[output file /tmp/o stopped early: disk full]", "x".repeat(22000), "é".repeat(11000),
]) shells.push({ text });
save("cap-shell", shells.map((c) => ({ ...c, want: caps.capBotkinsShell(c.text) })));

const mc = await load("providers/botkins/micro-compaction.mjs");
const cfg = await load("providers/botkins/default/config.mjs");
const compaction = [];
for (const window of [0, -1, 8000, 16384, 32000, 128000, 200000, 1000000]) {
  for (const c of [{}, { triggerPercent: 50, keepPercent: 20 }, { triggerPercent: 80, keepPercent: 30 }, { triggerPercent: 10, keepPercent: 1 }, { triggerPercent: 99, keepPercent: 99 }, { triggerPercent: 60.5, keepPercent: 12.5 }]) {
    compaction.push({ input: { ...c, contextWindow: window }, window, settings: mc.compactionSettingsForWindow(window, c), engine: cfg.engineCompaction({ ...c, contextWindow: window }) });
  }
}
compaction.push({ input: { triggerPercent: 0 }, window: null, settings: null, engine: cfg.engineCompaction({ triggerPercent: 0 }) });
compaction.push({ input: { triggerPercent: "abc" }, window: null, settings: null, engine: cfg.engineCompaction({ triggerPercent: "abc" }) });
compaction.push({ input: null, window: null, settings: null, engine: cfg.engineCompaction(undefined) });
save("compaction", compaction);

const plan = await load("providers/shared/plan.mjs");
const step = (id, text, status = "pending", more = {}) => ({ id, text, status, ...more });
const plans = [
  { steps: [step("a", "Read the code"), step("b", "  Change \n it  ", "in_progress", { dependsOn: ["a"] })] },
  { steps: [step(1, "one"), step(2, "two", "completed", { dependsOn: [1, 1, "1"] })] },
  { steps: [] }, {}, { steps: "x" }, null,
  { steps: [step("", "no id")] }, { steps: [step("a", "x"), step("a", "y")] }, { steps: [step("a", "")] }, { steps: [step("a", "x", "done")] }, { steps: [step("a", "x", undefined)] },
  { steps: [step("a", "x", "pending", { dependsOn: "b" })] }, { steps: [step("a", "x", "pending", { dependsOn: ["a"] })] }, { steps: [step("a", "x", "pending", { dependsOn: ["z"] })] },
  { steps: [step("a", "x", "pending", { dependsOn: [" "] })] }, { steps: [step("a", "x", "pending", { dependsOn: ["b"] }), step("b", "y", "pending", { dependsOn: ["a"] })] },
  { steps: [step("a", "x".repeat(400)), step("b", "é".repeat(400))] }, { steps: Array.from({ length: 101 }, (_, i) => step(String(i), "s")) },
  { steps: [step("a", "x", "pending", { dependsOn: [] })] },
];
save("plan", plans.map((input) => {
  const checked = attempt(() => plan.checkedPlan(input));
  return { input, checked, todos: checked.ok ? plan.toTodoResult(checked.ok) : null, signature: checked.ok ? plan.planSignature(checked.ok) : null };
}));
const stored = [
  null, { rows: [] }, { rows: [{ id: 1, title: "t", status: "completed", dependsOn: [2, "1"] }, { id: 2 }], dependencies: [{ todoId: "2", dependsOn: "1" }, { todoId: "2", dependsOn: "9" }, { todoId: "1", dependsOn: "1" }] },
  [{ id: "a", title: 5 }], { dependencies: [] }, "text", { rows: [{ title: "no id" }] },
];
save("todos", stored.map((input) => ({ input, want: plan.toTodoResult(input), signature: plan.planSignature(input) })));

const index = await load("providers/botkins/default/index.mjs");
const words = ["OpenCode failed", "opencode.ai says no", "the open code server stopped. opencode server went away", "Open Code", "nothing", "", "an OPENCODE error. The opencode server is gone! open  code", "reopencode opencodes", "opencode"];
save("wording", words.map((input) => ({ input, want: index.botkinsWording(input) })));
const commands = await load("providers/commands.mjs");
const tool = (name, description = "Does " + name, extra = {}) => ({ name, description, ...extra });
const inventories = [
  { name: "Botkins", tools: [], servers: [], native: [], compact: true },
  { name: "Botkins", tools: [], servers: [], native: [], compact: false },
  { name: "Botkins", tools: [tool("web_search", "Search the web\nsecond line"), tool("Read_Note"), tool("task_create"), tool("today_brief", "x".repeat(400)), tool("tool-two"), tool("tool_one")], servers: [], native: [], compact: true },
  { name: "Botkins", tools: [], servers: [{ name: "github", status: "connected", tools: [{ name: "list_issues", description: "List issues" }, { name: "Create-PR", description: "Open a PR", exposure: "deferred" }] }, { name: "notion", status: "needs-auth", tools: [] }, { name: "x", status: "unavailable", tools: [] }], native: [], compact: true },
  { name: "Botkins", tools: [tool("model")], servers: [], native: [{ name: "pdf", description: "Read PDFs\nmore", kind: "Skill", source: "Botkins", hint: "<file>" }, { name: "Alpha", description: "a", kind: "Skill", source: "Botkins" }, { name: "beta", description: "b", kind: "Skill", source: "Botkins", options: [{ name: "go" }] }, { name: "help", description: "native help" }, { name: "pdf", description: "dup", kind: "Skill" }, { name: "", description: "none" }, { description: "no name" }, { name: "zeta", description: "z", source: "Elsewhere" }], compact: true },
  { name: "Botkins", tools: [tool("today"), tool("todays_plan"), tool("a1"), tool("a-1"), tool("a_1"), tool("A1"), tool("a 1")], servers: [], native: [{ name: "today-skill", description: "d", kind: "Skill", source: "Botkins" }, { name: "Today", description: "d", kind: "Skill" }], compact: true },
];
save("inventory", inventories.map((input) => ({ input, want: commands.buildInventory(input) })));

// A folder of skills read the way the engine's session reads them (providers/skills.mjs enabledSkills): each
// source is the SKILL.md of folder s<N>. `want` is what the JavaScript made of the folder, without paths.
{
  const { mkdtempSync, mkdirSync: mkdir, writeFileSync: write } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const skills = await load("providers/skills.mjs");
  const sources = [
    "no header at all",
    "",
    "---\nname: Plain\ndescription: A plain one\n---\nDo the thing.\n",
    "---\r\nname: Windows\r\ndescription: With CRLF\r\n---\r\nBody\r\nmore\r\n",
    "---\nname: \"Quoted: yes\"\ndescription: 'single'\n---\nBody",
    "---\nname: Folded\ndescription: >\n  one\n  two\n\n  three\n---\nBody",
    "---\nname: Literal\ndescription: |\n  one\n  two\n---\nBody",
    "---\nName: Upper\nDESCRIPTION: Shouting\n---\nx",
    "---\nname: No end\ndescription: Missing the closing line\nBody continues",
    "---\nname: Hint\nargument-hint: \"<now|at|in> [message]\"\n---\nx",
    "---\nname: Hint\nargument-hint: \"a\u202eb\tc\u0007d   e\"\n---\nx",
    "---\nname: Flow\noptions: [now, at, in]\n---\nx",
    "---\nname: FlowJson\noptions: [\"now\", {\"name\":\"at\",\"description\":\"When\",\"hint\":\"<time>\"}]\n---\nx",
    "---\nname: Block\noptions:\n  - now\n  - at\n  - in\n---\nx",
    "---\nname: Nested\noptions:\n  - name: add\n    description: Add one\n    hint: <name>\n    options:\n      - name: fast\n        description: Quick\n      - slow\n  - name: remove\n    description: Remove one\n---\nx",
    "---\nname: Deep\noptions:\n  - name: a\n    options:\n      - name: b\n        options:\n          - name: c\n            options:\n              - name: d\n---\nx",
    "---\nname: Bad\noptions:\n  - name: has space\n  - name: ok\n  - name: OK\n  - name: -dash\n  - name: a.b:c@d+e-f\n  - 7\n  - name: folded\n    description: >\n      many\n      lines\n---\nx",
    "---\nname: Quotes\noptions:\n  - 'it''s'\n  - \"say \\\"hi\\\"\"\n  - plain # comment\n---\nx",
    "---\nname: Empty\noptions:\n---\nx",
    "---\nname: Mixed\noptions:\n- a\n- b\nother: 1\n---\nx",
    "---\nname: Tabs\noptions:\n\t- name: tabbed\n\t  description: with tabs\n---\nx",
    "---\nname: Dup\noptions:\n  - name: same\n    name: other\n    description: first\n---\nx",
    "---\nname: Long\ndescription: " + "word ".repeat(100) + "\noptions:\n  - name: " + "n".repeat(50) + "\n  - name: " + "m".repeat(40) + "\n---\nx",
    "---\nname: Many\noptions:\n" + Array.from({ length: 70 }, (_, i) => `  - name: opt${i}`).join("\n") + "\n---\nx",
    "---\nname: Unicode\u00e9\ndescription: \u00fcber \ud83d\ude00\n---\n\u00a0 body \u2028 with spaces\n\n",
    "---\nname:\ndescription:\n---\n",
    "---\n---\nonly",
    "---\nname: A\n---\n---\nname: B\n---\nafter",
    "\ufeff---\nname: Bom\n---\nx",
    "---\nname: Value with # hash\ndescription: it's \"fine\"\n---\nx",
    "---\nname: \"mismatched'\ndescription: 'odd\"\n---\nx",
    "---\nname: Keys\nkey-with-dash: 1\n9bad: 2\nx.y: 3\n---\nx",
  ];
  const folder = mkdtempSync(join(tmpdir(), "bk-skills-"));
  sources.forEach((source, index) => {
    mkdir(join(folder, "s" + String(index).padStart(2, "0")));
    write(join(folder, "s" + String(index).padStart(2, "0"), "SKILL.md"), source);
  });
  const list = skills.enabledSkills({ skills: { directories: [folder] } });
  save("skills", { sources, want: list.map(({ path, ...rest }) => rest), choices: skills.skillChoices(list) });
}

// The relay's projection of servers (providers/shared/direct-mcp-oauth.mjs): which servers go through it, what
// config the engine gets, and which projections keep an address. An address is named by when it first appears.
{
  const relay = await load("providers/shared/direct-mcp-oauth.mjs");
  const needs = [
    null, "x", {}, { url: "http://a" }, { type: "sse", url: "http://a", oauthId: "o" }, { url: "http://a", oauthId: "o" }, { url: "http://a", oauthId: "" },
    { url: "http://a", headers: {} }, { url: "http://a", headers: { "X-Team": "a" } }, { type: "stdio", command: "c" }, { url: "", oauthId: "o" },
    { type: "http", url: "http://a", headers: "text" }, { url: "http://a", oauthId: null, headers: { A: "b" } },
  ];
  const a = { type: "http", url: "http://upstream/a", oauthId: "acct-1", headers: { "X-Team": "a" }, timeout: 5 };
  const b = { type: "http", url: "http://upstream/b", headers: { Authorization: "Bearer fixed" } };
  const plain = { type: "http", url: "http://upstream/plain" };
  const stdio = { type: "stdio", command: "git-mcp", args: ["--x"] };
  const sequences = [
    [[["a", a], ["b", b], ["plain", plain], ["git", stdio]]],
    [[["a", a], ["b", b]], [["a", a], ["b", b]], [["b", b]], [["a", a], ["b", b]]],
    [[["a", a]], [["a", { ...a, headers: { "X-Team": "b" } }]], [["a", a]]],
    [[["a", a], ["again", a]], [["again", a], ["a", a]]],
    [[], [["a", a]], []],
    [[["a", a], ["a", b]]],
  ];
  const results = [];
  for (const sequence of sequences) {
    const instance = await relay.DirectMcpOAuth.listen();
    const paths = [];
    const steps = [];
    for (const servers of sequence) {
      const out = instance.project(servers, { auth: async () => null, takeGrant: () => null });
      steps.push(Object.fromEntries(Object.entries(out).map(([name, config]) => {
        const match = /^http:\/\/127\.0\.0\.1:\d+(\/mcp\/[0-9a-f]{64})$/.exec(config.url ?? "");
        if (!match) return [name, config];
        if (!paths.includes(match[1])) paths.push(match[1]);
        return [name, { ...config, url: "<route " + paths.indexOf(match[1]) + ">" }];
      })));
    }
    results.push({ sequence, steps });
    instance.close();
  }
  save("relay-project", { needs: needs.map((config) => ({ config, want: relay.needsDirectMcpProxy(config) })), sequences: results });
}

// An extension's HTML projected onto the inert form (providers/shared/dialog-form.mjs): hand-written forms, and
// seeded random ones that stress the HTML reading, each with the tree parse5 made of it and what the JavaScript
// made of the form. `data` is what a person's answer is made of (formData).
{
  const { parseFragment } = await import(pathToFileURL(join(root, "..", "node_modules", "parse5", "dist", "index.js")).href);
  const form = await load("providers/shared/dialog-form.mjs");
  const hand = [
    "<label>Name <input name=name required></label>",
    "<form><h2>Sign up</h2><label for=e>Email</label><input id=e name=email value='a@b'><textarea name=bio>\nHello &amp; <b>bye</textarea></form>",
    "<legend>Pick</legend><label><input type=radio name=size value=s> Small</label><label><input type=radio name=size value=l checked> Large</label>",
    "<input type=checkbox name=a value=1 checked><input type=checkbox name=a value=2><input type=checkbox name=a value=2>",
    "<select name=s><option value=a>A<option value=b selected>B<option disabled>C</select>",
    "<select name=s multiple><optgroup label=g><option>x<option>y</optgroup></select>",
    "<select name=s><option>a<option>a</select>", "<select name=s></select>", "<input name=a><input name=a>", "<input name=constructor>",
    "<input name=1a>", "<input>", "<input name=a disabled>", "<input name=a readonly>", "<input type=email name=a>", "<input type=hidden name=a>",
    "<input type=button name=a><input name=b>", "<input type=submit><button>go</button><input name=ok>", "<script>1</script><input name=a>",
    "<template><input name=a></template>", "<iframe></iframe><input name=a>", "<object></object><input name=a>", "<embed><input name=a>",
    "<p>Hi<input name=a>", "<table><tr><td><label>A <input name=a></label><td><input name=b></table>", "<table><input name=a></table>",
    "<table>text<input name=a></table>", "<b><label>x <input name=a></b><input name=b>", "<a href=x><input name=a><a href=y><input name=b>",
    "<label>One <i>two</i> <input name=a> three</label>", "<label>a<label>b <input name=c></label></label>", "<h3>One <!-- c --> two</h3><input name=a>",
    "<h1>" + "x".repeat(1100) + "</h1><input name=a>", "<input name=a value=&quot;&amp;&lt;&notit;&#65;&#x42;&#128;&#0;&#1114112;&amp>", "&amp &lt &copy &bogus; &#65 &#x;<input name=a>",
    "<TEXTAREA NAME=Up>X</TEXTAREA>", "<input NAME=a TYPE=TEXT VALUE=v>", "<input name=a name=b>", "<input name='a' value=\"x\" required required>",
    "<form><form><input name=a></form></form>", "</form></p></br><input name=a>", "<select name=a><option>1<input name=b></select>",
    "<select name=a><option>1</select><select name=b><option>2</select>", "<textarea name=a></textarea><textarea name=b>&lt;</textarea>",
    "<div><div><label for=x>L</label></div><input id=x name=a></div>", "<label for=x>L</label><label>M<input id=x name=a></label>",
    "<ul><li>One<li><input name=a></ul>", "<dl><dt>t<dd><input name=a></dl>", "<p><input name=a><p><input name=b>", "<svg><input name=a></svg>",
    "<![CDATA[x]]><input name=a>", "<?php x ?><input name=a>", "<!DOCTYPE html><input name=a>", "<input name=a", "<input name=a value='x", "text only", "", "<br>",
    "<pre>\n\ntext<input name=a></pre>", "<xmp><input name=a></xmp><input name=b>", "<title><input name=a></title><input name=b>", "<style><input name=a></style><input name=b>",
    "<noscript><input name=a></noscript><input name=b>", "<plaintext><input name=a>", "<input name=a/><input name=b / >", "<input name=a / b=c>",
  ];
  const seed = (n) => () => ((n = (n * 1664525 + 1013904223) >>> 0) / 4294967296);
  const next = seed(20260101);
  const pick = (list) => list[Math.floor(next() * list.length)];
  const pieces = [
    () => `<input name=${pick(["a", "b", "c", "n1", "x.y", "z-z"])}${pick(["", " required", " value=v", " value='1 &amp; 2'", " disabled", " type=text", " type=TEXT", " id=i1", " id=i2"])}>`,
    () => `<input type=checkbox name=${pick(["c", "d"])} value=${pick(["1", "2", "3"])}${pick(["", " checked"])}>`,
    () => `<input type=radio name=${pick(["r", "q"])} value=${pick(["x", "y", "z"])}${pick(["", " checked"])}>`,
    () => pick(["<input type=hidden name=h>", "<input type=submit>", "<input type=email name=e>", "<input type=button name=bb>", "<button>b</button>"]),
    () => `<label${pick(["", " for=i1", " for=i2"])}>${pick(["Name ", "A <b>B</b> ", "L&amp;M ", ""])}`,
    () => "</label>",
    () => `<select name=${pick(["s", "t"])}${pick(["", " multiple"])}>`,
    () => `<option${pick(["", " value=o1", " value=o2", " selected", " disabled"])}>${pick(["One", "Two ", "", "x &amp; y"])}`,
    () => pick(["</option>", "</select>", "<optgroup label=g>", "</optgroup>", "<hr>"]),
    () => `<textarea name=${pick(["t", "u"])}>${pick(["", "\n", "\nx", "a &lt; b", "<b>x</b>"])}</textarea>`,
    () => pick(["<legend>Title</legend>", "<h1>Head <i>i</i></h1>", "<h4>Small</h4>", "<fieldset>", "</fieldset>", "<p>", "</p>", "<div>", "</div>", "<br>", "<span>", "</span>", "<form>", "</form>", "<center>", "<blockquote>"]),
    () => pick(["<b>", "</b>", "<i>", "</i>", "<a href=x>", "</a>", "<em>", "</em>", "<font>", "</font>", "<nobr>", "<u>", "</u>", "<s>", "<big>", "</big>"]),
    () => pick(["<table>", "</table>", "<tr>", "</tr>", "<td>", "</td>", "<th>", "<tbody>", "<thead>", "<caption>", "</caption>", "<colgroup>", "<col>", "</tbody>"]),
    () => pick(["<ul>", "</ul>", "<li>", "</li>", "<ol>", "<dl>", "<dt>", "<dd>", "<pre>", "</pre>", "<button>", "</button>", "<object>", "</object>", "<marquee>", "<applet>"]),
    () => pick(["text ", " ", "&amp; ", "&copy;", "&#65;", "&#x41;", "&notit;", "&amp", "&bogus;", "x<y", "a>b", "&#128;", "&#0;", "\r\n", "\n"]),
    () => pick(["<!-- c -->", "<!---->", "<!-->", "<!--->", "<!doctype html>", "<![CDATA[z]]>", "<?q?>", "</>", "</ x>", "<3", "<", "</", "<!"]),
    () => pick(["<script>x</script>", "<template>", "<iframe></iframe>", "<style>s</style>", "<title>t</title>", "<xmp>x</xmp>", "<noscript>n</noscript>", "<embed>", "<img>", "<image>", "<wbr>"]),
  ];
  const generated = [];
  for (let n = 0; n < 700; n++) {
    let html = "";
    const count = 1 + Math.floor(next() * 9);
    for (let i = 0; i < count; i++) html += pick(pieces)();
    if (next() < 0.08) html = html.slice(0, Math.floor(next() * html.length));
    generated.push(html);
  }
  const tree = (node) => {
    if (node.nodeName === "#text") return node.value;
    if (node.nodeName === "#comment") return null;
    if (node.tagName === "template") throw new Error("template");
    return [node.tagName, node.attrs.map((a) => [a.name, a.value]), ...node.childNodes.map(tree)];
  };
  const cases = [...hand, ...generated].map((html) => {
    let parsed = null;
    try {
      parsed = parseFragment(html).childNodes.map(tree);
    } catch {
      parsed = null;
    }
    return { html, tree: parsed, want: form.dialogForm(html) };
  });
  const schemas = cases.map((c) => c.want?.requestedSchema).filter(Boolean).slice(0, 30);
  const contents = (schema) => {
    const names = Object.keys(schema.properties);
    const first = names[0];
    const field = schema.properties[first];
    const good = field.type === "array" ? [field.items.enum[0]] : field.oneOf ? field.oneOf[0].const : "text";
    return [
      {}, null, "x", [], { [first]: good }, { [first]: "" }, { [first]: null }, { [first]: 5 }, { [first]: "x".repeat(32001) }, { [first]: [] }, { [first]: ["zzz"] },
      Object.fromEntries(names.map((name) => { const f = schema.properties[name]; return [name, f.type === "array" ? [f.items.enum[0]] : f.oneOf ? f.oneOf[0].const : "v"]; })),
      Object.fromEntries(names.map((name) => [name, schema.properties[name].type === "array" ? [] : ""])),
      { [first]: field.type === "array" ? [field.items.enum[0], field.items.enum[0]] : "dup" }, { extra: "x", [first]: good },
    ];
  };
  const data = schemas.flatMap((schema, at) => contents(schema).map((content) => ({ schema: at, content, want: form.formData(schema, content) })));
  save("dialog-form", { cases, schemas, data });
}
console.log("golden files written to", out);
process.exit(0);
