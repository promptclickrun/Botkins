// Finding and running the command-line tools some model providers are built on (Codex, Claude
// Code, OpenCode and the ACP agents), and talking to one over its standard input and output.
import { execFile } from "node:child_process";
import { spawnAgent as spawn } from "../agent-work.mjs";
import { accessSync, constants, statSync, readFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { readProvider } from "./lines.mjs";

const windows = process.platform === "win32";

/** Where command-line tools are usually installed, for an app that was not started from a shell. */
export function usualFolders(home = homedir(), env = process.env, platform = process.platform, systemDirs) {
  const folders = platform === "win32"
    ? [
        join(env.APPDATA ?? join(home, "AppData", "Roaming"), "npm"),
        join(env.LOCALAPPDATA ?? join(home, "AppData", "Local"), "Programs"),
        join(home, "scoop", "shims"),
        join(home, "AppData", "Local", "Microsoft", "WinGet", "Links"),
        join(home, "AppData", "Local", "pnpm"),
        ...(systemDirs ?? [join(env.ProgramFiles || "C:\\Program Files", "nodejs"), join(env.ProgramData || "C:\\ProgramData", "chocolatey", "bin")]),
        join(home, ".local", "bin"),
        join(home, ".bun", "bin"),
        join(home, ".volta", "bin"),
        join(home, "AppData", "Local", "Volta", "bin"),
        join(home, ".opencode", "bin"),
      ]
    : [
        join(home, ".local", "bin"),
        join(home, "bin"),
        ...(systemDirs ?? ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/snap/bin", "/home/linuxbrew/.linuxbrew/bin"]),
        join(home, ".npm-global", "bin"),
        join(home, ".bun", "bin"),
        join(home, ".cargo", "bin"),
        join(home, ".volta", "bin"),
        join(home, ".asdf", "shims"),
        join(home, ".local", "share", "mise", "shims"),
        join(home, ".yarn", "bin"),
        join(home, ".opencode", "bin"),
        join(home, ".claude", "local"),
        join(home, ".codex", "bin"),
        join(home, ".kiro", "bin"),
        join(home, ".antigravity", "bin"),
        join(home, "Library", "pnpm"),
        join(home, ".local", "share", "pnpm"),
      ];
  return folders;
}

let shellPath, readingShell;
/**
 * The PATH of the person's login shell. An app opened from the Dock or Finder starts with a
 * short system PATH, so tools installed with a version manager are only found this way.
 */
export function loginShell(refresh = false) {
  if (readingShell) return readingShell;
  if (!refresh && shellPath) return shellPath;
  readingShell = new Promise((resolve) => {
    if (windows) {
      // A service's inherited Path can predate installation. Read the persisted paths without
      // starting a profile, importing modules or changing the registry.
      const shell = join(process.env.SystemRoot || "C:\\Windows", "System32/WindowsPowerShell/v1.0/powershell.exe");
      const command = `[Console]::OutputEncoding = [Text.UTF8Encoding]::new(); [Console]::Write([Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [Environment]::GetEnvironmentVariable('Path','User'))`;
      return execFile(shell, ["-NoProfile", "-NonInteractive", "-Command", command], { timeout: 4000, windowsHide: true, maxBuffer: 131072 },
        (error, output) => resolve({ path: error ? "" : output.trim(), aliases: "" }));
    }
    const shell = process.env.SHELL || userInfo().shell;
    if (!shell || !isAbsolute(shell)) return resolve({ path: "", aliases: "" });
    const mark = "__BOTKINS_PATH__";
    const child = execFile(
      shell,
      ["-ilc", 'printf "%s%s%s" "' + mark + '" "$PATH" "' + mark + '"; alias'],
      { cwd: homedir(), timeout: 4000, killSignal: "SIGKILL", encoding: "utf8", maxBuffer: 128 * 1024,
        env: { HOME: homedir(), USER: process.env.USER, LOGNAME: process.env.LOGNAME, SHELL: shell, TERM: "dumb", PATH: "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin" } },
      (_error, stdout) => {
        const [, path = "", aliases = ""] = String(stdout ?? "").split(mark);
        const commands = [];
        for (const line of aliases.split("\n")) {
          const match = /^(?:alias )?([\w.-]+)=(.*)$/.exec(line);
          if (!match) continue;
          // Keep simple command names or absolute paths only. A compound alias is a conflict,
          // never shell text to evaluate or retain as part of a candidate.
          const value = match[2].replace(/^(['"])(.*)\1$/, "$2");
          commands.push(match[1] + "=" + (/^(?:[\w.-]+|\/[\w .+/@-]+)$/.test(value) ? value : ""));
        }
        resolve({ path, aliases: commands.join("\n") });
      },
    );
    child.stdin?.end();
  }).then(result => { readingShell = null; return shellPath = result; });
  return readingShell;
}

/** The folders to look in for a tool: the app's own PATH, the login shell's, then the usual places. */
export async function searchPath(env = process.env) {
  const parts = [env.PATH ?? env.Path ?? "", (await loginShell()).path, ...usualFolders(env.HOME || env.USERPROFILE || homedir(), env)];
  return [...new Set(parts.flatMap((p) => p.split(delimiter)).filter(isAbsolute))].join(delimiter);
}

export function runnable(file, platform = process.platform) {
  try {
    if (!statSync(file).isFile()) return false;
    if (platform !== "win32") accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function binaryNames(name, platform = process.platform) {
  return platform === "win32" ? [name + ".exe", name + ".cmd", name + ".bat"] : [name];
}

export async function findBinary(name, { override, env, folders, platform = process.platform } = {}) {
  if (override) return runnable(override, platform) ? override : null;
  for (const folder of folders ?? (await searchPath(env)).split(delimiter))
    for (const n of binaryNames(name, platform)) {
      const file = join(folder, n);
      if (runnable(file, platform)) return file;
    }
  return null;
}

/** npm's Windows shims target a script beside the shim. Never evaluate batch text as a command. */
export function npmShim(file) {
  if (!/\.(cmd|bat|ps1)$/i.test(file) || !runnable(file, "win32") || statSync(file).size > 32768) return null;
  const text = readFileSync(file, "utf8");
  const entry = /(?:%~dp0|%dp0%|\$basedir)[\\/]?(node_modules[\\/](?:@[\w.-]+[\\/])?[\w.-]+[\\/][\w./\\-]+\.[cm]?js)\b/i.exec(text)?.[1];
  if (!entry || entry.split(/[/\\]/).includes("..")) return null;
  return join(dirname(file), ...entry.split(/[/\\]/));
}

export function cliLaunch(file, args, env, platform = process.platform) {
  if (platform !== "win32" || !/\.(cmd|bat|ps1)$/i.test(file)) return { file, args };
  const target = npmShim(file);
  if (target) {
    const node = [dirname(file), ...(env?.PATH ?? env?.Path ?? "").split(";")].filter(isAbsolute).map(dir => join(dir, "node.exe")).find(path => runnable(path, platform));
    if (!node) throw new Error("This command needs Node.js. Install Node.js and rescan.");
    return { file: node, args: [target, ...args] };
  }
  // cmd.exe treats metacharacters as syntax even in some quoted strings. Don't interpolate them.
  if (/\.ps1$/i.test(file) || [file, ...args].some(value => /[\r\n"%&|<>^!]/.test(value))) throw new Error("Choose the program's executable instead of this Windows script.");
  return { file: join(process.env.SystemRoot || "C:\\Windows", "System32", "cmd.exe"), args: ["/d", "/s", "/c", `"${[file, ...args].map(value => `"${value}"`).join(" ")}"`], windowsVerbatimArguments: true };
}

/** The environment a tool runs in: the app's own, with the full search path, minus what would confuse a child. */
export async function cliEnv(extra = {}, base = process.env) {
  const env = { ...base, PATH: await searchPath(base), ...extra };
  if (windows) delete env.Path;
  // An Electron app started by the child would otherwise run as plain Node and exit.
  delete env.ELECTRON_RUN_AS_NODE;
  // Never leak the host keystore configuration to spawned harness or tool child processes.
  delete env.BOTKINS_KEY_FILE;
  delete env.BOTKINS_KEY_SOURCE;
  for (const [key, value] of Object.entries(env)) if (value === undefined) delete env[key];
  return env;
}

/** Runs a tool to the end. Resolves { code, stdout, stderr }; rejects when it can't start or runs too long. */
export function run(file, args = [], { timeoutMs = 20000, env, cwd, input, platform } = {}) {
  return new Promise((resolve, reject) => {
    const start = cliLaunch(file, args, env, platform);
    const child = spawn(start.file, start.args, { env, cwd, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, windowsVerbatimArguments: start.windowsVerbatimArguments });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(Object.assign(new Error(file + " took too long to answer."), { code: "ETIMEDOUT" }));
    }, timeoutMs);
    child.stdout.on("data", (chunk) => (stdout = (stdout + chunk).slice(-2_000_000)));
    child.stderr.on("data", (chunk) => (stderr = (stderr + chunk).slice(-200_000)));
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(input ?? "");
  });
}

/** "1.2.3" out of a version line such as "codex-cli 1.2.3" or "2.1.325 (Claude Code)". */
export function versionOf(text) {
  return /\d+\.\d+\.\d+(?:[-+][\w.]+)?/.exec(String(text ?? ""))?.[0] ?? "";
}

/**
 * A JSON-RPC peer on a child process's standard input and output, one message per line. Both
 * sides send requests: `request` asks the child, `onRequest` answers what the child asks.
 */
export class StdioRpc {
  /**
   * @param options.jsonrpc  Add `"jsonrpc": "2.0"` to each message (ACP wants it; Codex's app-server leaves it out).
   * @param options.onStderr Called with each chunk the child writes to its error output.
   */
  constructor(file, args, { env, cwd, jsonrpc = false, onStderr } = {}) {
    this.jsonrpc = jsonrpc;
    this.next = 1;
    this.pending = new Map();
    this.notifications = new Set();
    this.requests = null;
    this.stderr = "";
    const start = cliLaunch(file, args, env);
    this.child = spawn(start.file, start.args, { env, cwd, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, windowsVerbatimArguments: start.windowsVerbatimArguments });
    this.exited = new Promise((resolve) => {
      const done = (error) => {
        if (this.closed) return;
        this.closed = true;
        const reason = error ?? new Error(this.stderr.trim().split("\n").slice(-3).join("\n") || "The model provider's process stopped.");
        if (!error) reason.code = "BOTKINS_PROVIDER_EXIT";
        for (const { reject, timer } of this.pending.values()) {
          clearTimeout(timer);
          reject(reason);
        }
        this.pending.clear();
        resolve(reason);
      };
      this.child.on("error", done);
      const drained = readProvider(this.child, line => this.receive(line)).catch(done);
      this.child.on("close", () => drained.then(() => done()));
    });
    this.child.stdin.on("error", () => {});
    this.child.stderr.on("data", (chunk) => {
      this.stderr = (this.stderr + chunk).slice(-8000);
      onStderr?.(String(chunk));
    });
  }
  write(message) {
    if (this.closed) throw new Error("The model provider's process has stopped.");
    this.child.stdin.write(JSON.stringify(this.jsonrpc ? { jsonrpc: "2.0", ...message } : message) + "\n");
  }
  receive(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return; // A tool may print a plain line before it starts talking.
    }
    if (!message || typeof message !== "object") return;
    if (message.method && message.id != null) return void this.answer(message);
    if (message.method) {
      for (const handler of this.notifications) {
        try {
          handler(message.method, message.params ?? {});
        } catch (error) {
          console.error("Provider notification:", error.message);
        }
      }
      return;
    }
    const waiting = this.pending.get(message.id);
    if (!waiting) return;
    this.pending.delete(message.id);
    clearTimeout(waiting.timer);
    if (message.error) waiting.reject(Object.assign(new Error(message.error.message || "The model provider refused the request."), { code: message.error.code, data: message.error.data }));
    else waiting.resolve(message.result);
  }
  async answer({ id, method, params }) {
    try {
      if (!this.requests) throw Object.assign(new Error("Unsupported request: " + method), { code: -32601 });
      const result = await this.requests(method, params ?? {});
      if (!this.closed) this.write({ id, result: result ?? {} });
    } catch (error) {
      if (!this.closed) this.write({ id, error: { code: error.code ?? -32000, message: error.message } });
    }
  }
  /** Asks the child and resolves with its result. */
  request(method, params, timeoutMs = 60000) {
    return new Promise((resolve, reject) => {
      const id = this.next++;
      const timer = timeoutMs > 0 ? setTimeout(() => this.pending.delete(id) && reject(Object.assign(new Error("The model provider didn't answer in time (" + method + ")."), {code:"ETIMEDOUT"})), timeoutMs) : null;
      timer?.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.write({ id, method, ...(params !== undefined && { params }) });
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(error);
      }
    });
  }
  notify(method, params) {
    this.write({ method, ...(params !== undefined && { params }) });
  }
  /** Subscribes to the child's notifications. Returns an unsubscribe function. */
  onNotification(handler) {
    this.notifications.add(handler);
    return () => this.notifications.delete(handler);
  }
  /** Sets the one function that answers the child's own requests: async (method, params) => result. */
  onRequest(handler) {
    this.requests = handler;
  }
  async close() {
    if (this.closed) return;
    this.child.stdin.end();
    const timer = setTimeout(() => this.child.kill(), 1500);
    await this.exited;
    clearTimeout(timer);
  }
}
