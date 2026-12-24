// Script commands (script-commands.mjs).
import { expandDeep, mod, run, shrink, write } from "./lib.mjs";

const sc = await mod("script-commands.mjs");

const fieldsets = [
  { name: "deploy", description: "Deploys.", script: "make deploy\n" },
  { name: "/Deploy", description: "d", script: "true" },
  { name: "  /deploy  ", description: "  many   words\n here ", script: "x" },
  { name: "ok", description: "Does it.", script: "true", hint: "<staging|prod>", options: [{ name: "staging", description: "To staging", hint: "[branch]" }, { name: "prod", description: "To production", options: [{ name: "now", description: "Skip the wait" }] }] },
  { name: "ok", description: "Does it.", script: "true", hint: " ", options: [] },
  { name: "ok", description: "Does it.", script: "true", hint: "h" },
  { name: "ok", description: "Does it.", script: "true", options: ["a", "b"] },
  { name: "ok", description: "Does it.", script: "true", options: null },
  { name: "ok", description: "Does it.", script: "true", options: "a" },
  { name: "ok", description: "Does it.", script: "true", options: {} },
  { name: "ok", description: "Does it.", script: "true", original: "old" },
  { name: "ok", description: "Does it.", script: "true", original: "  old  " },
  { name: "ok", description: "Does it.", script: "true", original: " " },
  { name: "ok", description: "Does it.", script: "true", original: 5 },
  { name: "ok", description: "Does it.", script: "true", hint: "h", original: "old", options: [{ name: "x" }] },
  { name: "", description: "d", script: "x" }, { name: "Bad Name", description: "d", script: "x" }, { name: "-x", description: "d", script: "x" }, { name: "@@repeat:x:65", description: "d", script: "x" }, { name: "@@repeat:x:64", description: "d", script: "x" },
  { name: "help", description: "d", script: "x" }, { name: "/Model", description: "d", script: "x" }, { name: "streamer-mode", description: "d", script: "x" }, { name: "plugins", description: "d", script: "x" },
  { name: 5, description: "d", script: "x" }, { name: null, description: "d", script: "x" }, { description: "d", script: "x" }, { name: ["ok"], description: "d", script: "x" }, { name: "ok", script: "x" },
  { name: "ok", description: " ", script: "x" }, { name: "ok", description: 5, script: "x" }, { name: "ok", description: "@@repeat:a:600", script: "x" }, { name: "ok", description: "@@repeat:a:601", script: "x" }, { name: "ok", description: "@@repeat:é:601", script: "x" }, { name: "ok", description: "a\u00a0b\u2003c", script: "x" },
  { name: "ok", description: "d", script: "  " }, { name: "ok", description: "d" }, { name: "ok", description: "d", script: 5 }, { name: "ok", description: "d", script: "@@repeat:x:20000" }, { name: "ok", description: "d", script: "@@repeat:x:20001" }, { name: "ok", description: "d", script: "@@repeat:😀:10000" }, { name: "ok", description: "d", script: "@@repeat:😀:10001" },
  { name: "ok", description: "d", script: "a\0b" }, { name: "ok", description: "d", script: "\n\n  x  \n" },
  { name: "ok", description: "d", script: "x", hint: "a\u202eb", options: [{ name: "a b" }, { name: "ok" }] },
  {}, { name: "ok", description: "d", script: "x", hint: 5 }, { name: "ok", description: "d", script: "x", options: [{ name: "one", options: [{ name: "two", options: [{ name: "three", options: [{ name: "four" }] }] }] }] },
];
const kept = (result) => (result.ok === undefined ? result : { ok: shrink(result.ok) });
const names = ["deploy", "/Deploy", "", "a", "help", "Help"];
const prompts = [
  "/deploy", "/deploy now", "  /deploy   some  words here  ", "/Deploy ARGS", "/a-b-c d", "deploy", "", "/", "/ x", "/-x", "/x_y", "/".concat("@@repeat:a:64"), "/".concat("@@repeat:a:65"), "/".concat("@@repeat:a:64", " ok"),
  "/deploy\nmore\nlines", "/deploy\u00a0x", "/deploy\u2003x\u2003", "/deploy\tx", "/dep\u212aloy", "/de\u017fploy", "/\u0130x", "/x\u2028y", "/x \u2028y", "/help me", "/Model x", null, undefined, 5, "/9 x", "//x", "/x/y",
  "\n\n/deploy x\n\n", "/deploy x\n/other y", "\ufeff/deploy", "/deploy\u200bx",
];
const sources = [
  "---\nname: x\ncommand: script\n---\nbody", "---\nname: x\nCommand: Script\n---\nbody", "---\r\nname: x\r\ncommand: \"Script\"\r\n---\r\nbody", "---\nname: x\ncommand: 'script'\n---\n", "---\ncommand:script\n---", "---\ncommand:\t \tscript  \n---",
  "---\nname: x\n---\ncommand: script\n", "command: script", "", "---\n---\ncommand: x", "---\ncommand: \"\n---", "---\ncommand: \"a'\n---", "---\ncommand: \"\"\n---", "---\ncommand: x\ncommand: y\n---", "---\n  command: x\n---", "---\nxcommand: x\n---",
  "---\nname: a\u2028command: u2028\n---\n", "---\nname: a\u2029command: u2029\n---\n", "---\nname: a\rcommand: cr\n---\n", "---\ncommand: Straße\n---", "---\ncommand: İX\n---", "---\ncommand: ΑΣ\n---", "---\nname: x\ncommand: a\u2028b\n---", "---\r\ncommand: crlf\r\n---", "---\ncommand: x\n--- ", "---\ncommand: x\r\n---\r\n", "--- \ncommand: x\n---", "\ufeff---\ncommand: x\n---", "---\nCOMMAND: UPPER\n---", "---\ncommand: \"mixed'\n---", "---\ncommand: 'a'b'\n---", "---\ncommand: x\u00a0\n---", "---\ncommand: \u00a0x\n---",
  "---\nname: x\ncommand: script\ndisable-model-invocation: true\n---\n\nA script command.",
];
const results = [
  { output: "hello\n" }, { output: "" }, {}, { output: null }, { output: "x\u001b[31mred\u001b[0m\n\n  " }, { output: "\u001b]8;;http://x\u0007link\u001b]8;;\u0007" }, { output: "a\u009b1;2mb\u001b[?25hc\u001b(Bd\u001b#8e\u001bMf\u001b=g" }, { output: "\u001b" }, { output: "\u001b[" }, { output: "\u001b[3" },
  { output: "tail\u001b[K\u001b[2J\u001b[1;1H\u001b[999999m\u001b]0;title\u001b\\done" }, { output: "\u001b]0;title\u0007x\u001b]unterminated" }, { output: "e\u001bZf\u001bcg\u001b>h\u001b<i" }, { output: "tab\there \u001b[38;5;196mcolor\u001b[0m" }, { output: "\u001bP1$r\u001b\\x" },
  { output: "@@repeat:a:12000" }, { output: "@@repeat:a:11999" }, { output: "@@repeat:a:11999|  \n" }, { output: "@@repeat:😀:6000" }, { output: "@@repeat:a:12001" },
  { output: "x", error: "spawn failed" }, { output: "x", stopped: true }, { output: "", stopped: true, error: "e" }, { output: "x", exitCode: null }, { output: "x", exitCode: null, signal: "SIGTERM" }, { output: "x", exitCode: null, signal: "" }, { output: "x", exitCode: 1 }, { output: "x", exitCode: 0 },
  { exitCode: 127 }, { exitCode: -1 }, { exitCode: 0, output: "ok" }, { exitCode: "0" }, { exitCode: 2.5 }, { exitCode: undefined, output: "u" }, { error: "" , exitCode: 3 }, { error: 5 }, { stopped: 1, exitCode: 9 }, { exitCode: null, stopped: false, error: null },
  { output: "ends with spaces   \n\t\u00a0\u2003" }, { output: "  leading kept" },
];
const choices = [
  [{ name: "Clash", command: "clash", aliases: ["c", "/C2", 5, null], kind: "builtin" }, { name: "t1", kind: "Tool" }, { name: "s1", source: "Script" }, { name: "Plain" }, { command: "/OnlyCommand" }, { name: 5, command: null, aliases: ["/x", "x", "X"] }, {}, "str", 5],
  [], null, undefined, [{ name: "a", aliases: "xyz" }, { name: "a" }, { name: "A" }, { name: "/A" }, { name: "İ", aliases: ["ΑΣ"] }],
];
const env = {
  PATH: "/bin", HOME: "/Users/x", GITHUB_TOKEN: "t", AWS_SECRET_ACCESS_KEY: "s", MY_PASSWORD: "p", SSH_AUTH_SOCK: "/tmp/agent", BOTKINS_SOCKET: "/s", BOTKINS_DATA_DIR: "/d", BOTKINS_BOT_SHELL: "/sh", BOTKINS_OTHER: "x", BOTKINS_TOKEN: "t", OPENAI_API_KEY: "k", API_KEY: "k", apikey: "k", myApiKey: "k", MONKEY: "m", KEYBOARD: "k", TOKENIZER: "t", TOKENS: "t", SOME_TOKENS_HERE: "t", NPM_CONFIG__AUTH: "a", npm_config__auth: "a", NPM_CONFIG_AUTH: "a", AUTH: "a", AUTHORIZATION: "a", OAUTH: "o", MY_AUTH_X: "a", AUTHOR: "a", PASSPHRASES: "p", CREDENTIAL: "c", CREDENTIALS_FILE: "c", COOKIES: "c", BEARER_X: "b", PRIVATE_KEY: "k", PRIVATEKEY: "k", private_key_path: "k", SIGNING_KEY: "k", ENCRYPTION_KEY: "e", SESSION_KEY: "s", SESSIONKEY: "s", KEYCHAIN_PATH: "k", ACCESS_KEY: "a", ACCESSKEY: "a", SECRETKEY: "s", SECRET_KEY: "s", "X-SECRET": "s", "TOKEN": "t", "_TOKEN": "t", "tokenX": "x", "TOKEN_": "t", "KEY": "k", "_KEY": "k", "K\u212aY_KEY": "x", "TO\u212aEN": "t", "LANG": "en_US.UTF-8", "EMPTY": "", "SECRETS": "s", "SECRETSX": "s", "MY_SECRETS_": "s",
};
write("script-commands", {
  constants: { reserved: [...sc.RESERVED_COMMANDS], file: sc.SCRIPT_FILE, kind: sc.SCRIPT_KIND, capability: sc.SCRIPT_COMMANDS_CAPABILITY, length: sc.SCRIPT_LENGTH, nameOk: ["a", "a-b", "-a", "A", "a_b", "", "@@repeat:a:64", "@@repeat:a:65", "0", "9-"].map((name) => [name, sc.SCRIPT_NAME.test(name)]) },
  hash: ["", "x", "é😀", "a\nb"].map((script) => ({ script, out: sc.hashScript(script) })),
  clean: fieldsets.map((fields) => ({ fields, out: kept(run(() => sc.cleanScriptCommand(expandDeep(fields)))) })),
  revision: fieldsets.map((fields) => ({ fields, out: run(() => sc.scriptRevision(expandDeep(fields))) })),
  skillFile: fieldsets.flatMap((fields) => { const cleaned = run(() => sc.cleanScriptCommand(expandDeep(fields))).ok; return cleaned && cleaned.script.length < 300 ? [{ fields: cleaned, out: sc.scriptSkillFile(cleaned) }] : []; }),
  shown: ["", "echo hi", "a\tb", "a\r\nb\r\n", "a\rb", "x\u202ey\n\u200bz", "\n\n", "line\u0007bell", "\t\t", "é😀\n\ufe0f"].map((script) => ({ script, out: sc.shownScript(script) })),
  match: prompts.map((prompt) => ({ prompt: prompt === undefined ? { undef: true } : prompt, out: sc.matchScriptCommand(prompt) })),
  kind: sources.map((source) => ({ source, out: sc.commandKind(source) })),
  names: choices.map((list) => ({ choices: list === undefined ? { undef: true } : list, out: run(() => [...sc.commandNames(list)]) })),
  env: [{ out: sc.scrubbedEnvironment(env) }].map((x) => ({ env, out: Object.entries(x.out) })),
  reply: results.map((result) => ({ result, out: sc.scriptReply("deploy", expandDeep(result)).length > 400 ? shrink(sc.scriptReply("deploy", expandDeep(result))) : sc.scriptReply("deploy", expandDeep(result)) })),
  choice: [
    { name: "deploy", description: "Deploys.\nSecond line", hint: "<a|b>", options: [{ name: "a" }] }, { name: "x", description: "", hint: "", options: [] }, { name: "x", description: "@@repeat:é:400" }, { name: "x", description: "@@repeat:😀:200" }, { name: "x", description: "\nonly second" }, { name: "x", description: null, hint: null }, { name: "x", description: 5 }, { name: "x" },
  ].map((fields) => ({ fields, out: sc.scriptChoice(expandDeep(fields)) })),
  invocation: [["deploy now", ["deploy"]], ["/deploy now", ["deploy", "x"]], ["/deploy", ["deploy"]], ["/Deploy", ["deploy"]], ["/other", ["deploy"]], ["/help", ["help"]], ["/model x", ["model"]], ["x", ["x"]], ["/deploy", []]].map(([text, list]) => ({
    text, names: list,
    out: sc.scriptInvocation({ integrations: { scriptCommands: () => list.map((name) => ({ name })) } }, text),
  })),
  lines: [
    [{ name: "deploy", args: "" }, "make deploy\n"], [{ name: "deploy", args: "now please" }, "echo\t\"hi\"\n"], [{ name: "deploy", args: "a\u202eb \"q\"" }, null], [{ name: "d", args: "x\ny" }, ""],
  ].map(([typed, script]) => ({ typed, script, out: sc.invocationLines({ integrations: { readScriptCommand: () => { if (script === null) throw new Error("gone"); return { script }; } } }, typed) })),
}, "scripts");
