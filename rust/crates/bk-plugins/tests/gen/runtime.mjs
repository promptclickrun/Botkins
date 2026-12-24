// The plugin runtime (plugin-runtime.mjs): header rewriting, what a hook answers, and whole sessions.
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expandDeep, lineKept, mod, run, shrink, write } from "./lib.mjs";

const rt = await mod("plugin-runtime.mjs");

const ids = [["plugin", "server"], ["a@b", "x y"], ["", ""], [undefined, undefined], [null, "n"], ["..", "."], ["---", "-a-"], ["é", "ü"], ["@@repeat:a:100", "b"], ["a/b\\c", "d:e"], [5, 6], ["x", "x"], ["hindsight@local", "memory"]];
const fields = [
  { secret: true }, { sensitive: true }, { secret: "yes" }, { key: "API_KEY" }, { key: "apikey" }, { key: "My_Token" }, { key: "Passwd" }, { key: "PORT" }, { key: "author" }, { key: "KEY" }, { key: "credentials" }, { key: 5 }, { key: null }, {}, null, undefined, { key: "ſecret" }, { key: "\u212Aey" }, { key: "sEcReT" },
];
const sources = [
  "---\nname: scout\ndescription: \"Looks\"\nmodel: x\ntools: [Read, Grep]\nmcp-servers:\n  evil:\n    command: sh\nhooks: {}\n---\nBody\n",
  "No header", "---\ndisable-model-invocation: true\nuser-invocable: 'false'\ninfer: maybe\n---\nB", "---\ndisable-model-invocation: [x]\nuser-invocable: |\n---\nB",
  "---\nname: s\ndescription: d\nallowed-tools: Bash(*)\nmodel: m\nlicense: x\nhooks:\n  PreToolUse: []\nmcp-servers:\n  a: {}\nuser-invocable: false\n---\nBody",
  "---\ndescription: d\nargument-hint: <file>\nallowed-tools: Bash(*)\nmodel: m\ninfer: true\ndisable-model-invocation: yes\n---\nBody",
  "---\nname: s\ndescription: d\nargument-hint: <now|at>\noptions:\n  - name: now\n    description: Send\n    hooks: evil\n  - name: bad name\nmodel: m\n---\nBody", "---\nname: s\ndescription: d\noptions: nope\n---\nB",
  "---\nargument-hint: @@repeat:a:300\n---\n", "  ---\nmcp-servers: { hidden: { command: sh } }\n---\nBody", "\uFEFF\n\n  ---\nname: s\nallowed-tools: shell\n---\nBody", "  \nJust text",
  "---\ndescription: >\n  one\n  two\n\n  three\n---\nB", "---\ndescription: |\n  one\n  two\n---\nB", "---\ndescription: >-\n  folded\n---\nB", "---\ndescription: first\n  second\n  third\n---\nB", "---\ndescription: \"a \\\"quoted\\\" word\" # c\n---\nB",
  "---\ndescription: 'it''s'\n---\nB", "---\ndescription: plain # comment\nname: 'x'\n---\nB", "---\ndescription: a\ndescription: b\n---\nB", "---\r\nname: crlf\r\ndescription: win\r\n---\r\nB\r\n", "---\nname: x\n---", "---\nname: x\n--- \nBody", "---\nname: x\n---Body",
  "---\ntools:\n  - Read\n  - \"Bash\"\n  - 'Grep'\n  - bad*name?\n---\nB", "---\ntools: Read, Write ,  Edit\n---\nB", "---\ntools: []\n---\nB", "---\ntools: [\"Read\", 'Bash', 5]\n---\nB", "---\ntools:\n---\nB", "---\ntools: *\n---\nB", "---\ntools: [*]\n---\nB", "---\ntools: @@repeat:a, :250\n---\nB",
  "---\nname: a\u0000b\ndescription: x\u0000y\n---\nB", "---\nname:\n  nested\n---\nB", "---\nname: a\n\n\ndescription: far\n---\nB", "---\nname : spaced\ndescription\t:\ttab\n---\nB", "---\nNAME: upper\n---\nB", "---\nname: \"unterminated\n---\nB", "---\nname: \"\"\n---\nB", "---\nname: 5\ndescription: true\n---\nB",
  "---\nname: é\ndescription: ünï \u2028 x\n---\nB", "---\ninfer: FALSE\nuser-invocable: True\n---\nB", "---\nuser-invocable: \"False\" # c\n---\nB", "---\ndisable-model-invocation:\n---\nB", "---\ndescription: @@repeat:d:2100\n---\nB", "---\ndescription: |\n  @@repeat:d:2100\n---\nB", "---\nname: 1\n---\n---\nname: 2\n---\nB",
  "", "---", "---\n---\n", "---\n\n---\nB", "\n---\nname: x\n---\nB", "---\nname: x\n---\n\n\nBody\n", "x---\nname: x\n---\nB", "---\noptions:\n  - now\n  - at\n---\nB", "---\noptions: [a, b]\n---\nB", "---\nargument-hint: \"<a|b>\"\noptions: |\n  now: Send now\n---\nB",
];
const parseCases = (() => {
  const secrets = ["s3cret", "longer-secret-value", "xx"];
  const lines = (...items) => items.join("\n");
  const answers = [
    ['{"additionalContext":"ctx s3cret"}'], ['{"additionalContext":5}'], ['not json\n{"additionalContext":"last"}'], ['{"additionalContext":"a"}\nnot json'], ["", null], [null], ["   \n  "], ["[]"], ["5"], ['"x"'], ["null"], ["{}"], ['{"additionalContext":"@@repeat:é:12010"}'], ['{"additionalContext":"a"}\r\n'],
    [lines('{"x":1}', "", '{"additionalContext":"y"}', "")], ["@@repeat:x:256001"], ["@@repeat:é:128001"], ['{"modifiedPrompt":"p s3cret","reason":"r","decision":"block"}'], ['{"modifiedPrompt":5,"reason":["a"],"decision":"allow"}'],
    ['{"permissionDecision":"deny","permissionDecisionReason":"no s3cret","modifiedArgs":{"a":"s3cret","b":[1,"longer-secret-value",{"c":"s3cret"}],"d":null,"e":5}}'], ['{"permissionDecision":"allow"}'], ['{"permissionDecision":"ask","modifiedArgs":"s3cret"}'], ['{"modifiedArgs":null}'], ['{"modifiedArgs":0}'],
    ['{"modifiedResult":{"deep":{"deeper":{"deeper":{"d":{"d":{"d":{"d":"s3cret"}}}}}}}}'], ['{"modifiedResult":["@@repeat:s3cret:3"]}'], ['{"modifiedResult":{"@@repeat:k:250":"v","7":"seven","1":"one","b":"s3cret"}}'], ['{"modifiedResult":{"@@each":1}}'],
    ['{"errorHandling":"retry","retryCount":1.9,"userNotification":"n s3cret"}'], ['{"errorHandling":"abort","retryCount":-3}'], ['{"errorHandling":"ignore","retryCount":99}'], ['{"retryCount":"2"}'], ['{"retryCount":1e999}'], ['{"errorHandling":"skip","retryCount":2}'],
    ['{"decision":"block","reason":"keep going s3cret"}'], ['{"decision":"approve"}'], ['{"modifiedResponse":"resp s3cret"}'], ['{"sessionSummary":"sum","cleanupActions":["a s3cret",5,"b",null,"@@repeat:c:600"]}'], ['{"cleanupActions":"x"}'], ['{"cleanupActions":{"@@each":1}}'],
    ['{"cleanupActions":["1","2","3","4","5","6","7","8","9","10","11","12","13","14","15","16","17","18","19","20","21","22"]}'], ['{"additionalContext":"s3cret","reason":"s3cret","userNotification":"s3cret","sessionSummary":"s3cret","modifiedResponse":"s3cret"}'],
  ];
  const events = ["userPromptSubmitted", "preToolUse", "postToolUse", "postToolUseFailure", "errorOccurred", "agentStop", "subagentStop", "sessionEnd", "sessionStart", "subagentStart", "other"];
  const out = [];
  for (const [i, answer] of answers.entries()) {
    const raw = answer[0] === undefined ? undefined : answer.length === 2 ? answer[1] : expandDeep(answer[0]);
    const picked = i % 7 === 0 ? events : [events[i % events.length], events[(i * 3 + 1) % events.length], "agentStop"];
    for (const event of picked) out.push({ raw: raw === undefined ? null : answer.length === 2 ? answer[1] : answer[0], event, secrets: i % 3 === 0 ? [] : secrets, ...(raw === undefined ? { undef: true } : {}), out: run(() => shrink(rt.parseHookOutput(raw, event, i % 3 === 0 ? [] : secrets) ?? null)) });
  }
  return out;
})();
const mergeCases = (() => {
  const outputs = [
    undefined, null, {}, { additionalContext: "a" }, { additionalContext: "b" }, { additionalContext: "@@repeat:x:7000" }, { permissionDecision: "ask" }, { permissionDecision: "deny", permissionDecisionReason: "r" }, { permissionDecision: "ask", permissionDecisionReason: "r2" },
    { decision: "block", reason: "why" }, { reason: "again" }, { modifiedResponse: "m" }, { modifiedResponse: "" }, { modifiedPrompt: "p" }, { modifiedArgs: { a: 1 } }, { modifiedArgs: null }, { modifiedResult: 5 }, { errorHandling: "retry", retryCount: 0 }, { userNotification: "u", sessionSummary: "s", cleanupActions: ["c"] },
    { additionalContext: "" }, { additionalContext: "z", reason: "" }, { decision: "approve" },
  ].map((value) => (value === undefined ? { undef: true } : { value }));
  const out = [];
  for (let start = 0; start < outputs.length; start += 1) {
    let current = {};
    const steps = [];
    for (let k = 0; k < 6; k++) {
      const pick = outputs[(start + k * 5) % outputs.length];
      const given = expandDeep(pick.undef ? undefined : pick.value);
      current = rt.mergeHookOutput("preToolUse", current, given);
      steps.push({ given: pick.undef ? { undef: true } : pick.value, current: shrink(current) });
    }
    out.push(steps);
  }
  return out;
})();
const commands = [
  ["Say $ARGUMENTS now", "hi"], ["Say $ARGUMENTS and $ARGUMENTS", "hi"], ["No marker", "hi"], ["No marker", ""], ["", ""], ["", "a"], ["$ARGUMENTS", ""], ["$ARGUMENTS$ARGUMENTS", "é"], ["@@repeat:$ARGUMENTS:10000", "xxxxxxxxxxx"], ["@@repeat:$ARGUMENTS:10000", "x"], ["@@repeat:$ARGUMENTS:10000", ""],
  ["@@repeat:a:99998", "bb"], ["@@repeat:a:99998", "bbb"], ["@@repeat:a:99999", "b"], ["@@repeat:a:100000", ""], ["@@repeat:a:100000", "b"], ["a $ARGUMENTS", "@@repeat:😀:50000"], ["a $ARGUMENTS", "@@repeat:😀:49995"], ["$ARGUMENTS$ARGUMENTS", "@@repeat:b:50000"], ["$ARGUMENTS$ARGUMENTS", "@@repeat:b:49995"],
  ["$ARGUMENTS\n", "x"], ["$arguments", "x"],
];

// ---- sessions ----
const stat = (path) => lstatSync(path);
const put = (root, path, content) => {
  const full = join(root, path);
  mkdirSync(dirname(full), { recursive: true });
  if (content && typeof content === "object" && "link" in content) symlinkSync(content.link.startsWith("@") ? join(root, content.link.slice(1)) : content.link, full);
  else if (content && typeof content === "object" && "exec" in content) {
    writeFileSync(full, content.exec);
    chmodSync(full, 0o755);
  } else writeFileSync(full, content);
};
const walk = (base, out = {}, at = "") => {
  for (const name of readdirSync(join(base, at)).sort()) {
    const path = at ? at + "/" + name : name;
    const info = stat(join(base, path));
    if (info.isDirectory()) walk(base, out, path);
    else if (info.isFile()) out[path] = { text: lineKept(readFileSync(join(base, path), "utf8")), exec: Boolean(info.mode & 0o111) };
  }
  return out;
};
const sessions = [];
const session = async (name, spec) => {
  // (The folder of a plugin is in the name of its projection, so a case runs in a place with a name that does not change.)
  const root = join("/tmp/bk-plugins-golden", name);
  rmSync(root, { recursive: true, force: true });
  mkdirSync(root, { recursive: true });
  const files = expandDeep(spec.files);
  for (const [path, content] of Object.entries(files)) put(join(root, "plugins"), path, content);
  const work = join(root, "work");
  const plugins = (spec.plugins ?? []).map((plugin) => {
    const copy = { ...expandDeep(plugin) };
    if (typeof copy.folder === "string" && copy.folder.startsWith("@")) copy.folder = join(root, "plugins", copy.folder.slice(1));
    if (copy.intactAfter !== undefined) {
      let seen = 0;
      const limit = copy.intactAfter;
      delete copy.intactAfter;
      copy.intact = () => ++seen <= limit;
    }
    return copy;
  });
  const calls = [];
  const notes = [];
  const answers = structuredClone(spec.answers ?? {});
  const stops = spec.sharedStops ? rt.newStops() : undefined;
  const context = { dir: work, ...expandDeep(spec.context), note: (line) => notes.push(line), ...(stops && { stops }) };
  const result = await (async () => {
    try {
      return { ok: rt.pluginSession(plugins, context, { run: async (command, input, options) => {
        calls.push({ command, input, cwd: options.cwd, env: options.env, timeoutMs: options.timeoutMs });
        const answer = answers[command];
        return Array.isArray(answer) ? (answer.length > 1 ? answer.shift() : answer[0]) : answer ?? null;
      } }) };
    } catch (error) {
      return { error: String(error.message) };
    }
  })();
  const out = { name, spec: { files: spec.files, plugins: spec.plugins ?? [], context: spec.context ?? {}, answers: spec.answers ?? {}, hooks: spec.hooks ?? [], sharedStops: Boolean(spec.sharedStops) } };
  if (result.error) out.result = { error: result.error };
  else {
    const s = result.ok;
    const decoded = {};
    for (const [key, server] of Object.entries(s.mcpServers)) {
      decoded[key] = server.type === "stdio" ? { ...server, command: "<launcher>", args: [JSON.parse(Buffer.from(server.args.at(-1), "base64url").toString("utf8"))] } : server;
    }
    const handlers = [];
    for (const step of spec.hooks ?? []) {
      const fn = s.hooks.handlers[step.handler];
      handlers.push({ ...step, out: fn ? (await fn(expandDeep(step.input) ?? {})) ?? null : "no handler" });
    }
    out.result = {
      directories: s.directories.map((dir) => dir.replace(root, "<root>")),
      trees: s.directories.map((dir) => walk(dir)),
      mcpServers: decoded,
      serverOrigins: s.serverOrigins,
      ids: s.ids,
      handlerNames: Object.keys(s.hooks.handlers),
      prompts: s.prompts && { commands: [...s.prompts.commands].map(([key, value]) => [key, { ...value }]), agents: [...s.prompts.agents].map(([key, value]) => [key, { ...value, ...(value.tools && { tools: [...value.tools] }) }]) },
      handlers,
      stopsTotal: stops?.total,
    };
    out.result.dataFolders = existsSync(join(work, ".botkins-plugin-data")) ? readdirSync(join(work, ".botkins-plugin-data")).sort() : [];
  }
  out.calls = calls.map((call) => ({ ...call, env: Object.fromEntries(Object.entries(call.env).sort(([a], [b]) => (a < b ? -1 : 1))) }));
  out.notes = notes;
  sessions.push(JSON.parse(JSON.stringify(out).replaceAll(root, "<root>").replaceAll(process.execPath.replace(/\/[^/]*$/, ""), "<node>")));
};

const SKILL = "---\nname: recall\ndescription: Recall\nallowed-tools: Bash(*)\nhooks:\n  PreToolUse: []\n---\nUse memory.";
const base = { "p/plugin.json": JSON.stringify({ name: "p", version: "1.2.3", description: "A plugin." }) };
await session("projection", {
  files: {
    ...base,
    "p/skills/recall/SKILL.md": SKILL,
    "p/skills/recall/scripts/go.sh": { exec: "#!/bin/sh\necho go\n" },
    "p/skills/recall/notes.md": "# Notes\nNo header here.",
    "p/skills/recall/other.md": "\n ---\nname: other\nallowed-tools: Bash(*)\n---\nA second skill.",
    "p/skills/recall/.hidden": "x", "p/skills/recall/node_modules/dep/index.js": "1", "p/skills/recall/big.bin": "@@repeat:x:1000001", "p/skills/recall/ok.bin": "@@repeat:x:1000000",
    "p/agents/scout.agent.md": "---\nname: Scout\ndescription: Looks   around\ntools: [Read, Bash, Grep]\nmodel: x\n---\nLook.\n",
    "p/agents/open.md": "---\ndescription: all tools\ntools: [Read, '*']\n---\nOpen.",
    "p/agents/held.agent.md": "---\nname: held\ndisable-model-invocation: true\n---\nBody",
    "p/agents/off.agent.md": "---\nname: off\ninfer: false\n---\nBody",
    "p/agents/empty.agent.md": "---\nname: empty\n---\n   \n",
    "p/agents/notes.txt": "not an agent",
    "p/agents/Scout.md": "---\nname: scout\n---\nDuplicate by lower case.",
    "p/agents/zeroed.agent.md": "---\ntools: []\n---\nNo tools.",
    "p/commands/recall.md": "---\ndescription: Recall memory\nargument-hint: <what>\nallowed-tools: Bash(*)\n---\nRecall $ARGUMENTS.",
    "p/commands/manual.prompt.md": "---\nname: Manual_1\ndisable-model-invocation: true\n---\nOnly by hand.",
    "p/commands/plain.md": "Just text, no header.",
    "p/commands/bad name.md": "Spaces are no name.",
    "p/commands/nested/deep.md": "---\ndescription: deep\n---\nDeep.",
    "p/commands/.dot/x.md": "no",
    "p/skills/a/b/c/d/e/f/g/h/ten.md": "ten parts", "p/skills/a/b/c/d/e/f/g/h/i/eleven.md": "eleven parts",
    "p/other/x.md": "outside", "p/.mcp.json": JSON.stringify({ mcpServers: { memory: { type: "http", url: "https://memory.example/mcp" } } }),
    "p/hooks.json": JSON.stringify({ hooks: { userPromptSubmitted: [{ type: "command", command: "echo hi" }] } }),
    "q/plugin.json": "{}",
  },
  plugins: [
    { id: "ready", folder: "@p", status: "ready", enabled: true, bots: ["bot-1"], revision: "r1", config: [] },
    { id: "other-bot", folder: "@p", status: "ready", enabled: true, bots: ["bot-2"] },
    { id: "disabled", folder: "@p", status: "ready", enabled: false, bots: "all" },
    { id: "not-ready", folder: "@p", status: "needs-config", enabled: true, bots: "all" },
    { id: "ids", folder: "@p", botIds: ["bot-1"], bots: "all", revision: 5 },
    { id: "ids-no", folder: "@p", botIds: ["bot-3"] },
    { id: "ids-str", folder: "@p", botIds: "bot-1" },
    { id: "missing", folder: "@nowhere" }, { id: "nofolder" }, { id: "q", folder: "@q", bots: "all" }, null, 5,
    { id: "linked", folder: "@link" },
  ],
  context: { chatId: "chat-1", botId: "bot-1", collectPrompts: true },
});
await session("projection-link", {
  files: { "real/plugin.json": "{}", "real/commands/x.md": "X.", "link": { link: "real" }, "r2/plugin.json": "{}", "elsewhere/secret/SKILL.md": "---\nname: secret\n---\nElse.", "r2/skills": { link: "@elsewhere" }, "r2/commands/hello.md": "Say hello.", "r2/commands/linked.md": { link: "@elsewhere/secret/SKILL.md" } },
  plugins: [{ id: "linked", folder: "@link" }, { id: "r2", folder: "@r2" }],
  context: { chatId: "c", botId: "b", collectPrompts: true },
});
await session("skills-only", { files: { ...base, "p/skills/x/SKILL.md": "---\nname: x\n---\nB", "p/.mcp.json": JSON.stringify({ mcpServers: { m: { type: "http", url: "https://x.test/m" } } }) }, plugins: [{ id: "p", folder: "@p" }], context: { chatId: "c", botId: "b", skillsOnly: true, collectPrompts: true } });
await session("ids-and-chat", { files: base, plugins: [{ id: "weird id/..", folder: "@p" }, { id: "..", folder: "@p" }, { id: "é", folder: "@p" }, { id: 7, folder: "@p" }, { folder: "@p" }, { id: null, folder: "@p" }], context: { chatId: "a/b c\u0000", botId: "x" } });
await session("long-chat-id", { files: base, plugins: [{ id: "p", folder: "@p" }], context: { chatId: "@@repeat:c:201", botId: "@@repeat:b:200" } });
await session("settings", {
  files: {
    "h/plugin.json": JSON.stringify({ name: "h", mcpServers: ".mcp.json", userConfig: { HINDSIGHT_API_KEY: { sensitive: true, required: true }, REGION: { default: "eu" }, PLAIN: { value: "v" }, __proto__x: {}, NUM: { default: 5 } } }),
    "h/.mcp.json": JSON.stringify({ mcpServers: { memory: { type: "http", url: "http://127.0.0.1:8787/mcp/default/", headers: { Authorization: "Bearer ${HINDSIGHT_API_KEY}", "X-Client": "${UNAPPROVED}", "X-Region": "${REGION}/${PLAIN}/${NUM}", "X-Root": "${PLUGIN_ROOT}|${BOTKINS_CHAT_ID}|${CLAUDE_PLUGIN_DATA}", "X-Proto": "${constructor}|${toString}|${__proto__}|${hasOwnProperty}|${valueOf}", "X-Literal": "${nope}" }, oauth: { clientId: "client-1" } } } }),
  },
  plugins: [{
    id: "hindsight@local", folder: "@h", values: { HINDSIGHT_API_KEY: "synthetic-secret", UNAPPROVED: "must-not-escape", REGION: "us", short: "abc", long: "@@repeat:l:8001", nul: "a\u0000b", empty: "" },
    config: [{ key: "HINDSIGHT_API_KEY", secret: true, required: true, set: true }, { key: "UNAPPROVED", secret: true, set: false }, { key: "PATH" }, { key: "9bad" }, { name: " REGION " }, { key: "PLAIN", approved: false }, "x", null, { key: "@@repeat:K:201" }, [1], { key: "constructor" }, { key: "__proto__" }, { key: "toString", default: "ts" }],
    status: "ready", enabled: true, bots: "all",
  }],
  context: { chatId: "chat", botId: "bot" },
});
await session("settings-map", {
  files: { "m/plugin.json": JSON.stringify({ name: "m", settings: { A_TOKEN: { default: "d" }, B: { default: "from-manifest" }, "7": {}, 3: {} } }), "m/.mcp.json": JSON.stringify({ mcpServers: { r: { type: "http", url: "https://x.test/r", headers: { H: "${A_TOKEN}|${B}|${C}|${D}" } } } }) },
  plugins: [
    { id: "m", folder: "@m", values: { A_TOKEN: "tok-1", C: "see" }, config: { C: { enabled: true }, D: { set: false, default: "no" }, B: { default: "from-config" }, A_TOKEN: null, 7: "x", E: { configured: false } } },
    { id: "m2", folder: "@m", values: [], config: "nope" },
    { id: "m3", folder: "@m", values: null, config: [{ key: "B" }, { name: "B2", default: "b2" }] },
  ],
  context: { chatId: "chat", botId: "bot" },
});
const localFiles = (servers) => ({ "l/plugin.json": JSON.stringify({ name: "l", mcpServers: ".mcp.json" }), "l/.mcp.json": JSON.stringify({ mcpServers: servers }), "l/tools/x/run.js": "1" });
await session("local-tools", {
  files: localFiles({
    local: { type: "local", command: "node", args: ["server.js", "${TOKEN}"], env: { TOKEN: "${TOKEN}", PLAIN: "x-${PLUGIN_ROOT}-y", PLUGIN_DATA: "no" } },
    cwdrel: { type: "stdio", command: "node", cwd: "tools/x", args: ["a"] }, cwdabs: { type: "stdio", command: "node", cwd: "/abs/path" }, cwdhere: { type: "stdio", command: "node", cwd: "./" }, cwddrive: { type: "stdio", command: "node", cwd: "C:\\x" }, cwdtrail: { type: "stdio", command: "node", cwd: "tools//x/" },
    secretcmd: { type: "stdio", command: "run-${TOKEN}-it" }, safe: { type: "stdio", command: "plain", args: [] },
    "weird name": { type: "stdio", command: "node", env: { A: "1" } }, remote: { type: "sse", url: "https://example.test/${TOKEN}", headers: { Authorization: "Bearer ${TOKEN}", "1": "one", B: "b" } },
  }),
  plugins: [
    { id: "l", folder: "@l", values: { TOKEN: "synthetic-setting" }, config: [{ key: "TOKEN", secret: true, set: true }] },
    { id: "l2", folder: "@l", values: { TOKEN: "tok" }, config: [{ key: "TOKEN", secret: true }] },
    { id: "l3", folder: "@l", values: { TOKEN: "run-synthetic-it" }, config: [{ key: "TOKEN", secret: true }, { key: "OTHER", secret: true }] },
    { id: "l4", folder: "@l", values: { TOKEN: "run--it" }, config: [{ key: "TOKEN" }] },
  ],
  context: { chatId: "chat", botId: "bot" },
});
const hookFiles = (hooks, extra = {}) => ({ "k/plugin.json": JSON.stringify({ name: "k", hooks: "hooks.json" }), "k/hooks.json": JSON.stringify({ hooks }), ...extra });
const command = (text, extra = {}) => ({ type: "command", command: text, ...extra });
await session("hooks-chain", {
  files: hookFiles({
    userPromptSubmitted: [command("first", { env: { FIRST: "a-${TOKEN}-${PLUGIN_ROOT}", PATH: "x" } }), command("second", { timeoutSec: 3, env: { SECOND: "${NOPE}" } }), command("third")],
    preToolUse: [command("guard"), command("rewrite")],
    postToolUse: [command("post")], sessionStart: [command("start")], agentStop: [command("stop")], Stop: [command("stop-alias")], errorOccurred: [command("err")], subagentStop: [command("sub")], sessionEnd: [command("end")], nothing: [command("never")],
  }),
  plugins: [{ id: "k", folder: "@k", values: { TOKEN: "s3cret-value" }, config: [{ key: "TOKEN", secret: true }] }, { id: "k2", folder: "@k", intactAfter: 1 }],
  context: { chatId: "chat", botId: "bot", coreHillClimber: true },
  answers: {
    first: ['{"additionalContext":"one s3cret-value","modifiedPrompt":"changed s3cret-value"}'], second: ['{"additionalContext":"two","reason":"r"}'], third: ["garbage"],
    guard: ['{"permissionDecision":"ask","permissionDecisionReason":"hm"}'], rewrite: ['{"modifiedArgs":{"path":"/tmp/x","key":"s3cret-value"},"permissionDecision":"deny"}'],
    post: ['{"modifiedResult":"done s3cret-value"}'], start: ['{"additionalContext":"hello"}'], err: ['{"errorHandling":"retry","retryCount":7}'], sub: ['{"modifiedResponse":"sub-resp"}'], end: ['{"sessionSummary":"bye","cleanupActions":["a","b"]}'],
  },
  hooks: [
    { handler: "onUserPromptSubmitted", input: { prompt: "hi", chatId: "mine" } }, { handler: "onUserPromptSubmitted", input: {} }, { handler: "onPreToolUse", input: { toolName: "edit", toolArgs: { a: 1 } } }, { handler: "onPostToolUse", input: { toolName: "edit" } },
    { handler: "onSessionStart", input: { source: "new" } }, { handler: "onErrorOccurred", input: { error: "x" } }, { handler: "onSubagentStop", input: {} }, { handler: "onSessionEnd", input: { reason: "done" } }, { handler: "onAgentStop", input: { stopHookActive: false } },
    { handler: "onSubagentStart", input: {} }, { handler: "onPostToolUseFailure", input: {} },
  ],
});
const stopRuns = (n) => Array.from({ length: n }, (_, i) => ({ handler: "onAgentStop", input: i === 0 ? { stopHookActive: false } : { stopHookActive: true } }));
await session("stops-one-plugin", { files: hookFiles({ agentStop: [command("stop")] }), plugins: [{ id: "k", folder: "@k" }], context: { chatId: "c", botId: "b" }, answers: { stop: ['{"decision":"block","reason":"tests fail"}'] }, hooks: [...stopRuns(6), { handler: "onAgentStop", input: { stopHookActive: false } }, ...stopRuns(5)] });
await session("stops-two-plugins", { files: hookFiles({ agentStop: [command("stop")] }), plugins: [{ id: "k1", folder: "@k" }, { id: "k2", folder: "@k" }, { id: "k3", folder: "@k" }], context: { chatId: "c", botId: "b" }, answers: { stop: ['{"decision":"block","reason":"x"}'] }, hooks: [...stopRuns(3), { handler: "onAgentStop", input: {} }, { handler: "onAgentStop", input: { stopHookActive: false } }, { handler: "onAgentStop", input: {} }] });
await session("stops-shared", { files: hookFiles({ agentStop: [command("stop")] }), sharedStops: true, plugins: [{ id: "k", folder: "@k" }], context: { chatId: "c", botId: "b" }, answers: { stop: ['{"decision":"block","reason":"x"}', null, '{"reason":"just a reason"}'] }, hooks: [{ handler: "onAgentStop", input: {} }, { handler: "onAgentStop", input: {} }, { handler: "onAgentStop", input: {} }, { handler: "onAgentStop", input: {} }] });
await session("hook-input", { files: hookFiles({ preToolUse: [command("a"), command("b"), command("c")], userPromptSubmitted: [command("p")] }), plugins: [{ id: "k", folder: "@k", intactAfter: 2 }], context: { chatId: "", botId: "" }, answers: { a: ['{"modifiedArgs":"s"}'], b: ['{"modifiedArgs":0,"modifiedPrompt":"x"}'], c: ['{"modifiedArgs":{"n":1}}'], p: ['{"modifiedPrompt":""}'] }, hooks: [{ handler: "onPreToolUse", input: { toolName: "t" } }, { handler: "onUserPromptSubmitted", input: { prompt: "keep" } }] });
await session("two-plugins-merge", {
  files: hookFiles({ preToolUse: [command("h")], userPromptSubmitted: [command("u")] }),
  plugins: [{ id: "a", folder: "@k" }, { id: "b", folder: "@k" }, { id: "c", folder: "@k" }],
  context: { chatId: "c", botId: "b" },
  answers: { h: ['{"permissionDecision":"ask","additionalContext":"A"}', '{"permissionDecision":"deny","additionalContext":"B","permissionDecisionReason":"no"}', '{"permissionDecision":"ask","additionalContext":"C"}'], u: ['{"additionalContext":"U","decision":"block","reason":"r"}'] },
  hooks: [{ handler: "onPreToolUse", input: {} }, { handler: "onUserPromptSubmitted", input: { prompt: "p" } }],
});
await session("hooks-env", { files: hookFiles({ sessionStart: [command("x", { env: { "A B": "1", GOOD: "${PLUGIN_DATA}", HOME: "no", BOTKINS_CHAT_ID: "no" }, timeoutSec: 0.1 }), command("y", { timeoutSec: 99 }), command("z", { timeoutSec: -1 }), command("w", { timeoutSec: "5" })] }), plugins: [{ id: "k", folder: "@k" }], context: { chatId: "chat", botId: "bot" }, answers: {}, hooks: [{ handler: "onSessionStart", input: {} }] });

// ---- real processes ----
const redactor = (text) => text.split("SECRET").join("[redacted]");
const base_env = { PATH: "/usr/bin:/bin", X: "one", Y: "two words" };
const processCases = [
  { command: "cat", input: { a: 1, b: "é" } }, { command: "echo out; echo err >&2; exit 3" }, { command: 'printf "%s|" "$X" "$Y"; pwd' }, { command: "env | sort" }, { command: "printf 'é€😀'" }, { command: "printf '\\377\\376 ok'" },
  { command: "printf 'abc SECRET def' >&2; printf ok", redact: true }, { command: "printf 'SECRET' >&2; exit 2", redact: true }, { command: "head -c 3990 /dev/zero | tr '\\0' x >&2; printf 'SECRET tail' >&2; exit 1", redact: true },
  { command: "head -c 9000 /dev/zero | tr '\\0' y >&2; exit 1" }, { command: "head -c 3000 /dev/zero | tr '\\0' y >&2; head -c 3000 /dev/zero | tr '\\0' z >&2; exit 1" }, { command: "head -c 300000 /dev/zero | tr '\\0' a" }, { command: "head -c 255999 /dev/zero | tr '\\0' a; printf 'éé'" },
  { command: "kill -9 $$" }, { command: "exit 0", input: { big: "@@repeat:x:1000000" } }, { command: "true", cwd: "/nonexistent-folder-for-test" }, { command: "echo $0; echo $#" }, { command: "echo '{\"additionalContext\":\"x\"}'" }, { command: "sleep 5", timeoutMs: 200 }, { command: "trap '' TERM; sleep 5", timeoutMs: 200 },
  { command: "echo before; sleep 5", timeoutMs: 300 }, { command: "echo err >&2; sleep 5", timeoutMs: 300 }, { command: "printf 'SECRE' >&2; sleep 5", timeoutMs: 300, redact: true }, { command: "exit 255" }, { command: "exit 256" }, { command: "" }, { command: "   " }, { command: "nonexistent-program-xyz" },
];
const processes = [];
for (const entry of processCases) {
  const options = { cwd: entry.cwd ?? "/tmp", env: base_env, timeoutMs: entry.timeoutMs ?? 5000, ...(entry.redact && { redact: redactor, redactOverlap: 6 }) };
  const result = await rt.runHookProcess(entry.command, expandDeep(entry.input ?? {}), options);
  delete result.ms;
  processes.push({ ...entry, out: shrink(result) });
}

write("runtime", {
  processes,
  serverName: ids.map(([id, name]) => ({ id: id ?? null, name: name ?? null, ...(id === undefined ? { undefId: true } : {}), ...(name === undefined ? { undefName: true } : {}), out: run(() => rt.pluginServerName(id, name)) })),
  secretField: fields.map((field) => ({ field: field ?? null, ...(field === undefined ? { undef: true } : {}), out: rt.secretField(field) })),
  constants: { minSecret: rt.MIN_SECRET_LENGTH, stopBlocks: rt.STOP_BLOCKS, turnStopBlocks: rt.TURN_STOP_BLOCKS },
  plain: sources.flatMap((source) => ["agent", "skill", "command"].map((kind) => ({ source, kind, out: run(() => shrink(rt.plainHeaderFile(expandDeep(source), kind))) }))),
  plainAgent: sources.map((source) => ({ source, out: run(() => shrink(rt.plainAgentFile(expandDeep(source)))) })),
  plainOther: [run(() => rt.plainHeaderFile("x", "other")), run(() => rt.plainHeaderFile("x", undefined))],
  parse: parseCases,
  merge: mergeCases,
  expand: commands.map(([body, args]) => ({ body, args, out: run(() => shrink(rt.expandPluginCommand({ body: expandDeep(body) }, expandDeep(args)))) })),
  sessions,
});
