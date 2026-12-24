// `ClaudeArtifacts` on a real JavaScript Workspace with a scripted runner: what each call answered, asked, ran, wrote and kept.
// The Rust tests make the same calls on a real Rust workspace with a scripted runner and compare.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { host, mod, save } from "../lib.mjs";

const testModule = (name) => import(pathToFileURL(join(host, "../test", name)).href);
const URL1 = "https://claude.ai/artifact/TestArt1abcdef12";
const URL2 = "https://claude.ai/artifact/TestArt2abcdef12";
const URL3 = "https://claude.ai/code/artifact/Other_Art-3xyz89";
const T0 = 1_800_000_000_000;
const PRIVATE = "It stays private to you until you share it.";
const BASE_ENV = { PATH: "/usr/bin:/bin", HOME: "/home/test", CLAUDE_CODE_DISABLE_ARTIFACT: "1", CLAUDE_CODE_SSE_PORT: "9" };
const AVAILABLE = { available: true, installed: true, signedIn: true, subscription: true, version: "2.1.325", account: "colt@example.com", plan: "Claude Max 20x", binary: "/fake/bin/claude" };

const ok = (url, extra = {}) => ({ out: { toolResults: [`Published ${url}\nThis artifact is private`], finalResult: { type: "result", result: url }, preflightAuthorized: true, updateVisibility: "private", ...extra } });
const page = (title, body = "<p>Body</p>") => `<!doctype html><html><head><title>${title}</title></head><body>${body}</body></html>`;
const call = (args, more = {}) => ({ op: "call", chat: "A", args, ...more });
const k = (n, c = "a") => c.repeat(n);

export const SCENES = [
  {
    name: "a first publish asks once per chat, and remember keeps a grant for the bot",
    steps: [
      { op: "availability", value: AVAILABLE },
      call({ action: "publish", title: "Q4 Mockup", html: "<!doctype html><h1 id='top'>Q4</h1><p id='intro'>x</p>", anchors: true }, { answers: ["approve"], runs: [ok(URL1)] }),
      call({ title: "Q4 Mockup v2", html: "<!doctype html><h1>Q4 v2</h1>", icon: "Chart!" }, { runs: [ok(URL2)] }),
      call({ action: "publish", title: "Standing Test", html: "<!doctype html><h1>Standing</h1>" }, { chat: "B", answers: ["remember"], runs: [ok(URL3)] }),
      { op: "state" },
      { op: "status" },
      call({ title: "Daily brief", html: "<h1>Brief</h1>" }, { run: { scheduleId: 1, trigger: "scheduled" }, runs: [ok(URL1)] }),
      { op: "revoke", bot: "pip" },
      { op: "state" },
      call({ title: "Daily brief", html: "<h1>Brief</h1>" }, { run: { scheduleId: 1, trigger: "scheduled" } }),
      call({ title: "Panel refresh", html: "<h1>P</h1>" }, { run: { panelId: "panel-1" } }),
      call({ title: "Task work", html: "<h1>T</h1>" }, { run: { taskId: "task-1" } }),
      call({ title: "Scheduled by trigger only", html: "<h1>T</h1>" }, { run: { trigger: "scheduled" } }),
      { op: "clear", chat: "A" },
      call({ title: "After clear", html: "<h1>again</h1>" }, { answers: ["approve"], runs: [ok(URL2)] }),
      { op: "grant", bot: "scout", allowed: true },
      { op: "grant", bot: "pip", allowed: true },
      { op: "grant", bot: "patch", allowed: true },
      { op: "grant", bot: "nobody", allowed: true },
      { op: "status" },
      { op: "grant", bot: "scout", allowed: false },
      { op: "revoke", bot: "scout" },
      { op: "revoke", bot: "unknown-bot" },
      { op: "clear" },
      { op: "state" },
    ],
  },
  {
    name: "a person who declines, or an answer that is not a yes, publishes nothing",
    steps: [
      { op: "availability", value: AVAILABLE },
      call({ title: "No", html: "<h1>no</h1>" }, { answers: ["deny"], runs: [ok(URL1)] }),
      call({ title: "Cancelled", html: "<h1>no</h1>" }, { answers: ["cancel"], runs: [ok(URL1)] }),
            call({ action: "update", url: URL1, html: "<h1>u</h1>", title: "Upd" }, { answers: ["approve"], runs: [ok(URL1)] }),
      call({ action: "update", url: URL1, html: "<h1>u</h1>" }, { runs: [ok(URL1)] }),
      { op: "state" },
    ],
  },
  {
    name: "a secret in the page or what is told with it stops the call before anything is asked or started",
    steps: [
      { op: "availability", value: AVAILABLE },
      { op: "vault", values: ["hunter2-hunter2", "short", "p4ss"] },
      { op: "file", path: "page.html", content: `<p>${`sk-${k(30)}`}</p>` },
      { op: "file", path: "ghp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.html", content: "<p>fine</p>" },
      { op: "file", path: "clean.html", content: "<p>fine</p>" },
      call({ title: "Keys", html: `<script>const k="${`sk-ant-api03-${k(30)}`}"</script>` }, { answers: ["approve"], runs: [ok(URL1)] }),
      call({ title: "Vault", html: "<p>the value is hunter2-hunter2 here</p>" }, { answers: ["approve"], runs: [ok(URL1)] }),
      call({ title: "Short vault values are not looked for", html: "<p>short and p4ss</p>" }, { answers: ["approve"], runs: [ok(URL1)] }),
      call({ title: `AKIA${k(16, "A")}`, html: "<p>fine</p>" }, { runs: [ok(URL1)] }),
      call({ title: "Icon", icon: `ghp_${k(25)}`, html: "<p>fine</p>" }, { runs: [ok(URL1)] }),
      call({ title: "From the page", html: `<title>Bearer ${k(30)}</title><p>x</p>` }, { runs: [ok(URL1)] }),
      call({ path: "page.html" }, { runs: [ok(URL1)] }),
      call({ path: "ghp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.html" }, { runs: [ok(URL1)] }),
      call({ action: "update", url: URL1, html: `password = "${k(20)}"` }, { runs: [ok(URL1)] }),
      call({ action: "update", url: URL1, html: "<p>x</p>", title: `Bearer ${k(24)}` }, { runs: [ok(URL1)] }),
      call({ path: "clean.html", title: "Clean" }, { answers: ["approve"], runs: [ok(URL1)] }),
    ],
  },
  {
    name: "what is told after the call: no link, a refusal, a link that is not the asked one, and what the artifact became",
    steps: [
      { op: "availability", value: AVAILABLE },
      { op: "grant", bot: "pip", allowed: true },
      call({ title: "A", html: "<p>a</p>" }, { runs: [{ out: { toolResults: ["nothing here"], preflightAuthorized: true, updateVisibility: "private" } }] }),
      call({ title: "B", html: "<p>b</p>" }, { runs: [{ out: { toolResults: ["Sign in required"], preflightAuthorized: true, updateVisibility: "private" } }] }),
      call({ title: "C", html: "<p>c</p>" }, { runs: [{ out: { toolResults: [], finalResult: { result: "Artifact tool is unavailable" }, preflightAuthorized: true } }] }),
      call({ title: "D", html: "<p>d</p>" }, { runs: [{ out: { toolResults: [], stderr: "denied by policy", preflightAuthorized: true } }] }),
      call({ title: "E", html: "<p>e</p>" }, { runs: [{ out: { toolResults: [], finalResult: { result: 5 }, stderr: "not enabled", preflightAuthorized: true } }] }),
      call({ title: "F", html: "<p>f</p>" }, { runs: [{ out: { toolResults: [`${URL1}`], preflightAuthorized: false } }] }),
      call({ title: "G", html: "<p>g</p>" }, { runs: [{ out: { toolResults: [`${URL1}`], preflightAuthorized: true, visibilityRefusal: "Refused to publish: destination was reported as shared rather than private." } }] }),
      call({ title: "H", html: "<p>h</p>" }, { runs: [{ out: { toolResults: [], events: [{ type: "user", message: { content: [{ type: "tool_result", content: `Published ${URL2}` }] } }], preflightAuthorized: true, updateVisibility: "private" } }] }),
      call({ title: "I", html: "<p>i</p>" }, { runs: [{ out: { toolResults: [], finalResult: { result: `see ${URL3}` }, preflightAuthorized: true, updateVisibility: "private" } }] }),
      call({ title: "J", html: "<p>j</p>" }, { runs: [{ out: { toolResults: [`Published ${URL1}`], finalResult: { result: URL1 }, preflightAuthorized: true, updateVisibility: "shared" } }] }),
      call({ title: "K", html: "<p>k</p>" }, { runs: [{ out: { toolResults: [`Published ${URL1}\nThis artifact is shared with the team`], finalResult: { result: URL1 }, preflightAuthorized: true, updateVisibility: "private" } }] }),
      call({ title: "L", html: "<p>l</p>" }, { runs: [{ out: { toolResults: [`Published ${URL1}`], finalResult: { result: URL1 }, preflightAuthorized: true, updateVisibility: null } }] }),
      call({ title: "M", html: "<p>m</p>" }, { runs: [{ out: { toolResults: [`Published ${URL1}\nThis artifact is private`], finalResult: { result: URL1 }, preflightAuthorized: true, updateVisibility: "unknown" } }] }),
      call({ action: "update", url: URL1, html: "<p>n</p>", title: "N" }, { runs: [ok(URL1)] }),
      call({ action: "update", url: URL1, html: "<p>o</p>", title: "O" }, { runs: [ok(URL2)] }),
      call({ action: "update", url: ` ${URL1} `, html: "<p>p</p>", anchors: true }, { runs: [ok(URL1)] }),
      call({ action: "update", url: URL1, html: "<p>q</p>" }, { runs: [{ out: { toolResults: [`Updated ${URL1}`], finalResult: { result: URL1 }, preflightAuthorized: true, updateVisibility: "shared" } }] }),
      call({ title: "R", html: "<p>r</p>" }, { runs: [{ throws: "Claude Code exited with code 1." }] }),
      call({ title: "Repeat", html: "<p>same</p>" }, { runs: [ok(URL1)] }),
      call({ title: "Repeat", html: "<p>same again</p>" }, { runs: [ok(URL1)] }),
    ],
  },
  {
    name: "list and read",
    steps: [
      { op: "availability", value: AVAILABLE },
      call({ action: "list" }, { runs: [{ out: { toolResults: [`- (mine, pinned) Q4 Mockup — ${URL1} — updated 2026-11-17\n- (mine) Plain — ${URL2}`] } }] }),
      call({ action: "list", limit: 5 }, { runs: [{ out: { toolResults: [], finalResult: { result: `- A — ${URL3}` } } }] }),
      call({ action: "list", limit: 999 }, { runs: [{ out: {} }] }),
      call({ action: " LIST ", limit: "7" }, { runs: [{ throws: "Claude Code exited with code 2." }] }),
      call({ action: "read", url: URL1 }, { runs: [{ out: { toolResults: ["<cowritten-artifact-html>\n<html><head><title>Read Me</title></head><body id='x'><h1 id=\"top\">Hi</h1></body></html>\n</cowritten-artifact-html>"] } }] }),
      call({ action: "read", url: URL3, anchors: true }, { runs: [{ out: { toolResults: [], finalResult: { result: "<!doctype html><p id=\"only\">no title</p>" } } }] }),
      call({ action: "read", url: URL2 }, { runs: [{ out: { toolResults: ["nothing"] } }] }),
      call({ action: "read", url: "https://example.com/x" }, { runs: [] }),
      call({ action: "read" }, { runs: [] }),
      call({ action: "read", url: URL1 }, { runs: [{ out: { toolResults: ["<html><head><title>Read \"Me\" <b>again</b></title></head></html>"] } }] }),
      call({ action: "delete" }, {}),
      call({ action: 5, title: "Odd action", html: "<p>x</p>" }, { answers: ["approve"], runs: [ok(URL1)] }),
      call({ action: "", html: "<p>x</p>" }, {}),
      call({}, {}),
    ],
  },
  {
    name: "what is published comes from the html or a file, and its words are cleaned",
    steps: [
      { op: "availability", value: AVAILABLE },
      { op: "grant", bot: "pip", allowed: true },
      { op: "file", path: "report.final.html", content: page("From the file") },
      { op: "file", path: "sub/dir/deep.html", content: "<p>deep</p>" },
      { op: "file", path: "empty.html", content: "  \n " },
      { op: "file", path: "big.html", content: `<p>${k(2 * 1024 * 1024)}</p>` },
      { op: "file", path: "multi.html", content: "<p>é😀</p>" },
      call({ html: page("Title \"Quoted\" <b>x</b>\nsecond line") }, { runs: [ok(URL1)] }),
      call({ html: "<p>no title at all</p>" }, { runs: [ok(URL1)] }),
      call({ path: "report.final.html" }, { runs: [ok(URL1)] }),
      call({ path: "sub/dir/deep.html" }, { runs: [ok(URL1)] }),
      call({ path: "missing.html" }, {}),
      call({ path: "sub" }, {}),
      call({ path: "empty.html" }, {}),
      call({ path: "big.html" }, {}),
      call({ path: "multi.html", icon: "Layout 2!" }, { runs: [ok(URL1)] }),
      call({ html: "   ", path: "multi.html" }, { runs: [ok(URL1)] }),
      call({ html: "", path: "  " }, {}),
      call({ html: `<p>${k(2 * 1024 * 1024 + 1)}</p>` }, {}),
      call({ html: "é".repeat(1024 * 1024 + 1) }, {}),
      call({ title: "x".repeat(300), html: "<p>long title</p>" }, { runs: [ok(URL1)] }),
      call({ title: "   ", html: page("Fallback title") }, { runs: [ok(URL1)] }),
      call({ title: "\n\t", html: "<p>blank title</p>" }, { runs: [ok(URL1)] }),
      call({ title: 5, html: "<p>number title</p>", icon: 7 }, { runs: [ok(URL1)] }),
      call({ action: "update", html: "<p>no url</p>" }, {}),
      call({ action: "update", url: "nonsense", html: "<p>bad url</p>" }, {}),
      call({ action: "update", url: URL1, html: "<p>x</p>", icon: "chart", title: "T\"x" }, { runs: [ok(URL1)] }),
    ],
  },
  {
    name: "a turn that is over, or that an outside agent made, cannot use it",
    steps: [
      { op: "availability", value: AVAILABLE },
      { op: "grant", bot: "pip", allowed: true },
      call({ html: "<p>x</p>" }, { task: { agentOrigin: { kind: "agent", name: "Other" } }, runs: [ok(URL1)] }),
      call({ html: "<p>x</p>" }, { task: { from: { kind: "agent", name: "Other" } }, runs: [ok(URL1)] }),
      call({ html: "<p>x</p>" }, { run: { agentOrigin: { kind: "agent" } }, runs: [ok(URL1)] }),
      call({ html: "<p>x</p>" }, { task: { stopped: true }, runs: [ok(URL1)] }),
      call({ html: "<p>x</p>" }, { task: { notActive: true }, runs: [ok(URL1)] }),
      call({ action: "list" }, { task: { stopped: true }, runs: [ok(URL1)] }),
      call({ html: "<p>x</p>" }, { task: { from: { kind: "person" } }, runs: [ok(URL1)] }),
    ],
  },
  {
    name: "the tool is offered to the owner's turns on a computer that can publish, and only then",
    steps: [
      { op: "tools", chat: "A" },
      { op: "availability", value: AVAILABLE },
      call({ html: "<p>warm</p>" }, { answers: ["approve"], runs: [ok(URL1)] }),
      { op: "tools", chat: "A" },
      { op: "tools", chat: "A", run: { panelId: "p1" } },
      { op: "tools", chat: "H" },
      { op: "tools", chat: "A", task: { agentOrigin: { kind: "agent" } } },
      { op: "tools", chat: "A", run: { agentOrigin: { kind: "agent" } } },
      { op: "tools", chat: "A", noRun: true },
      { op: "tools", chat: "A", run: { scheduleId: 3 } },
      { op: "availability", value: { available: false, installed: true, signedIn: false, subscription: false, reason: "Sign in to Claude Code with your claude.ai account.", binary: "/fake/bin/claude" } },
      call({ html: "<p>x</p>" }, { runs: [ok(URL1)] }),
      { op: "tools", chat: "A" },
      { op: "tools", chat: "A", catalog: true },
      { op: "status", refresh: true },
      { op: "status" },
      { op: "availability", value: { available: false, installed: false, signedIn: false, subscription: false, reason: "Claude Code isn't installed." } },
      { op: "status" },
      { op: "availability", value: { available: false, installed: true, signedIn: true, subscription: false, version: "1", plan: "Anthropic API", reason: "Claude artifacts require a claude.ai Pro/Max/Ultra/Team/Enterprise subscription login (not an API key)." } },
      { op: "status" },
    ],
  },
  {
    name: "the model for artifact runs",
    steps: [
      { op: "availability", value: AVAILABLE },
      { op: "grant", bot: "pip", allowed: true },
      { op: "status" },
      { op: "model", model: "sonnet" },
      call({ html: "<p>x</p>" }, { runs: [ok(URL1)] }),
      call({ action: "list" }, { runs: [{ out: {} }] }),
      { op: "model", model: "opus" },
      call({ action: "read", url: URL1 }, { runs: [{ out: {} }] }),
      { op: "model", model: "gpt-5" },
      { op: "model", model: "" },
      { op: "model", model: null },
      { op: "model", model: "Haiku" },
      { op: "model", model: 5 },
      { op: "status" },
      call({ html: "<p>y</p>" }, { runs: [ok(URL1)] }),
    ],
  },
];

/** A Workspace of the test fixture, with the stand-ins that keep it from touching the person's own programs. */
async function open(dir, state) {
  const { Workspace } = await testModule("starter.mjs");
  const { fakeClient } = await testModule("fake-copilot.mjs");
  const { Providers } = await import(pathToFileURL(join(host, "providers/index.mjs")).href);
  const { CopilotProvider } = await import(pathToFileURL(join(host, "providers/copilot/index.mjs")).href);
  const { ClaudeProvider } = await import(pathToFileURL(join(host, "providers/claude/index.mjs")).href);
  const claude = new ClaudeProvider({ dataDir: join(dir, "data"), cli: async () => ({ code: 0, stdout: "", stderr: "" }), binary: "/fake/bin/claude" });
  claude.env = async () => ({ ...BASE_ENV });
  const providers = new Providers([new CopilotProvider(fakeClient().client), claude]);
  return new Workspace(join(dir, "data"), providers, () => {}, { claudeArtifacts: state });
}

async function play(scene) {
  const dir = mkdtempSync(join(tmpdir(), "bk-artifact-scene-"));
  const clock = { t: T0 };
  const rig = { availability: null, queue: [], seen: [], recorded: [], asked: [] };
  const ws = await open(dir, {
    now: () => clock.t,
    availability: async () => rig.availability,
    runner: async (options) => {
      const entry = rig.queue.shift();
      const staged = join(options.cwd, "artifact.html");
      rig.seen.push({
        binary: options.binary, args: options.args, env: options.env, prompt: options.prompt, timeoutMs: options.timeoutMs, operation: options.operation ?? null,
        requirePrivateUpdate: options.requirePrivateUpdate ?? false, expectedUrl: options.expectedUrl ?? null, expectedUpdateUrl: options.expectedUpdateUrl ?? null,
        html: existsSync(staged) ? readFileSync(staged, "utf8") : null,
      });
      rig.cwd = options.cwd;
      if (!entry) throw new Error("no scripted run");
      if (entry.throws) throw new Error(entry.throws);
      return { code: 0, events: [], toolResults: [], finalResult: null, stderr: "", updateVisibility: null, visibilityRefusal: null, preflightAuthorized: false, ...entry.out };
    },
  });
  // The record of what the workspace's artifacts were told.
  const original = ws.artifacts.record.bind(ws.artifacts);
  ws.artifacts.record = (path, entry) => {
    rig.recorded.push({ path: relative(dir, path), entry });
    return original(path, entry);
  };
  ws.events.on("request", (request) => {
    rig.asked.push(["kind", "artifactGrant", "title", "label", "detail", "remember", "rememberScope", "botName"].reduce((out, key) => (request[key] === undefined ? out : { ...out, [key]: request[key] }), {}));
    const answer = rig.answers.shift();
    if (answer) ws.interactions.respond(request.id, { action: answer });
  });
  const chats = { A: ws.createChat("pip"), B: ws.createChat("pip") };
  const helper = ws.createChat("pip");
  ws.chat(helper).helper = true;
  chats.H = helper;
  const names = new Map(Object.entries(chats).map(([name, id]) => [id, name]));
  const bot = ws.bot("pip");
  const tasks = new Map();
  const files = join(ws.dir ?? join(dir, "data"), "files", "pip");
  const root = ws.dir ?? join(dir, "data");
  const norm = (value) => {
    let text = JSON.stringify(value ?? null);
    for (const [id, name] of names) text = text.split(id).join(name);
    return JSON.parse(text.split(root).join("$DIR").replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<uuid>"));
  };
  const tree = (folder) => {
    const out = {};
    const walk = (current) => {
      if (!existsSync(current)) return;
      for (const name of readdirSync(current).sort()) {
        const path = join(current, name);
        if (statSync(path).isDirectory()) walk(path);
        else out[relative(folder, path)] = readFileSync(path, "utf8");
      }
    };
    walk(folder);
    return out;
  };
  const turnOf = (step) => {
    const chat = ws.chat(chats[step.chat ?? "A"]);
    const run = { id: `run-${step.chat ?? "A"}`, chatId: chat.id, botId: bot.id, ...(step.run ?? {}) };
    const task = { stopped: false, run, ...(step.task ?? {}) };
    delete task.notActive;
    return { chat, run, task };
  };
  const outs = [];
  try {
    for (const step of scene.steps) {
      let out = {};
      const attempt = async (thunk) => {
        try { out.ok = await thunk(); } catch (error) { out.err = String(error?.message ?? error); }
      };
      switch (step.op) {
        case "availability": rig.availability = step.value; break;
        case "vault": ws.vault = { locked: false, list: () => step.values.map((_, i) => ({ id: String(i) })), get: (id) => step.values[Number(id)] }; break;
        case "file": {
          const path = join(files, step.path);
          mkdirSync(join(path, ".."), { recursive: true });
          writeFileSync(path, step.content);
          break;
        }
        case "time": clock.t = step.t; break;
        case "state": out.ok = ws.claudeArtifacts.persisted(); break;
        case "status": await attempt(() => ws.claudeArtifacts.status({ refresh: step.refresh === true })); break;
        case "grant": await attempt(async () => ws.claudeArtifacts.setGrant(step.bot, step.allowed)); break;
        case "revoke": await attempt(async () => ws.claudeArtifacts.revokeGrant(step.bot)); break;
        case "model": await attempt(async () => { ws.claudeArtifacts.setModel(step.model ?? undefined); return ws.claudeArtifacts.status(); }); out.settings = ws.state.settings.claudeArtifactModel ?? null; break;
        case "clear": ws.claudeArtifacts.clearGrants(step.chat ? chats[step.chat] : undefined); out.state = ws.claudeArtifacts.persisted(); break;
        case "tools": {
          const { chat, run, task } = turnOf(step);
          ws.active.set(chat.id, task);
          const list = ws.claudeArtifacts.tools(bot, chat, step.noRun ? undefined : run, task, step.catalog ? { catalog: true } : {});
          out.ok = list.map(({ name, family, description, parameters, skipPermission, defer }) => ({ name, family, description, parameters, skipPermission, defer }));
          ws.active.delete(chat.id);
          break;
        }
        case "call": {
          const { chat, run, task } = turnOf(step);
          if (!step.task?.notActive) ws.active.set(chat.id, task);
          rig.queue = (step.runs ?? []).map((entry) => JSON.parse(JSON.stringify(entry)));
          rig.answers = [...(step.answers ?? [])];
          rig.seen = []; rig.recorded = []; rig.asked = []; rig.cwd = null;
          await attempt(() => ws.claudeArtifacts.call(step.args, { bot, chat, run, task }));
          ws.active.delete(chat.id);
          out.asked = rig.asked;
          out.runner = rig.seen;
          out.cards = run.claudeArtifacts ?? [];
          out.recorded = rig.recorded;
          out.staged = rig.cwd ? existsSync(rig.cwd) : null;
          out.unanswered = rig.answers.length;
          out.files = tree(join(root, "claude-artifacts"));
          out.read = tree(join(files, "claude-artifacts"));
          break;
        }
        default: throw new Error(`no such step: ${step.op}`);
      }
      outs.push({ ...step, out: norm(out) });
    }
  } finally {
    ws.closing = true;
    rmSync(dir, { recursive: true, force: true });
  }
  return { name: scene.name, base: BASE_ENV, steps: outs };
}

/** A long run of one character is stored as `{"$rep":[char,times],"pre":…,"post":…}` so the golden stays small; the Rust replay expands it. */
function squash(value) {
  if (typeof value === "string") {
    const run = /(.)\1{199,}/su.exec(value);
    if (!run) return value;
    return { $rep: [run[1], run[0].length], pre: value.slice(0, run.index), post: value.slice(run.index + run[0].length) };
  }
  if (Array.isArray(value)) return value.map(squash);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, squash(item)]));
  return value;
}

export default async function () {
  const scenes = [];
  for (const scene of SCENES) scenes.push(await play(scene));
  save("scenes", squash(scenes));
}
