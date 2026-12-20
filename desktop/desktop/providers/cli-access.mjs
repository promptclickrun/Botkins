// Lets terminals outside Botkins run a provider's command-line tool, by adding a small shim
// that starts the command Botkins already selected. Nothing is installed twice: the shim only
// points at that command. Botkins never edits shell profiles, the Windows registry or PATH,
// never overwrites or shadows another command, and never asks for administrator rights.
//
// Scopes:
// - user: `<command>` (POSIX) or `<command>.cmd` (Windows) in a folder inside home that is
//   already on the login PATH (~/.local/bin or ~/bin).
// - system: /usr/local/bin on Linux and macOS, only when Botkins already runs as root and every
//   folder from the root down to the command (and its node) is root-owned and not writable by
//   group or others. Never on Windows.
//
// Each shim starts with a marker line, so Botkins removes only the files it wrote.
// `dataDir` is accepted for the host interface but not used: shims identify themselves.
import { createHash, randomUUID } from "node:crypto";
import { constants, readFileSync, statSync } from "node:fs";
import { access, chmod, link, lstat, mkdir, readFile, realpath, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve as resolvePath } from "node:path";

const COMMAND = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const MAX_SHIM = 4096;
// PATH of apps opened from the desktop, when it differs from the login shell. macOS launchd
// gives Dock and Finder apps this PATH; systemd user sessions on Linux default to the second.
const GUI_PATH = {
  darwin: "/usr/bin:/bin:/usr/sbin:/sbin",
  linux: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
};
// Variables an external shell would have. Botkins-only ones (ELECTRON_RUN_AS_NODE,
// NODE_OPTIONS, its own PATH) never reach the verification.
const KEEP_ENV = {
  posix: ["USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "LC_CTYPE", "TMPDIR"],
  win32: ["SystemRoot", "SystemDrive", "windir", "ComSpec", "PATHEXT", "USERPROFILE", "APPDATA", "LOCALAPPDATA",
    "TEMP", "TMP", "HOMEDRIVE", "HOMEPATH", "USERNAME", "ProgramFiles", "ProgramData"],
};

const locks = new Map();

/** Fail a request with a code the host can map to plain words. */
function refuse(code, message) {
  return Object.assign(new Error(message), { code });
}

/**
 * Scans or changes terminal access to the selected command. Returns one entry per scope for a
 * scan and after every change. A change needs `{action:"enable"|"disable", scope, revision,
 * confirmed:true}`; the revision must match a fresh scan. `available` means the switch can be
 * changed now. `internals` is for tests only: `{systemDir, uid, rootUid, stopAt, guiPath}`.
 */
export async function cliAccess(input, request = { action: "scan" }, internals = {}) {
  const ctx = context(input, internals);
  const action = request?.action;
  if (action === "scan") return publish(await scan(ctx));
  if (action !== "enable" && action !== "disable") throw refuse("invalid", "Unknown action.");
  const scope = request.scope;
  const revision = request.revision;
  if (request.confirmed !== true) throw refuse("unconfirmed", "Confirm the change first.");
  if (scope !== "user" && scope !== "system") throw refuse("invalid", "Unknown scope.");
  if (typeof revision !== "string" || !revision) throw refuse("invalid", "Missing revision.");
  return exclusive(ctx.command, async () => {
    const entry = (await scan(ctx)).find((e) => e.scope === scope);
    if (entry.revision !== revision) throw refuse("stale", "This changed. Check again.");
    if (action === "enable") {
      if (entry.enabled) return publish(await scan(ctx));
      if (!entry.canEnable) throw refuse("unavailable", entry.message);
      await enable(ctx, entry);
    } else {
      if (!entry.enabled) return publish(await scan(ctx));
      if (!entry.canDisable) throw refuse("unavailable", entry.message);
      await remove(entry.path, entry.content);
    }
    return publish(await scan(ctx));
  });
}

function context(input, internals) {
  const { command, selected, home, platform, env = {}, loginPath, verify } = input ?? {};
  if (typeof command !== "string" || !COMMAND.test(command)) throw refuse("invalid", "Unknown command.");
  if (typeof home !== "string" || !isAbsolute(home)) throw refuse("invalid", "Unknown home folder.");
  if (!["linux", "darwin", "win32"].includes(platform)) throw refuse("invalid", "Unsupported platform.");
  if (typeof verify !== "function") throw refuse("invalid", "Missing verification.");
  const windows = platform === "win32";
  const delimiter = windows ? ";" : ":";
  const shellPath = typeof loginPath === "string" ? loginPath : "";
  const base = {};
  for (const key of KEEP_ENV[windows ? "win32" : "posix"]) if (typeof env[key] === "string") base[key] = env[key];
  if (windows) base.USERPROFILE ??= home;
  else base.HOME = home;
  const uid = internals.uid ?? process.getuid?.() ?? -1;
  return {
    command, selected, home, platform, windows, delimiter, verify, uid, alias: input.alias,
    rootUid: internals.rootUid ?? 0,
    stopAt: internals.stopAt ?? null,
    systemDir: windows ? null : (internals.systemDir ?? "/usr/local/bin"),
    file: windows ? `${command}.cmd` : command,
    pathext: (env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";").filter(ext => /^\.[a-z0-9]+$/i.test(ext)).slice(0, 24),
    shellEnv: { ...base, PATH: shellPath },
    guiEnv: { ...base, PATH: internals.guiPath ?? GUI_PATH[platform] ?? shellPath },
  };
}

function exclusive(key, run) {
  const next = (locks.get(key) ?? Promise.resolve()).then(run, run);
  const settled = next.catch(() => {});
  locks.set(key, settled);
  settled.then(() => locks.get(key) === settled && locks.delete(key));
  return next;
}

/** Only the fields the interface promises; internal state never leaves this module. */
function publish(entries) {
  return entries.map(({ scope, path, enabled, available, message, revision }) =>
    ({ scope, path, enabled, available, message, revision }));
}

async function scan(ctx) {
  const target = await checkSelected(ctx);
  const resolved = await resolveCommand(ctx, ctx.shellEnv.PATH);
  ctx.gui = await resolveCommand(ctx, ctx.guiEnv.PATH);
  const entries = [await userEntry(ctx, target, resolved), await systemEntry(ctx, target, resolved)];
  return entries.map((e) => ({ ...e, available: e.enabled ? e.canDisable : e.canEnable, revision: revisionOf(ctx, e, resolved) }));
}

// ---- The selected command --------------------------------------------------------------------

/** Rechecks the host's selection on disk. Returns `{ok, message, path, realPath, node}`. */
async function checkSelected(ctx) {
  const s = ctx.selected;
  const no = (message) => ({ ok: false, message });
  if (!s) return no("Choose a working command first.");
  if (s.state !== "ready" || typeof s.path !== "string" || !isAbsolute(s.path) || typeof s.realPath !== "string"
    || !isAbsolute(s.realPath)) return no("Choose a working command first.");
  const runtime = s.externalNode ?? s.node;
  const needsNode = "This copy needs a compatible Node.js outside Botkins. Choose a standalone copy or install Node.js and check again.";
  if (s.externalNode === null) return no(needsNode);
  if (runtime !== undefined && (typeof runtime !== "string" || !isAbsolute(runtime))) return no("Choose a working command first.");
  const real = await realpath(s.path).catch(() => null);
  if (!real || real !== s.realPath) return no("The command changed. Check again.");
  if (!(await runnable(ctx, real, !runtime))) return no(`${s.path} can't run.`);
  const node = runtime ? await realpath(runtime).catch(() => null) : null;
  if (runtime && !(node && (await runnable(ctx, node, true)))) return no(`${runtime} can't run.`);
  // Botkins can launch a bundled script with Electron. A shortcut has no such runtime.
  if (s.externalNode && ctx.verifiedNode !== node) {
    if (!(await ctx.verify(s.path, { ...ctx.shellEnv }, node))) return no(needsNode);
    ctx.verifiedNode = node;
  }
  if (ctx.windows && !node && !/\.(exe|cmd|bat)$/i.test(s.path)) return no("Windows can't start this command from a terminal.");
  if (s.script && !(await runnable(ctx, s.script, false))) return no("The package changed. Check again.");
  // Windows npm launchers are batch, not JavaScript. Pin the script that passed the probe.
  const files = await Promise.all([s.path, s.script, node].filter(Boolean).map(file => stat(file)));
  const fingerprint = files.map(info => [info.dev, info.ino, info.mode, info.size, info.mtimeMs]);
  return { ok: true, path: s.script || s.path, realPath: real, node, fingerprint };
}

async function runnable(ctx, file, executable) {
  try {
    if (!(await stat(file)).isFile()) return false;
    await access(file, executable && !ctx.windows ? constants.X_OK : constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

// ---- Shims -----------------------------------------------------------------------------------

function header(ctx, body) {
  const mark = `Botkins command access: ${ctx.command} ${createHash("sha256").update(body).digest("hex")}`;
  return ctx.windows ? `@echo off\r\nrem ${mark}\r\n` : `#!/bin/sh\n# ${mark}\n`;
}

function owns(ctx, content) {
  const body = content.slice(content.indexOf("\n", content.indexOf("\n") + 1) + 1);
  return !!body && content === header(ctx, body) + body;
}

// A shortcut is an output of setup, not another candidate or an update target.
export function isAccessShim(file, command, platform) {
  try {
    const info = statSync(file);
    return info.isFile() && info.size <= MAX_SHIM && owns({ command, windows: platform === "win32" }, readFileSync(file, "utf8"));
  } catch (error) {
    if (["ENOENT", "ENOTDIR", "EACCES", "EPERM", "ELOOP"].includes(error.code)) return false;
    throw error;
  }
}

/** The shim's text for `program` (and `node`, when the command is a script for it), or null. */
function shimText(ctx, program, node) {
  const parts = node ? [node, program] : [program];
  if (parts.some((p) => /[\0-\x1f\x7f]/.test(p))) return null;
  if (ctx.windows && parts.some((p) => /["%!^&|<>]/.test(p))) return null;
  const quote = (p) => `'${p.replaceAll("'", `'\\''`)}'`;
  const body = ctx.windows ? `${parts.map((p) => `"${p}"`).join(" ")} %*\r\n` : `exec ${parts.map(quote).join(" ")} "$@"\n`;
  const text = header(ctx, body) + body;
  return Buffer.byteLength(text) <= MAX_SHIM ? text : null;
}

/** The current file at `path`: `{kind:"none"|"ours"|"other", content, stat}`. */
async function inspect(ctx, path) {
  const info = await lstat(path).catch((e) => (e.code === "ENOENT" ? null : e));
  if (info === null) return { kind: "none" };
  if (info instanceof Error) return { kind: "other" };
  const fingerprint = { mode: info.mode, uid: info.uid, size: info.size, ino: info.ino, mtimeMs: info.mtimeMs };
  if (!info.isFile() || info.size > MAX_SHIM) return { kind: "other", stat: fingerprint };
  const content = await readFile(path, "utf8").catch(() => "");
  return { kind: owns(ctx, content) ? "ours" : "other", content, stat: fingerprint };
}

/** Removes `path` only if it still holds exactly `content`. */
async function remove(path, content) {
  const now = (await lstat(path)).isFile() && await readFile(path, "utf8");
  if (now !== content) throw refuse("stale", "This changed. Check again.");
  await unlink(path);
}

async function enable(ctx, entry) {
  const dir = dirname(entry.path);
  // A user folder on PATH that doesn't exist yet is created, and removed again on failure.
  const created = entry.scope === "user" ? await mkdir(dir, { recursive: true, mode: 0o755 }) : undefined;
  let wrote = false;
  const staging = join(dir, `.botkins-${randomUUID()}`);
  try {
    // Publish a complete file without replacing a command that appeared after the scan.
    try {
      await writeFile(staging, entry.shim, { flag: "wx", mode: 0o600 });
      if (!ctx.windows) await chmod(staging, entry.scope === "system" ? 0o755 : 0o700);
      await link(staging, entry.path);
      wrote = true;
    } finally { await unlink(staging).catch(e => { if (e.code !== "ENOENT") throw e; }); }
    await checkStartup(ctx, entry.path);
  } catch (error) {
    if (wrote) await remove(entry.path, entry.shim).catch(e => { if (e.code !== "ENOENT") throw new Error(`Couldn't undo the change at ${entry.path}. Check the shortcut.`, { cause: e }); });
    if (created) for (let p = dir; inside(created, p); p = dirname(p)) await rmdir(p).catch(e => { if (!["ENOENT", "ENOTEMPTY"].includes(e.code)) throw e; });
    throw error;
  }
}

/** Resolves the command like a fresh terminal (and a desktop app) would, then starts it. */
async function checkStartup(ctx, shim) {
  const found = await resolveCommand(ctx, ctx.shellEnv.PATH);
  if (!found || !same(ctx, found, shim)) throw refuse("failed", `Terminals would run ${found ?? "nothing"} instead.`);
  if (!(await ctx.verify(ctx.windows ? shim : ctx.command, { ...ctx.shellEnv }))) throw refuse("failed", `${ctx.command} didn't start from a terminal.`);
  const gui = await resolveCommand(ctx, ctx.guiEnv.PATH);
  if (gui && !same(ctx, gui, shim)) throw refuse("failed", `Desktop apps would run ${gui} instead.`);
  // A GUI that does not search the shortcut directory can still use its absolute path.
  if (!(await ctx.verify(gui && !ctx.windows ? ctx.command : shim, { ...ctx.guiEnv }))) throw refuse("failed", `${ctx.command} didn't start for desktop apps.`);
}

// ---- Command resolution ----------------------------------------------------------------------

function pathDirs(ctx, value) {
  return (value ?? "").split(ctx.delimiter).slice(0, 128).filter((d) => d && isAbsolute(d)).map((d) => resolvePath(d));
}

/** The file a clean shell would start for the command on `pathValue`, or null. */
async function resolveCommand(ctx, pathValue) {
  const names = ctx.windows ? ctx.pathext.map((ext) => ctx.command + ext.toLowerCase()) : [ctx.command];
  for (const dir of pathDirs(ctx, pathValue)) {
    for (const name of names) {
      const file = join(dir, name);
      if (await runnable(ctx, file, true)) return file;
    }
  }
  return null;
}

function same(ctx, a, b) {
  return ctx.windows ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function inside(parent, child) {
  const rel = relative(parent, child);
  return rel === "" || (!!rel && !rel.startsWith("..") && !isAbsolute(rel));
}

// ---- Scopes ----------------------------------------------------------------------------------

function guiNote(ctx, scope) {
  if (ctx.platform === "darwin") return " Use the full path in apps opened from the Dock or Finder.";
  if (ctx.platform === "linux" && scope === "user") return " Sign out and back in. If desktop apps still can't find it, use the full path.";
  return " Restart desktop apps to pick up the change.";
}

/** Shared state checks for a scope folder; fills enabled/canEnable/canDisable/message. */
async function entryFor(ctx, scope, path, target, resolved, problem) {
  const here = await inspect(ctx, path);
  const base = { scope, path, enabled: false, canEnable: false, canDisable: false, stat: here.stat, content: here.content, fingerprint: target.fingerprint };
  if (here.kind === "ours") {
    const shim = target.ok ? shimText(ctx, scope === "system" ? target.realPath : target.path, target.node) : null;
    const message = problem?.disable
      ?? (!target.ok ? "The shortcut is on, but its command is unavailable. Turn it off before choosing another copy."
        : !resolved || !same(ctx, resolved, path) ? `On, but terminals run ${resolved ?? "nothing"} first.`
        : shim && here.content !== shim ? "On, but it starts an older command. Turn it off and on again to update."
          : `On. Terminals run ${ctx.command} from ${path}.${guiNote(ctx, scope)}`);
    return { ...base, enabled: true, canDisable: !problem?.disable, message };
  }
  if (problem?.enable) return { ...base, message: problem.enable };
  if (!target.ok) return { ...base, message: target.message };
  if (ctx.alias) return { ...base, message: `Your login shell already has an alias for ${ctx.command}. Botkins won't replace it.` };
  if ([ctx.shellEnv.PATH, ctx.guiEnv.PATH].some(value => value.split(ctx.delimiter).length > 128)) return { ...base, message: "Too many search folders to check for conflicts. No shortcut added." };
  if (ctx.gui && !resolved) return { ...base, message: `Desktop apps already run ${ctx.gui}. Botkins won't hide it.` };
  if (here.kind === "other") return { ...base, message: `Another ${ctx.command} is already at ${path}. Botkins won't replace it.` };
  if (resolved) {
    const same = (await realpath(resolved).catch(() => null)) === target.realPath;
    return { ...base, message: same ? `Terminals already run this command from ${resolved}.` : `Terminals already run ${resolved}. Botkins won't hide it.` };
  }
  const shim = shimText(ctx, scope === "system" ? target.realPath : target.path, target.node);
  if (!shim) return { ...base, message: "This command's folder has characters a shim can't use." };
  return { ...base, canEnable: true, shim, message: `Off. Turning it on adds ${path}. Open a new terminal if it isn't found.${guiNote(ctx, scope)}` };
}

async function userEntry(ctx, target, resolved) {
  const candidates = [join(ctx.home, ".local", "bin"), join(ctx.home, "bin")];
  if (ctx.windows) candidates.push(join(ctx.home, "AppData", "Roaming", "npm"), join(ctx.home, "AppData", "Local", "Microsoft", "WinGet", "Links"));
  const onPath = pathDirs(ctx, ctx.shellEnv.PATH);
  // A shim we wrote earlier wins, wherever it is, so it can always be turned off.
  for (const dir of candidates) {
    const path = join(dir, ctx.file);
    if ((await inspect(ctx, path)).kind === "ours") return entryFor(ctx, "user", path, target, resolved, await userFolderProblem(ctx, dir));
  }
  const dir = candidates.find(c => onPath.some(d => same(ctx, c, d)));
  if (!dir && resolved) return entryFor(ctx, "user", join(candidates[0], ctx.file), target, resolved);
  if (!dir) {
    const shown = ctx.windows ? candidates[0] : "~/.local/bin";
    const how = ctx.windows ? "your user Path in Environment Variables" : "PATH in your shell profile";
    return entryFor(ctx, "user", join(candidates[0], ctx.file), target, resolved, {
      enable: `Add ${shown} to ${how}, then open a new terminal. Botkins doesn't change ${ctx.windows ? "the registry" : "shell profiles"}.`,
    });
  }
  return entryFor(ctx, "user", join(dir, ctx.file), target, resolved, await userFolderProblem(ctx, dir));
}

/** Refuses user folders outside home, or ones another account can write to. */
async function userFolderProblem(ctx, dir) {
  const realHome = await realpath(ctx.home).catch(() => ctx.home);
  let existing = dir;
  while (existing !== dirname(existing) && !(await lstat(existing).catch(() => null))) existing = dirname(existing);
  const real = await realpath(existing).catch(() => null);
  const refuseFolder = message => ({ enable: message, disable: message });
  if (!real || !inside(realHome, real)) return refuseFolder(`${dir} is outside your home folder.`);
  const home = resolvePath(ctx.home);
  for (let p = existing; ; p = dirname(p)) {
    if (!inside(home, p) || p === dirname(p)) return refuseFolder("Choose a folder inside your home folder.");
    const info = await lstat(p);
    if (info.isSymbolicLink() || !info.isDirectory() || (!ctx.windows && (info.uid !== ctx.uid || info.mode & 0o022))) return refuseFolder(`${dir} isn't a private command folder.`);
    if (same(ctx, p, home)) return null;
  }
}

async function systemEntry(ctx, target, resolved) {
  if (ctx.windows) {
    return {
      scope: "system", path: "", enabled: false, canEnable: false, canDisable: false,
      message: "Windows has no safe shared command folder. Turn it on for you instead.",
    };
  }
  const path = join(resolvePath(ctx.systemDir), ctx.file);
  const problem = ctx.uid !== ctx.rootUid
    ? {
        enable: "Needs administrator rights. Botkins doesn't ask for them.",
        disable: "On for all users. Removing it needs administrator rights, and Botkins doesn't ask for them.",
      }
    : await systemProblem(ctx, target);
  return entryFor(ctx, "system", path, target, resolved, problem);
}

/** Every folder from the root to the system folder, the command and its node must be root's alone. */
async function systemProblem(ctx, target) {
  const dir = resolvePath(ctx.systemDir);
  if (!(await lstat(dir).catch(() => null))) return { enable: `${dir} doesn't exist.` };
  if (!(await trusted(ctx, dir))) return { enable: `${dir} can be changed by other accounts.`, disable: `Check the permissions on ${dir}.` };
  if (!pathDirs(ctx, ctx.shellEnv.PATH).some(d => same(ctx, d, dir))) return { enable: `${dir} isn't on the terminal PATH.` };
  try {
    await access(dir, constants.W_OK);
  } catch {
    return { enable: `Botkins can't write to ${dir}.` };
  }
  if (!target.ok) return null;
  for (const file of [target.realPath, target.node].filter(Boolean)) {
    if (!(await trusted(ctx, file))) return { enable: `${file} can be changed by other accounts, so it can't be shared with all users.` };
    if ((file === target.node || !target.node) && !((await stat(file)).mode & 0o001)) return { enable: `${file} cannot run for all accounts.` };
  }
  return null;
}

async function trusted(ctx, file) {
  for (let p = file; ; p = dirname(p)) {
    const info = await lstat(p).catch(() => null);
    if (!info || info.isSymbolicLink() || info.uid !== ctx.rootUid || info.mode & 0o022 || !(info.mode & (info.isDirectory() ? 0o001 : 0o004))) return false;
    if (p === dirname(p) || (ctx.stopAt && p === resolvePath(ctx.stopAt))) return true;
  }
}

function revisionOf(ctx, entry, resolved) {
  const s = ctx.selected;
  const state = {
    v: 1, command: ctx.command, platform: ctx.platform, scope: entry.scope, path: entry.path, enabled: entry.enabled,
    canEnable: entry.canEnable, canDisable: entry.canDisable, message: entry.message, resolved,
    selected: s ? { path: s.path, realPath: s.realPath, version: s.version, node: s.node ?? null } : null,
    stat: entry.stat ?? null, target: entry.fingerprint ?? null, content: entry.content ?? null, shim: entry.shim ?? null,
  };
  return createHash("sha256").update(JSON.stringify(state)).digest("hex").slice(0, 32);
}
