import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { writeAtomic } from "../atomic-write.mjs";
import { env as setting } from "../home.mjs";
import { cliEnv, findBinary, npmShim, run, runnable, StdioRpc, versionOf } from "./cli.mjs";
import { providerSearch, probeEnv } from "./cli-search.mjs";
import { detectBinaryCopy } from "./cli-updates.mjs";
import { cliAccess, isAccessShim } from "./cli-access.mjs";

function fingerprint(file) {
  if (!file) return "";
  const stat = statSync(file, { throwIfNoEntry: false });
  return stat ? `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.mode}` : "";
}

function needsNode(file) {
  const fd = openSync(file, "r");
  try {
    const head = Buffer.alloc(512);
    readSync(fd, head);
    return /^#![^\n]*\benv\s+(?:-S\s+)?node\b/.test(head.toString());
  } finally { closeSync(fd); }
}

function validatePath(path) {
  if (typeof path !== "string" || !isAbsolute(path) || path.length > 4096 || /[\x00-\x1f\x7f]/.test(path)) throw new Error("Enter the absolute path to the command on this computer.");
  return path;
}

// Capabilities come from the same command/transport used by the adapter. No login, account read,
// model request or tool grant is needed to establish that this is the right program.
async function probe(file, env, { command, acpArgs, launcher, home, platform }) {
  const invoke = args => {
    const start = launcher ? launcher(file, args) : { file, args };
    return run(start.file, start.args, { env: { ...env, ...start.env }, timeoutMs: 4500, cwd: home, platform });
  };
  if (acpArgs || command === "codex") {
    const rpc = new StdioRpc(file, acpArgs ?? ["app-server"], { env, cwd: home, jsonrpc: !!acpArgs });
    try {
      const clientInfo = { name: "botkins", title: "Botkins", version: "1.0.0" };
      const info = await rpc.request("initialize", acpArgs ? { protocolVersion: 1, clientCapabilities: {}, clientInfo } : { clientInfo, capabilities: { experimentalApi: true } }, 4500);
      if (acpArgs) return { compatible: info?.protocolVersion === 1 && !!info.agentCapabilities, version: versionOf(info?.agentInfo?.version) };
      const version = versionOf(info?.userAgent) || versionOf((await invoke(["--version"])).stdout);
      return { compatible: !!info?.userAgent && !!version, version };
    } finally {
      rpc.child.kill("SIGKILL");
    }
  }
  const answer = await invoke(["--version"]);
  if (answer.code !== 0) return { broken: true };
  const version = versionOf(answer.stdout || answer.stderr);
  if (!version) return { compatible: false };
  const help = await invoke(command === "opencode" ? ["serve", "--help"] : ["--help"]);
  const text = help.stdout + help.stderr;
  const compatible = command === "claude" ? /--print\b/.test(text) && /--output-format\b/.test(text)
    : command === "pi" ? /--mode\b/.test(text) && /\brpc\b/i.test(text)
    : command === "opencode" && /--hostname\b/.test(text) && /--port\b/.test(text);
  return { version, compatible: help.code === 0 && compatible };
}

export class ProviderCli {
  constructor({ command, id = command, dataDir, env = process.env, home = homedir(), platform = process.platform, override, bundled, ...options }) {
    this.options = { command, dataDir, env, home, platform, ...options };
    this.override = () => override?.() || setting(id.toUpperCase().replaceAll("-", "_") + "_BINARY", env);
    this.bundled = bundled;
    this.preference = dataDir && join(dataDir, "cli-path.json");
  }

  choice() {
    const configured = this.override();
    if (configured) return validatePath(configured);
    if (!this.preference || !existsSync(this.preference)) return null;
    const path = JSON.parse(readFileSync(this.preference, "utf8")).path;
    return path === null ? null : validatePath(path);
  }

  async inspect(entry, search) {
    const { env, home, platform, command } = this.options;
    const { path } = entry;
    const fail = message => ({ ...entry, version: "", state: "broken", message });
    const appCodex = command === "codex" && entry.bundled;
    const unsupported = "This app's Codex helper can't run as a standalone command. Choose a separate Codex CLI or update the app.";
    try {
      const script = entry.bundled && this.options.launcher && /\.[cm]?js$/.test(path);
      if (!(script ? statSync(path).isFile() : runnable(path, platform))) return fail("The command is missing or not executable. Check the path and permissions.");
      const shim = platform === "win32" && npmShim(path);
      const dirs = [dirname(path), ...search.folders];
      const node = !script && (shim || needsNode(path)) ? await findBinary("node", { folders: dirs, platform }) : undefined;
      if (node === null) return fail("This command needs Node.js. Install Node.js or choose a standalone copy.");
      if (shim && !existsSync(shim)) return fail("This Windows shortcut points to a missing package. Repair the package and rescan.");
      const pathEnv = [...(node ? [dirname(node)] : []), ...search.folders].join(search.delimiter);
      const clean = probeEnv(env, home, pathEnv);
      const result = await probe(path, clean, this.options);
      if (result.broken) return fail("The command failed to start. Check its runtime and rescan.");
      const version = result.version || "";
      if (!result.compatible) return { ...entry, version, state: "incompatible", message: appCodex ? unsupported : `This copy does not support the ${command} features Botkins needs.` };
      if (appCodex) {
        // A desktop helper can speak app-server but lack the independent sign-in command.
        const login = await run(path, ["login", "--help"], { env: clean, cwd: home, timeoutMs: 4500 });
        if (login.code !== 0 || !/--device-auth\b/.test(login.stdout + login.stderr)) return { ...entry, version, state: "incompatible", message: unsupported };
      }
      if (script) {
        // A launcher can use the app's Node internally. Never export that launcher to shells.
        const runtime = await findBinary("node", { folders: search.folders, platform });
        const externalNode = platform === "win32" && !/\.exe$/i.test(runtime) ? null : runtime;
        return { ...entry, version, state: "ready", externalNode };
      }
      return { ...entry, version, state: "ready", ...(node && { node }), ...(shim && { script: shim }) };
    } catch (error) {
      if (appCodex) return { ...entry, version: "", state: "incompatible", message: unsupported };
      if (error.code === "BOTKINS_PROVIDER_EXIT" || error.code === -32601) return { ...entry, state: "incompatible", version: "", message: "This copy did not start the provider protocol." };
      return fail(error.code === "ETIMEDOUT" ? "The command did not answer in time." : "The command could not start. Check its runtime and permissions.");
    }
  }

  /**
   * The copies on this computer and the one Botkins uses. With `first`, only as many are checked as it
   * takes to know that one: a turn waits for this, and a stale copy elsewhere can take seconds to not answer.
   */
  async discover(choice, fresh, first = false) {
    const { command, platform } = this.options;
    const search = await providerSearch(command, this.options, fresh);
    const bundled = this.bundled?.();
    const sdkPath = bundled && existsSync(bundled) ? realpathSync(bundled) : null;
    const entries = [
      ...(choice ? [{ path: choice, source: "Selected path" }] : []),
      ...search.files,
      ...(bundled ? [{ path: bundled, source: "Bundled with Botkins", bundled: true }] : []),
    ];
    const unique = new Map();
    for (const entry of entries) {
      if (isAccessShim(entry.path, command, platform)) {
        if (entry.path === choice) throw new Error("Choose the original command, not the shortcut Botkins added.");
        continue;
      }
      const copy = detectBinaryCopy(entry.path);
      const sdk = entry.path === bundled || copy.realPath === sdkPath;
      const owned = entry.bundled || copy.binarySource === "bundled" || sdk;
      const source = owned ? (sdk ? "Bundled with Botkins" : "App bundle")
        : copy.binarySource === "npm" ? "npm" : copy.binarySource === "homebrew" ? "Homebrew" : entry.source;
      const realPath = copy.realPath;
      const info = runnable(realPath, platform) ? statSync(realPath, { throwIfNoEntry: false }) : null;
      const fileId = info?.ino ? `${info.dev}:${info.ino}` : realPath;
      const key = copy.npmPackage ? `${copy.npmPrefix}/${copy.npmPackage}` : fileId;
      const identity = platform === "win32" ? key.toLowerCase() : key;
      const previous = unique.get(identity);
      if (!previous || (previous.path !== choice && !runnable(previous.path, platform) && runnable(entry.path, platform))) {
        unique.set(identity, { path: entry.path, realPath, source, bundled: !!owned });
      } else if (owned) Object.assign(previous, { bundled: true, source });
    }
    // Search roots are bounded. Keep the usual alternatives list short, but don't let a
    // batch of broken installs hide the first usable command farther down the search path.
    const found = [...unique.values()];
    const candidates = [];
    if (first && (choice || !this.options.prefer)) {
      const wanted = choice ? found.filter(item => item.path === choice) : found;
      const checks = [];
      for (let at = 0; at < wanted.length; at++) {
        // Three at a time, and answered in order, so the copy is the one a whole scan would choose.
        for (let ahead = at; ahead < Math.min(at + 3, wanted.length); ahead++) checks[ahead] ??= this.inspect(wanted[ahead], search);
        candidates.push(await checks[at]);
        if (candidates[at].state === "ready") break;
      }
      const selected = candidates.find(item => item.state === "ready") ?? null;
      return { command, selected, explicit: !!choice, candidates, state: selected ? "ready" : candidates[0]?.state ?? "missing", loginPath: search.loginPath, alias: search.alias };
    }
    let next = 0;
    const worker = async () => {
      while (next < candidates.length) {
        const index = next++;
        candidates[index] = await this.inspect(candidates[index], search);
      }
    };
    while (next < found.length) {
      const batch = found.slice(next, next + 12);
      candidates.push(...batch);
      await Promise.all(Array.from({ length: Math.min(batch.length, 3) }, worker));
      if (candidates.some(item => item.state === "ready")) break;
    }
    const fallback = found.slice(next).find(item => item.path === bundled);
    if (fallback) candidates.push(await this.inspect(fallback, search));
    const ready = candidates.filter(item => item.state === "ready");
    const selected = (choice ? ready.find(item => item.path === choice) : this.options.prefer?.(ready) ?? ready[0]) ?? null;
    return { command, selected, explicit: !!choice, candidates, state: selected ? "ready" : candidates[0]?.state ?? "missing", loginPath: search.loginPath, alias: search.alias };
  }

  async scan({ fresh = true } = {}) {
    const choice = this.choice();
    const known = !fresh && this.known(choice);
    if (known) return known;
    if (!fresh && this.pending?.choice === choice) return this.pending.promise;
    const pending = this.pending = { choice, promise: this.discover(choice, fresh) };
    try {
      const result = await pending.promise;
      if (this.pending === pending) this.remember(choice, result);
      return result;
    } finally { if (this.pending === pending) this.pending = null; }
  }

  /** The last answer, while it is recent and the copy it names is unchanged. */
  known(choice) {
    const previous = this.last;
    return previous?.choice === choice && previous.result.selected && previous.until > Date.now() && this.stamp(previous.result) === previous.stamp ? previous.result : null;
  }

  stamp({ selected }) {
    return selected ? [selected.path, selected.node, selected.script].map(fingerprint).join("|") : "";
  }

  remember(choice, result) {
    this.last = { choice, result, stamp: this.stamp(result), until: Date.now() + 30_000 };
  }

  /** The copy to run. It never waits for a whole scan, not even one under way. */
  async locate() {
    const choice = this.choice();
    let result = this.known(choice);
    if (!result) {
      if (this.locating?.choice !== choice) {
        const locating = this.locating = { choice, promise: this.discover(choice, false, true) };
        locating.promise.then(found => { if (this.locating === locating) this.remember(choice, found); }, () => {})
          .finally(() => { if (this.locating === locating) this.locating = null; });
      }
      result = await this.locating.promise;
    }
    if (!result.selected && result.state !== "missing") throw new Error(result.candidates[0].message);
    return result.selected?.path ?? null;
  }

  async requireMissing(name) {
    const { selected, state, candidates } = await this.scan();
    if (this.changing) throw new Error("Wait for the command change to finish.");
    if (selected) throw new Error(name + " is already installed. Using " + selected.path + ".");
    if (state !== "missing") throw new Error(candidates[0].message);
  }

  async select(path, beforeSave = async () => {}) {
    if (this.override()) throw new Error("This computer sets the command path in its environment. Clear that override before choosing a different copy.");
    if (!this.preference) throw new Error("This provider has no settings folder.");
    if (path !== null) validatePath(path);
    const result = await this.discover(path, true);
    if (path && !result.selected) throw new Error(result.candidates[0].message);
    await beforeSave();
    mkdirSync(dirname(this.preference), { recursive: true, mode: 0o700 });
    writeAtomic(this.preference, JSON.stringify({ path }));
    this.pending = this.locating = null;
    this.remember(path, result);
    return result;
  }

  async environment(extra) {
    const env = await cliEnv(extra, this.options.env);
    const selected = this.last?.result.selected;
    if (selected?.bundled) {
      env.DISABLE_AUTOUPDATER = "1";
      env.OPENCODE_DISABLE_AUTOUPDATE = "1";
    }
    const node = selected?.node;
    if (node) env.PATH = dirname(node) + (this.options.platform === "win32" ? ";" : ":") + env.PATH;
    return env;
  }

  async verify(file, cleanEnv, version, node) {
    const launcher = node ? (script, args) => ({ file: node, args: [script, ...args] }) : undefined;
    try {
      const answer = await probe(file, cleanEnv, { ...this.options, launcher });
      return !!answer.compatible && answer.version === version;
    } catch (error) {
      if (node && ["EACCES", "ENOENT", "ENOEXEC", "ETIMEDOUT"].includes(error.code)) return false;
      throw error;
    }
  }
}

/** Owner-only entry point. A client chooses a provider and a scope, never a command or link destination. */
export async function providerCliSetup(workspace, signIns, id, request) {
  const provider = workspace.providers.require(id);
  const resolver = provider.cliResolver;
  const action = request?.action;
  if (!resolver && action === "scan") return null;
  if (!resolver || !["scan", "select", "enable", "disable"].includes(action)) throw new Error("Choose a provider command and an action.");
  const changing = action !== "scan";
  const assertIdle = () => {
    if (signIns.open(id) || workspace.cliUpdates?.jobs.has(id) || workspace.isProviderBusy(id) || provider.isBusy?.() || provider.login || provider.attempts?.size) {
      throw new Error("Finish the active provider work before changing its command.");
    }
  };
  if (changing && resolver.changing) throw new Error("A command change is already in progress.");
  if (changing) resolver.changing = true;
  try {
    if (changing) assertIdle();
    const result = action === "select" ? await resolver.select(request.path, async () => {
      assertIdle();
      await provider.stop();
    }) : await resolver.scan();
    const { loginPath, alias, ...scan } = result;
    if (action === "select") {
      workspace.cliUpdates?.byProvider.delete(id);
      await workspace.providerChanged(id);
    }
    const access = await cliAccess({
      ...resolver.options, selected: scan.selected, loginPath, alias,
      verify: (file, clean, node) => resolver.verify(file, clean, scan.selected.version, node),
    }, action === "select" ? { action: "scan" } : request);
    const describe = ({ path, version, source, state, message }) => ({ path, version, source, state, ...(message && { message }) });
    return { ...scan, candidates: scan.candidates.map(describe), selected: scan.selected && describe(scan.selected), access };
  } finally { if (changing) resolver.changing = false; }
}
