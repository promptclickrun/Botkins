// The demo computer's standalone hooks ("hooks-v1") and its Market hooks ("hooks-market-v1"), in
// memory. It never runs a command: Test answers with a made-up run from the hook's event and its
// words, so the phone's pages can be tried end to end. The shapes are desktop/desktop/hooks.mjs's.
// BOTKINS_DEV_HOOKS=off leaves both out, as an older computer would; =nomarket keeps hooks-v1 only.
import { randomUUID } from "node:crypto";

const EVENTS = ["sessionStart", "userPromptSubmitted", "preToolUse", "postToolUse", "postToolUseFailure", "agentStop", "subagentStart", "subagentStop", "sessionEnd", "errorOccurred"];
const TOOL_EVENTS = new Set(["preToolUse", "postToolUse", "postToolUseFailure"]);
const RUNS_KEPT = 50;
const MINUTE = 60_000;

const LISTINGS = [
  {
    id: "botkins-hooks/prettier-on-edit",
    name: "Prettier on edit",
    version: "1.2.0",
    summary: "Formats each file a bot edits with Prettier, so changes land tidy.",
    author: "Botkins",
    license: "MIT",
    hook: {
      name: "Prettier on edit",
      description: "Runs Prettier on each file a bot edits.",
      event: "postToolUse",
      conditions: { tools: ["edit", "write"], files: ["*.ts", "*.tsx", "*.css", "*.md"] },
      timeoutSec: 10,
      command: `node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const a=JSON.parse(s).toolArgs||{};const f=a.path||a.filePath||a.file_path;if(!f)return;require("child_process").execFileSync("npx",["prettier","--write",f],{stdio:"ignore"})})'`,
    },
  },
  {
    id: "botkins-hooks/no-force-push",
    name: "Block force pushes",
    version: "0.3.1",
    summary: "Denies a shell command that force-pushes to a git remote.",
    author: "Botkins",
    license: "MIT",
    hook: {
      name: "Block force pushes",
      description: "Denies git push --force and -f.",
      event: "preToolUse",
      conditions: { tools: ["bash", "shell"] },
      timeoutSec: 2,
      command: `node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const c=String((JSON.parse(s).toolArgs||{}).command||"");if(/git\\s+push\\b.*(--force|\\s-f\\b)/.test(c))console.log(JSON.stringify({permissionDecision:"deny",permissionDecisionReason:"Force pushes are blocked by a hook."}))})'`,
    },
  },
];

export class MockHooks {
  constructor(backend, mode = process.env.BOTKINS_DEV_HOOKS) {
    this.backend = backend;
    this.on = mode !== "off";
    this.market = this.on && mode !== "nomarket";
    this.revision = 1;
    this.records = [];
    this.history = new Map();
    this.tokens = new Map();
    if (this.on) this.seed();
  }

  get capabilities() {
    return [...(this.on ? ["hooks-v1"] : []), ...(this.market ? ["hooks-market-v1"] : [])];
  }

  bump() {
    this.revision++;
    this.backend.state.hooks = { revision: this.revision, count: this.records.length };
  }

  seed() {
    const at = Date.now();
    const bots = this.backend.state.bots ?? [];
    const one = this.make({
      name: "Format TypeScript after edits",
      description: "Runs Prettier on each TypeScript file a bot edits.",
      event: "postToolUse",
      command: `npx prettier --write "$(node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const a=JSON.parse(s).toolArgs||{};process.stdout.write(a.path||a.filePath||a.file_path||"")})')"`,
      conditions: { tools: ["edit", "write"], files: ["*.ts", "*.tsx"] },
      bots: "all",
      timeoutSec: 10,
      enabled: true,
    }, at - 6 * 24 * 60 * MINUTE);
    const two = this.make({
      name: "Block edits to .env files",
      event: "preToolUse",
      command: `echo '{"permissionDecision":"deny","permissionDecisionReason":"Edits to .env files are blocked by a hook."}'`,
      conditions: { tools: ["edit", "write"], files: [".env", ".env.*"] },
      bots: bots.slice(0, 2).map((bot) => bot.id),
      timeoutSec: 2,
      enabled: true,
    }, at - 3 * 24 * 60 * MINUTE);
    const three = this.make({
      name: "Remind the bot to run tests",
      event: "agentStop",
      command: `node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{if(!JSON.parse(s).stopHookActive)console.log(JSON.stringify({decision:"block",reason:"Run the tests before you finish."}))})'`,
      bots: "all",
      timeoutSec: 5,
      enabled: false,
    }, at - 26 * 60 * MINUTE);
    this.records.push(one, two, three);
    const run = (hook, ago, more) => this.keep({ id: randomUUID(), hookId: hook.id, revision: hook.revision, event: hook.event, trigger: "event", started: at - ago, ms: 180, outcome: "ok", chatId: "c1", ...more });
    run(one, 3 * 24 * 60 * MINUTE, { toolName: "edit", ms: 1420 });
    run(one, 2 * 60 * MINUTE, { toolName: "write", outcome: "failed", code: 2, ms: 2310, error: "[error] src/app.tsx: SyntaxError: Unexpected token (14:3)\n[error] Token [redacted] was not used." });
    run(one, 9 * MINUTE, { toolName: "edit", ms: 860 });
    run(two, 40 * MINUTE, { toolName: "edit", ms: 42, result: "denied the call" });
    run(two, 25 * MINUTE, { trigger: "test", ms: 38, chatId: undefined, result: "denied the call" });
    run(two, 4 * MINUTE, { toolName: "write", outcome: "timedOut", ms: 2000, note: "Stopped after 2 s." });
    this.bump();
  }

  make(input, at = Date.now()) {
    return {
      id: "h_" + randomUUID().replace(/-/g, "").slice(0, 10),
      name: input.name,
      ...(input.description && { description: input.description }),
      event: input.event,
      command: input.command,
      ...(input.conditions && (input.conditions.tools?.length || input.conditions.files?.length) && { conditions: input.conditions }),
      bots: input.bots ?? "all",
      timeoutSec: input.timeoutSec ?? 10,
      enabled: input.enabled ?? true,
      revision: randomUUID().slice(0, 8),
      created: at,
      updated: at,
      by: "owner",
      ...(input.source && { source: input.source }),
    };
  }

  keep(run) {
    const list = this.history.get(run.hookId) ?? [];
    list.push(run);
    if (list.length > RUNS_KEPT) list.splice(0, list.length - RUNS_KEPT);
    this.history.set(run.hookId, list);
  }

  view(hook) {
    const runs = this.history.get(hook.id) ?? [];
    return { ...structuredClone(hook), runCount: runs.length, ...(runs.length && { lastRun: structuredClone(runs[runs.length - 1]) }) };
  }

  find(id) {
    const hook = this.records.find((item) => item.id === id);
    if (!hook) throw new Error("That hook can't be found.");
    return hook;
  }

  check(hook) {
    if (!hook.name?.trim()) throw new Error("Give the hook a name.");
    if (!EVENTS.includes(hook.event)) throw new Error("Choose when the hook runs.");
    if (!hook.command?.trim()) throw new Error("Give the hook a command.");
    if (hook.conditions && !TOOL_EVENTS.has(hook.event)) throw new Error("Tool and file conditions only apply to tool events.");
    if (Array.isArray(hook.bots) && !hook.bots.length) throw new Error("Choose at least one bot, or all bots.");
    if (!(hook.timeoutSec >= 0.25 && hook.timeoutSec <= 30)) throw new Error("A hook's time limit is 0.25 to 30 seconds.");
  }

  owner() {
    if (this.backend.caller?.id && this.backend.caller.id !== "owner") throw new Error("Only the owner can set up hooks.");
  }

  listings() {
    return LISTINGS.map(({ hook: _hook, ...listing }) => {
      const installed = this.records.filter((hook) => hook.source?.listing === listing.id).map((hook) => ({ id: hook.id, version: hook.source.version, enabled: hook.enabled, bots: hook.bots }));
      return { ...listing, kind: "hook", marketplace: "botkins-hooks", marketplaceName: "Botkins hooks", commit: "4f2c9a1e0b7d", ...(installed.length && { installed }), ...(installed.some((item) => item.version !== listing.version) && { update: true }) };
    });
  }

  handlers() {
    const self = this;
    const on = () => {
      if (!self.on) throw new Error("The demo computer doesn't do hooks yet.");
      self.owner();
    };
    const market = () => {
      if (!self.market) throw new Error("The demo computer doesn't do Market hooks yet.");
      self.owner();
    };
    return {
      "hooks.list"() {
        on();
        return { hooks: self.records.map((hook) => self.view(hook)), events: [...EVENTS] };
      },
      "hooks.create"(input) {
        on();
        const hook = self.make({ ...input, ...(input.conditions === null && { conditions: undefined }) });
        self.check(hook);
        self.records.push(hook);
        self.bump();
        return self.view(hook);
      },
      "hooks.update"(id, patch) {
        on();
        const hook = self.find(id);
        const next = { ...hook, ...patch, updated: Date.now() };
        if (patch.description === null) delete next.description;
        if (patch.conditions === null || (patch.conditions && !patch.conditions.tools?.length && !patch.conditions.files?.length)) delete next.conditions;
        if (patch.command !== undefined && patch.command !== hook.command) next.revision = randomUUID().slice(0, 8);
        self.check(next);
        Object.keys(hook).forEach((key) => delete hook[key]);
        Object.assign(hook, next);
        self.bump();
        return self.view(hook);
      },
      "hooks.setEnabled"(id, enabled) {
        on();
        const hook = self.find(id);
        hook.enabled = !!enabled;
        hook.updated = Date.now();
        self.bump();
        return self.view(hook);
      },
      "hooks.remove"(id) {
        on();
        self.find(id);
        self.records = self.records.filter((hook) => hook.id !== id);
        self.history.delete(id);
        self.bump();
        return { removed: id };
      },
      // Never runs the command: a made-up answer from the hook's own words.
      "hooks.test"(id) {
        on();
        const hook = self.find(id);
        const deny = /permissionDecision.{0,4}deny/.test(hook.command);
        const block = /decision.{0,4}block/.test(hook.command);
        const fails = /\bexit\s+[1-9]/.test(hook.command);
        const ms = 40 + Math.round(Math.random() * 400);
        const run = { id: randomUUID(), hookId: hook.id, revision: hook.revision, event: hook.event, trigger: "test", started: Date.now(), ms, outcome: fails ? "failed" : "ok", ...(fails && { code: 1, error: "The demo computer pretends this command failed." }), ...(deny && { result: "denied the call" }), ...(block && { result: "kept the turn going" }) };
        self.keep(run);
        self.bump();
        return {
          outcome: run.outcome,
          ms,
          ...(deny && { result: { permissionDecision: "deny", permissionDecisionReason: "Edits to .env files are blocked by a hook." } }),
          ...(block && { result: { decision: "block", reason: "Run the tests before you finish." } }),
          ...(fails && { code: 1, error: run.error }),
          note: "The demo computer doesn't run commands. This result is made up.",
        };
      },
      "hooks.runs"(id, limit = 50) {
        on();
        self.find(id);
        return { runs: (self.history.get(id) ?? []).slice(-limit).reverse().map((run) => structuredClone(run)) };
      },
      "market.catalog"() {
        return { skills: [], packs: [], templates: [], ...(self.market && { hooks: self.listings() }) };
      },
      "market.hookPreview"(listingId) {
        market();
        const source = LISTINGS.find((item) => item.id === listingId);
        if (!source) throw new Error("That hook isn't listed any more.");
        const token = randomUUID();
        self.tokens.set(token, listingId);
        const listing = self.listings().find((item) => item.id === listingId);
        return { ...listing, hook: structuredClone(source.hook), token };
      },
      "market.hookInstall"(token, options = {}) {
        market();
        const listingId = self.tokens.get(token);
        if (!listingId) throw new Error("Open the hook's review again before installing.");
        self.tokens.delete(token);
        const source = LISTINGS.find((item) => item.id === listingId);
        const old = self.records.find((hook) => hook.source?.listing === listingId);
        // As the computer does: an update keeps the installed hook's bots and on/off state unless new ones were chosen.
        const input = { ...source.hook, bots: options.bots ?? old?.bots ?? "all", enabled: options.enabled ?? (old ? old.enabled !== false : true), source: { listing: listingId, version: source.version, commit: "4f2c9a1e0b7d" } };
        if (old) {
          Object.assign(old, self.make(input), { id: old.id, created: old.created });
          self.bump();
          return self.view(old);
        }
        const hook = self.make(input);
        self.check(hook);
        self.records.push(hook);
        self.bump();
        return self.view(hook);
      },
    };
  }
}
