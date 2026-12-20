// Provider discovery is more expensive than building an environment for a child. Only setup and
// provider lookup enumerate version managers or ask package managers about their global prefixes.
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { opendir } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { binaryNames, loginShell, run, runnable, usualFolders } from "./cli.mjs";

const safePath = path => typeof path === "string" && isAbsolute(path) && path.length <= 4096 && !/[\x00-\x1f\x7f]/.test(path);

// Don't send provider tokens, the host's socket or the environment of a running bot to a probe.
export function probeEnv(env, home, path) {
  const result = { HOME: home, PATH: path, NO_COLOR: "1", TERM: "dumb", PI_SKIP_VERSION_CHECK: "1", PI_OFFLINE: "1", DISABLE_AUTOUPDATER: "1", OPENCODE_DISABLE_AUTOUPDATE: "1", COREPACK_ENABLE_NETWORK: "0" };
  for (const key of ["APPDATA", "LOCALAPPDATA", "SystemRoot", "SYSTEMROOT", "USERPROFILE", "ProgramFiles", "TEMP", "TMP", "TMPDIR", "LANG", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "VOLTA_HOME", "PNPM_HOME", "NVM_DIR", "NPM_CONFIG_USERCONFIG", "npm_config_userconfig", "NPM_CONFIG_PREFIX", "npm_config_prefix"]) {
    if (env[key]) result[key] = env[key];
  }
  return result;
}

async function versions(dir, suffix, match = /^v?\d/) {
  if (!safePath(dir)) return [];
  const entries = [];
  try {
    const stream = await opendir(dir);
    let seen = 0;
    for await (const item of stream) {
      if (++seen > 64) break;
      if (match.test(item.name)) entries.push(item.name);
    }
  } catch (error) {
    if (!["ENOENT", "ENOTDIR", "EACCES", "EPERM"].includes(error.code)) throw error;
  }
  return entries.sort((a, b) => b.localeCompare(a, "en", { numeric: true })).map(name => join(dir, name, suffix));
}

function appFolders(command, platform, home, env, systemDirs) {
  const app = { codex: "Codex", claude: "Claude", agy: "Antigravity", "kiro-cli": "Kiro", opencode: "OpenCode" }[command];
  if (!app) return [];
  if (platform === "darwin") {
    const roots = [join(home, "Applications"), ...(systemDirs === undefined ? ["/Applications"] : [])];
    // The nested CodexCLI helper has its own executable. Never search the outer GUI's MacOS folder.
    return roots.flatMap(dir => {
      const resources = join(dir, app + ".app", "Contents/Resources");
      const folders = [resources, join(resources, "bin"), join(resources, "app/bin")];
      if (command === "codex") folders.push(join(dir, "ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS"));
      return folders;
    });
  }
  if (platform === "win32") {
    const roots = [join(env.LOCALAPPDATA || join(home, "AppData", "Local"), "Programs"), env.ProgramFiles].filter(safePath);
    return roots.flatMap(dir => ["resources", "resources/bin", "resources/app/bin", "bin"].map(sub => join(dir, app, sub)));
  }
  return systemDirs === undefined ? [join("/opt", app, "resources"), join("/opt", app.toLowerCase(), "resources")] : [];
}

// Ask each distinct npm, not just the first on PATH. For nvm the Node beside npm determines the
// prefix. Query from home, never from an open project with its own package-manager configuration.
async function prefixes(folders, options, delimiter) {
  const { env, home, platform } = options;
  const requests = [];
  for (const [name, args, suffix] of [["npm", ["prefix", "-g"], platform === "win32" ? "" : "bin"], ["pnpm", ["bin", "-g"], ""], ["yarn", ["global", "bin"], ""], ["bun", ["pm", "bin", "-g"], ""]]) {
    const seen = new Set();
    for (const dir of folders) {
      const file = binaryNames(name, platform).map(bin => join(dir, bin)).find(path => runnable(path, platform));
      if (!file) continue;
      let real;
      try { real = realpathSync(file); } catch (error) {
        if (error.code === "ENOENT") continue;
        throw error;
      }
      // Two symlinks to npm can select different adjacent Node installations.
      const identity = name === "npm" ? `${real}:${realpathSync(dir)}` : real;
      if (seen.has(identity)) continue;
      seen.add(identity);
      const clean = probeEnv(env, home, [dir, ...folders].join(delimiter));
      requests.push(run(file, args, { cwd: home, timeoutMs: 2200, env: clean, platform }).then(result => {
        const value = result.stdout.trim();
        if (result.code === 0 && safePath(value)) return [join(value, suffix), name];
      }, () => undefined)); // A stale package manager must not hide a working standalone CLI.
      if (seen.size >= (name === "npm" ? 6 : 1)) break;
    }
  }
  return (await Promise.all(requests)).filter(Boolean);
}

let sharedSearch;
async function roots({ env, home, platform, systemDirs, loginPath }, fresh) {
  const win = platform === "win32", delimiter = win ? ";" : ":";
  const login = loginPath !== undefined || env !== process.env ? { path: loginPath ?? "", aliases: "" } : await loginShell(fresh);
  const folders = new Map();
  const add = (dir, label) => {
    if (safePath(dir) && !folders.has(dir) && !/[/\\]node_modules[/\\]\.bin[/\\]?$/i.test(dir)) folders.set(dir, label);
  };
  for (const dir of (env.PATH ?? env.Path ?? "").split(delimiter).slice(0, 96)) add(dir, "Service PATH");
  for (const dir of login.path.split(delimiter).slice(0, 96)) add(dir, "Login PATH");
  for (const dir of usualFolders(home, env, platform, systemDirs)) add(dir, "Standalone");
  for (const dir of [env.PNPM_HOME, env.NVM_BIN, env.NVM_SYMLINK, env.YARN_GLOBAL_FOLDER]) add(dir, "Package manager");
  for (const dir of [env.NPM_CONFIG_PREFIX, env.npm_config_prefix, env.VOLTA_HOME, env.BUN_INSTALL, env.HOMEBREW_PREFIX]) {
    if (safePath(dir)) add(win && [env.NPM_CONFIG_PREFIX, env.npm_config_prefix].includes(dir) ? dir : join(dir, "bin"), "Package manager");
  }
  const data = env.XDG_DATA_HOME || join(home, ".local/share");
  const sets = await Promise.all([
    versions(win ? env.NVM_HOME || join(home, "AppData/Roaming/nvm") : join(env.NVM_DIR || join(home, ".nvm"), "versions/node"), win ? "" : "bin"),
    versions(join(env.FNM_DIR || join(data, "fnm"), "node-versions"), win ? "installation" : "installation/bin"),
    versions(join(home, "Library/Application Support/fnm/node-versions"), "installation/bin"),
    versions(join(env.ASDF_DATA_DIR || join(home, ".asdf"), "installs/nodejs"), "bin"),
    versions(join(env.MISE_DATA_DIR || join(data, "mise"), "installs/node"), "bin"),
    versions(join(env.VOLTA_HOME || join(home, ".volta"), "tools/image/node"), win ? "" : "bin"),
  ]);
  for (const dir of sets.flat()) add(dir, "Node version manager");
  if (!win && systemDirs === undefined) {
    for (const prefix of ["/opt/homebrew", "/usr/local", "/home/linuxbrew/.linuxbrew"]) {
      add(join(prefix, "opt/node/bin"), "Homebrew");
    }
  }
  const existing = [...folders.keys()].filter(existsSync);
  for (const [dir, label] of await prefixes(existing, { env, home, platform }, delimiter)) add(dir, label);
  return { folders, login, delimiter };
}

export async function providerSearch(command, { env = process.env, home = homedir(), platform = process.platform, systemDirs, loginPath, aliases, npmPackage } = {}, fresh = false) {
  const options = { env, home, platform, systemDirs, loginPath };
  const share = env === process.env && !systemDirs && loginPath === undefined && home === homedir() && platform === process.platform;
  const load = () => roots(options, fresh);
  // Several providers start together. Share work in flight, but never a stale install preflight.
  if (share && !fresh) sharedSearch ??= load().finally(() => { sharedSearch = null; });
  const { folders, login, delimiter } = await (share && !fresh ? sharedSearch : load());
  const files = new Map();
  const add = (file, source, bundled = false) => {
    if (!safePath(file)) return;
    if (files.has(file)) {
      if (bundled) Object.assign(files.get(file), { bundled, source });
      return;
    }
    try {
      if (lstatSync(file, { throwIfNoEntry: false })) files.set(file, { path: file, source, bundled });
    } catch (error) {
      if (!["ENOTDIR", "EACCES", "EPERM", "ELOOP"].includes(error.code)) throw error;
    }
  };
  let alias = false;
  for (const line of (aliases ?? login.aliases).split("\n")) {
    const match = /^(?:alias )?([\w.-]+)=(.*)$/.exec(line);
    if (match?.[1] !== command) continue;
    alias = true;
    const value = match[2].replace(/^(['"])(.*)\1$/, "$2");
    if (/^\/[\w .+/@-]+$/.test(value)) add(value, "Login alias");
    else if (/^[\w.-]+$/.test(value) && !value.startsWith(".")) {
      for (const dir of folders.keys()) add(join(dir, value), "Login alias");
    }
  }
  for (const [dir, label] of folders) {
    const names = binaryNames(command, platform);
    for (const bin of names) add(join(dir, bin), label);
    if (platform === "win32") add(join(dir, command + ".ps1"), label);
    // A partial npm installation may still have its package but no link. Don't overwrite it.
    if (npmPackage && (platform === "win32" || /[/\\]bin$/.test(dir))) {
      const pkg = join(dir, platform === "win32" ? "" : "../lib", "node_modules", npmPackage);
      if (existsSync(join(pkg, "package.json")) && !names.some(bin => files.has(join(dir, bin))) && !files.has(join(dir, command + ".ps1"))) {
        add(pkg, "npm (missing command)");
      }
    }
  }
  for (const dir of appFolders(command, platform, home, env, systemDirs)) {
    for (const bin of binaryNames(command, platform)) add(join(dir, bin), "App bundle", true);
  }
  if (command === "claude") {
    for (const file of await versions(join(home, ".local/share/claude/versions"), "")) add(file, "Standalone");
  }
  return { files: [...files.values()], folders: [...folders.keys()], loginPath: login.path, delimiter, alias };
}
