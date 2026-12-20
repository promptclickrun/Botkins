import { supervisedRun } from "../compute/supervise.mjs";
// Version checks and wait-for-idle updates for CLI-backed model providers.
//
// Each CLI-backed provider declares its own install/channel metadata through `provider.cliInfo()`
// (never a vendor switch here). Keyed/API providers return `null` from `cliInfo()` and are skipped.
//
// Key invariants:
// - The installed version is always read from the exact binary Botkins spawns (or the running
//   child process's own reported version), never from an unrelated copy earlier on PATH.
// - The latest version comes from the provider's declared channel (npm dist-tags.latest, GitHub
//   releases, or plain-text version endpoint), or from an auto-detected npm package.json when an
//   ACP/CLI binary resolves inside a node_modules prefix.
// - Checks are cached for 12 hours (persisted under dataDir) and stay quiet when offline.
// - Updates install for the copy actually in use, never replace a CLI while a turn or background
//   work is running ("Updating when idle..."), restart the provider process, confirm the newly
//   spawned binary's version, and refresh its models immediately.
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import semver from "semver";
import { cliEnv, findBinary, run, versionOf } from "./cli.mjs";
import { compareRuntimes, meetsRuntimeFloor, validRuntime } from "./runtime-versions.mjs";

export const CLI_UPDATE_FRESH_MS = 12 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 8_000;
const INSTALL_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_NPM_REGISTRY = "https://registry.npmjs.org";

/** Extracts a normalized semver string from raw CLI output or a release tag (e.g. "v0.177.1"). */
export function parseVersion(raw) {
  const token = versionOf(raw);
  if (!token) return "";
  const valid = semver.valid(token);
  if (valid) return valid;
  const coerced = semver.coerce(token);
  return coerced ? coerced.version : "";
}

/**
 * Compares installed vs latest CLI versions using semver rules.
 * Returns `{ valid, updateAvailable, installed, latest }`.
 */
export function compareCliVersions(installedRaw, latestRaw) {
  const installed = parseVersion(installedRaw);
  const latest = parseVersion(latestRaw);
  if (!installed || !latest) return { valid: false, updateAvailable: false, installed, latest };
  return { valid: true, updateAvailable: semver.gt(latest, installed), installed, latest };
}

function runtimeUpdate(runtime, latest, channel = runtime.channel) {
  const current = semver.valid(runtime.installedVersion);
  const updateAvailable = !!current && latest !== current && meetsRuntimeFloor(latest, current, channel);
  let fallbackReason = channel === runtime.channel ? runtime.fallbackReason : undefined;
  if (channel === "prerelease" && !semver.prerelease(current) && !(updateAvailable && semver.prerelease(latest))) {
    fallbackReason ??= "No compatible prerelease is available.";
  }
  return { ...(current && { installedVersion: current }), ...(latest && { latestVersion: latest }),
    channel, source: runtime.source, updateAvailable, ...(fallbackReason && { fallbackReason }) };
}

/** Formats the concise user-facing update notice string. */
export function formatCliUpdateLine(installed, latest) {
  return installed && latest ? `Update available: ${installed} -> ${latest}` : "";
}

function parentDirOf(filePath) {
  const idx = Math.max(filePath.lastIndexOf("/"), filePath.lastIndexOf("\\"));
  return idx > 0 ? filePath.slice(0, idx) : idx === 0 ? filePath.slice(0, 1) : "";
}

function joinLike(base, ...parts) {
  const sep = base.includes("\\") && !base.includes("/") ? "\\" : "/";
  const trimmed = base.replace(/[/\\]+$/, "");
  return [trimmed, ...parts.flatMap((p) => String(p).split(/[/\\]+/).filter(Boolean))].join(sep);
}

/**
 * Inspects a binary path to determine which installation copy is actually in use:
 * npm prefix + package, Homebrew formula, native binary, or SDK-bundled copy.
 */
export function detectBinaryCopy(binaryPath, { bundled = false, declaredPackage = "", fsOps } = {}) {
  const realpath = fsOps?.realpathSync ?? realpathSync;
  const exists = fsOps?.existsSync ?? existsSync;
  const readFile = fsOps?.readFileSync ?? readFileSync;
  if (bundled) {
    return {
      binaryPath: binaryPath || null,
      realPath: binaryPath || null,
      binarySource: "bundled",
      npmPrefix: null,
      npmPackage: null,
      homebrewFormula: null,
      packageVersion: "",
    };
  }
  if (!binaryPath || typeof binaryPath !== "string") {
    return {
      binaryPath: null,
      realPath: null,
      binarySource: "unknown",
      npmPrefix: null,
      npmPackage: null,
      homebrewFormula: null,
      packageVersion: "",
    };
  }
  let realPath = binaryPath;
  try {
    realPath = realpath(binaryPath);
  } catch {
    realPath = binaryPath;
  }

  if ([binaryPath, realPath].some(file => /(?:\.app[/\\]Contents|[/\\]resources|[/\\]node_modules[/\\]@anthropic-ai[/\\]claude-agent-sdk[^/\\]*|[/\\]WindowsApps)[/\\]/i.test(file))) {
    return { binaryPath, realPath, binarySource: "bundled", npmPrefix: null, npmPackage: null, homebrewFormula: null, packageVersion: "" };
  }

  // Check Homebrew Cellar paths before generic node_modules checks (some brew packages bundle node_modules).
  const brewMatch = /[/\\]Cellar[/\\]([^/\\]+)[/\\]/.exec(realPath);
  if (brewMatch) {
    return {
      binaryPath,
      realPath,
      binarySource: "homebrew",
      npmPrefix: null,
      npmPackage: null,
      homebrewFormula: brewMatch[1],
      packageVersion: "",
    };
  }

  // Detect npm global / prefix installations: <prefix>/lib/node_modules/<pkg>/... or <prefix>/node_modules/<pkg>/...
  const npmMatch =
    /^(.*)[/\\]lib[/\\]node_modules[/\\]((?:@[^/\\]+[/\\])?[^/\\]+)(?:[/\\]|$)/.exec(realPath) ??
    /^(.*)[/\\]node_modules[/\\]((?:@[^/\\]+[/\\])?[^/\\]+)(?:[/\\]|$)/.exec(realPath);
  if (npmMatch) {
    const npmPrefix = npmMatch[1] || "/";
    let npmPackage = npmMatch[2].replace(/\\/g, "/");
    let packageVersion = "";
    const pkgBase = realPath.slice(0, npmMatch.index + npmMatch[0].length).replace(/[/\\]$/, "");
    const pkgJsonPath = joinLike(pkgBase, "package.json");
    if (exists(pkgJsonPath)) {
      try {
        const pkg = JSON.parse(readFile(pkgJsonPath, "utf8"));
        if (typeof pkg?.name === "string" && pkg.name.trim()) npmPackage = pkg.name.trim();
        if (typeof pkg?.version === "string") packageVersion = parseVersion(pkg.version);
      } catch {
        // Unreadable package.json: keep path-derived package name.
      }
    }
    return {
      binaryPath,
      realPath,
      binarySource: "npm",
      npmPrefix,
      npmPackage,
      homebrewFormula: null,
      packageVersion,
    };
  }

  // Windows npm global installs write non-symlink shims (<prefix>\codex.cmd / .ps1) beside <prefix>\node_modules\<pkg>\package.json.
  const shimDir = parentDirOf(realPath);
  if (shimDir && /\.(?:cmd|ps1|bat)$/i.test(realPath)) {
    let shimPkg = "";
    if (exists(realPath)) {
      try {
        const text = readFile(realPath, "utf8");
        const targetMatch = /node_modules[/\\]((?:@[^/\\\s"']+[/\\])?[^/\\\s"']+)[/\\]/i.exec(text);
        if (targetMatch) shimPkg = targetMatch[1].replace(/\\/g, "/");
      } catch {
        // Ignore unreadable shim text and fall back to declaredPackage sibling check.
      }
    }
    const candidatePkg = shimPkg || (typeof declaredPackage === "string" ? declaredPackage.trim() : "");
    if (candidatePkg) {
      const pkgJsonPath = joinLike(shimDir, "node_modules", candidatePkg, "package.json");
      if (exists(pkgJsonPath)) {
        let npmPackage = candidatePkg;
        let packageVersion = "";
        try {
          const pkg = JSON.parse(readFile(pkgJsonPath, "utf8"));
          if (typeof pkg?.name === "string" && pkg.name.trim()) npmPackage = pkg.name.trim();
          if (typeof pkg?.version === "string") packageVersion = parseVersion(pkg.version);
        } catch {
          // Keep candidate package name.
        }
        return {
          binaryPath,
          realPath,
          binarySource: "npm",
          npmPrefix: shimDir,
          npmPackage,
          homebrewFormula: null,
          packageVersion,
        };
      }
    }
  }

  return {
    binaryPath,
    realPath,
    binarySource: "native",
    npmPrefix: null,
    npmPackage: null,
    homebrewFormula: null,
    packageVersion: "",
  };
}

/** Builds a stable cache key for a declarative version channel. */
export function channelKey(channel) {
  if (!channel || typeof channel !== "object") return "";
  if (channel.kind === "npm" && channel.package) return "npm:" + (channel.registry || DEFAULT_NPM_REGISTRY) + ":" + channel.package +
    (channel.major != null ? `@${channel.major}` : "") + (channel.track ? `:${channel.track}` : "") +
    // Older caches ranked stable above every preview of the same release.
    (channel.track === "prerelease" ? ":v2" : "");
  if (channel.kind === "github-release" && channel.repo) return "github:" + channel.repo;
  if (channel.kind === "text" && channel.url) return "text:" + channel.url;
  return "";
}

/**
 * Resolves the latest version from a declarative channel definition.
 * Returns a normalized semver string, or null quietly when offline or unreachable.
 */
export async function fetchLatestVersion(channel, { fetchImpl = globalThis.fetch, timeoutMs = FETCH_TIMEOUT_MS } = {}) {
  if (!channel || typeof channel !== "object" || typeof fetchImpl !== "function") return null;
  const signal = typeof AbortSignal?.timeout === "function" ? AbortSignal.timeout(timeoutMs) : undefined;
  try {
    if (channel.kind === "npm" && typeof channel.package === "string" && channel.package.trim()) {
      const base = (channel.registry || DEFAULT_NPM_REGISTRY).replace(/\/+$/, "");
      const pkg = channel.package.trim();
      const encoded = pkg.startsWith("@") ? "@" + encodeURIComponent(pkg.slice(1)) : encodeURIComponent(pkg);
      const url = `${base}/-/package/${encoded}/dist-tags`;
      const res = await fetchImpl(url, { headers: { Accept: "application/json" }, signal });
      if (!res?.ok) return null;
      const data = await res.json();
      const tag = data?.latest ?? data?.["dist-tags"]?.latest ?? data?.version ?? "";
      if (channel.track) {
        // Only accept exact releases on latest and actual previews on prerelease.
        const preview = data?.prerelease ?? data?.["dist-tags"]?.prerelease;
        const compatible = v => channel.major == null || semver.major(v) === channel.major;
        const stable = validRuntime(tag, "stable") && compatible(tag) ? tag : null;
        if (channel.track === "prerelease" && validRuntime(preview, channel.track) && semver.prerelease(preview) &&
            compatible(preview) && (!stable || compareRuntimes(preview, stable, channel.track) > 0)) return preview;
        return stable;
      }
      if (channel.major != null && (!semver.valid(tag) || !semver.satisfies(tag, `${channel.major}.x`))) {
        // Keep offering compatible fixes even when the publisher moves latest to the next major.
        const versions = await fetchImpl(`${base}/${encoded}`, { headers: { Accept: "application/vnd.npm.install-v1+json" }, signal });
        if (!versions.ok) return null;
        return semver.maxSatisfying(Object.keys((await versions.json()).versions ?? {}), `${channel.major}.x`);
      }
      return parseVersion(tag);
    }
    if (channel.kind === "github-release" && typeof channel.repo === "string" && channel.repo.trim()) {
      const repo = channel.repo.trim().replace(/^\/+|\/+$/g, "");
      // Try GitHub's redirect first so we don't spend unauthenticated GitHub API quota.
      const webRes = await fetchImpl(`https://github.com/${repo}/releases/latest`, { redirect: "manual", signal }).catch(() => null);
      const loc = webRes?.headers?.get?.("location") ?? "";
      if (loc) {
        const tag = /\/releases\/tag\/([^/?#]+)/.exec(loc)?.[1];
        const parsed = parseVersion(decodeURIComponent(tag ?? ""));
        if (parsed) return parsed;
      }
      const apiRes = await fetchImpl(`https://api.github.com/repos/${repo}/releases/latest`, {
        headers: { Accept: "application/vnd.github+json", "User-Agent": "Botkins" },
        signal,
      }).catch(() => null);
      if (!apiRes?.ok) return null;
      const data = await apiRes.json();
      return parseVersion(data?.tag_name ?? data?.name ?? "");
    }
    if (channel.kind === "text" && typeof channel.url === "string" && channel.url.trim()) {
      const res = await fetchImpl(channel.url.trim(), { signal });
      if (!res?.ok) return null;
      return parseVersion(await res.text());
    }
  } catch {
    // Offline, timeout, DNS failure, or invalid response: stay quiet.
  }
  return null;
}

/**
 * Extracts an npm package spec from an `npm install -g <pkg>` install command if present.
 */
export function npmPackageFromCommand(command) {
  if (typeof command !== "string") return "";
  const match = /^\s*npm\s+(?:i|install)\s+(?:-g|--global)\s+([^\s;|&]+)\s*$/.exec(command.trim());
  if (!match) return "";
  const spec = match[1].replace(/^['"]|['"]$/g, "");
  // Strip trailing @version / @tag while preserving scoped @scope/name.
  const at = spec.lastIndexOf("@");
  return at > 0 ? spec.slice(0, at) : spec;
}

/**
 * Decides how to update the copy actually in use for a CLI-backed provider, using only the
 * detected copy metadata and the provider's declared install metadata (no vendor switch).
 */
export function buildUpdatePlan(copy, meta) {
  const install = meta?.install ?? null;
  if (typeof install?.update === "function") {
    return { canUpdate: true, kind: "managed", command: `Update ${install.channel.package} in Botkins data` };
  }
  const declaredPkg = install?.npmPackage || npmPackageFromCommand(install?.command) || (install?.channel?.kind === "npm" ? install.channel.package : "");

  if (copy.binarySource === "bundled") {
    return { canUpdate: false, reason: copy.binaryPath ? "Update the app that includes this command." : "Bundled with Botkins. Update Botkins to update this runtime." };
  }

  // Copy in use is an npm installation: update that exact prefix directly without a shell.
  if (copy.binarySource === "npm" && copy.npmPrefix && (copy.npmPackage || declaredPkg)) {
    const pkg = copy.npmPackage || declaredPkg;
    if (!/^(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/i.test(pkg) || (declaredPkg && pkg !== declaredPkg)) {
      return { canUpdate: false, reason: "This copy uses a different package. Update it with its original installer." };
    }
    return {
      canUpdate: true,
      kind: "npm",
      prefix: copy.npmPrefix,
      package: pkg,
      command: `npm install -g --prefix ${copy.npmPrefix} ${pkg}@latest`,
    };
  }

  // Copy in use is managed by Homebrew: upgrade its formula directly without a shell.
  if (copy.binarySource === "homebrew" && copy.homebrewFormula && /^[a-z0-9][a-z0-9_.@+-]*$/i.test(copy.homebrewFormula)) {
    return {
      canUpdate: true,
      kind: "homebrew",
      formula: copy.homebrewFormula,
      command: `brew upgrade ${copy.homebrewFormula}`,
    };
  }

  // Native binary that declares its own self-update arguments (runs the exact binary in use).
  if (copy.binarySource === "native" && copy.binaryPath && Array.isArray(install?.selfUpdateArgs) && install.selfUpdateArgs.length) {
    return {
      canUpdate: true,
      kind: "self",
      file: copy.binaryPath,
      args: [...install.selfUpdateArgs],
      command: [copy.binaryPath, ...install.selfUpdateArgs].join(" "),
    };
  }

  // Running the install command here could install a second copy in a different prefix.
  return { canUpdate: false, reason: "Update this copy with its original installer." };
}

function plainUpdateError(providerName, target, error) {
  const raw = String(error?.message ?? error ?? "").trim();
  if (/EACCES|EPERM|permission denied/i.test(raw)) {
    return `Couldn't update ${providerName}${target ? " at " + target : ""}: permission denied. Update it in a terminal with the right permissions, or install a user copy.`;
  }
  if (/ENOENT/.test(raw) && /\bnpm\b/i.test(raw)) {
    return `Couldn't update ${providerName}: npm isn't installed on this computer.`;
  }
  if (/ENOENT/.test(raw) && /\bbrew\b/i.test(raw)) {
    return `Couldn't update ${providerName}: Homebrew isn't installed on this computer.`;
  }
  if (/ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ETIMEDOUT|network|fetch failed/i.test(raw)) {
    return `Couldn't update ${providerName}: this computer couldn't reach the update server.`;
  }
  return raw ? `Couldn't update ${providerName}: ${raw.slice(0, 300)}` : `Couldn't update ${providerName}.`;
}

/**
 * Manages CLI version checks (with 12h disk-backed cache) and wait-for-idle updates for all
 * CLI-backed model providers.
 */
export class ProviderCliUpdates {
  constructor({
    providers,
    dataDir = null,
    fetchImpl = globalThis.fetch,
    compute, runTool = run,
    findBin = findBinary,
    isBusy = () => false,
    onIdleSubscribe = null,
    afterUpdate = async () => [],
    onChange = () => {},
    freshMs = CLI_UPDATE_FRESH_MS,
    idlePollMs = 400,
    platform = process.platform,
    env = process.env,
    fsOps = null,
  } = {}) {
    this.providers = providers;
    this.cacheFile = dataDir ? join(dataDir, "provider-cli-updates.json") : null;
    this.fetchImpl = fetchImpl;
    this.runTool = runTool;
    this.installTool = async (file, args, { beforeLaunch, ...options }) => {
      if (compute && this.runTool === run && process.platform !== "win32") {
        return supervisedRun(compute, file, args, { ...options, beforeLaunch, kind: "install", tool: "provider-update" });
      }
      await beforeLaunch?.();
      return this.runTool(file, args, options);
    };
    this.findBin = findBin;
    this.isBusy = isBusy;
    this.onIdleSubscribe = onIdleSubscribe;
    this.afterUpdate = afterUpdate;
    this.onChange = onChange;
    this.freshMs = freshMs;
    this.idlePollMs = idlePollMs;
    this.platform = platform;
    this.env = env;
    this.fsOps = fsOps;
    this.channelCache = this.loadCache();
    this.byProvider = new Map();
    this.jobs = new Map();
    this.checks = new Map();
    this.checking = null;
    this.stopped = false;
    this.waitCancelers = new Set();
  }

  loadCache() {
    if (!this.cacheFile || !existsSync(this.cacheFile)) return new Map();
    try {
      const parsed = JSON.parse(readFileSync(this.cacheFile, "utf8"));
      if (!parsed || typeof parsed !== "object") return new Map();
      const map = new Map();
      for (const [key, entry] of Object.entries(parsed)) {
        if (entry && typeof entry.latestVersion === "string" && typeof entry.checkedAt === "number") {
          map.set(key, { latestVersion: entry.latestVersion, checkedAt: entry.checkedAt });
        }
      }
      return map;
    } catch {
      return new Map();
    }
  }

  saveCache() {
    if (!this.cacheFile) return;
    try {
      mkdirSync(dirname(this.cacheFile), { recursive: true });
      const data = Object.fromEntries(this.channelCache.entries());
      writeFileSync(this.cacheFile, JSON.stringify(data, null, 2) + "\n", "utf8");
    } catch {
      // Cache persistence is best-effort.
    }
  }

  /** Stops any pending idle waits cleanly when the workspace shuts down. */
  stop() {
    this.stopped = true;
    for (const cancel of [...this.waitCancelers]) cancel();
    this.waitCancelers.clear();
  }

  /** Resolves the provider's binary copy and installed version from the binary actually spawned. */
  async inspectProvider(provider, { preferBinary = false } = {}) {
    const meta = typeof provider?.cliInfo === "function" ? provider.cliInfo() : null;
    if (!meta) return null;
    const rawBin = typeof meta.binary === "function" ? await meta.binary() : null;
    const binaryPath = typeof rawBin === "string" ? rawBin : rawBin?.file ?? null;
    const selected = provider.cliResolver?.last?.result.selected;
    const bundled = Boolean(meta.bundled || rawBin?.bundled || (selected?.path === binaryPath && selected?.bundled));
    const declaredPackage =
      meta.install?.npmPackage ||
      npmPackageFromCommand(meta.install?.command) ||
      (meta.install?.channel?.kind === "npm" ? meta.install.channel.package : "");
    const copy = detectBinaryCopy(binaryPath, { bundled, declaredPackage, fsOps: this.fsOps });

    let installedVersion = "";
    if (!preferBinary && typeof meta.versionFromProcess === "function") {
      installedVersion = parseVersion(meta.versionFromProcess());
    }
    if (!installedVersion && selected && selected.path === binaryPath) installedVersion = parseVersion(selected.version);
    if (!installedVersion && typeof meta.version === "function") {
      installedVersion = parseVersion(await meta.version(copy.binaryPath).catch(() => ""));
    }
    if (!installedVersion && copy.binaryPath) {
      const versionArgs = Array.isArray(meta.versionArgs) && meta.versionArgs.length ? meta.versionArgs : ["--version"];
      const toolEnv = await (provider.cliResolver?.environment() ?? cliEnv({}, this.env));
      const res = await this.runTool(copy.binaryPath, versionArgs, { env: toolEnv, timeoutMs: 10_000 }).catch(() => null);
      if (res) installedVersion = parseVersion(res.stdout || res.stderr);
    }
    if (!installedVersion && copy.packageVersion) {
      installedVersion = copy.packageVersion;
    }

    // Channel priority: provider's declared channel, else auto-detected npm package from the binary in use.
    let channel = meta.install?.channel ?? (copy.npmPackage ? { kind: "npm", package: copy.npmPackage } : null);
    const plan = buildUpdatePlan(copy, meta);
    if (plan.kind === "managed" && installedVersion) channel = { ...channel, major: semver.major(installedVersion) };
    const runtime = meta.install?.runtimeChannel && meta.runtime ? await meta.runtime() : null;
    return { meta, copy, installedVersion, channel, plan, runtime };
  }

  // Checks, terminal confirmations and installation must agree about both parts of a
  // managed provider. An unavailable SDK registry must not hide a known CLI update.
  async available(inspected, { force = false, channel } = {}) {
    const { runtime, installedVersion, meta } = inspected;
    if (channel !== undefined && (!runtime || !["stable", "prerelease"].includes(channel))) {
      throw new Error("Choose a supported runtime channel: stable or prerelease.");
    }
    const track = channel ?? runtime?.channel;
    const current = semver.valid(runtime?.installedVersion);
    const [sdk, cli, local] = await Promise.all([
      this.resolveLatest(inspected.channel, { force }),
      runtime && this.resolveLatest({ ...meta.install.runtimeChannel, track, ...(current && { major: semver.major(current) }) }, { force }),
      runtime && track !== runtime.channel && meta.localRuntimeVersion?.(track),
    ]);
    const sdkUpdateAvailable = compareCliVersions(installedVersion, sdk.latestVersion).updateAvailable;
    if (!runtime) return { ...sdk, updateAvailable: sdkUpdateAvailable };
    // Switching channels can reuse a compatible local CLI even when npm is offline.
    const useLocal = meetsRuntimeFloor(local, current, track) && !meetsRuntimeFloor(cli.latestVersion, local, track);
    const selection = runtimeUpdate(runtime, useLocal ? local : cli.latestVersion, track);
    const blocked = track === "stable" && semver.prerelease(current) && !selection.updateAvailable;
    return {
      ...sdk, checkedAt: Math.max(sdk.checkedAt || 0, cli.checkedAt || 0), sdkUpdateAvailable,
      runtime: selection, updateAvailable: sdkUpdateAvailable || selection.updateAvailable,
      ...(blocked && { reason: "No compatible stable runtime is available without installing an older release." }),
    };
  }

  async resolveLatest(channel, { force = false } = {}) {
    const key = channelKey(channel);
    if (!key) return { latestVersion: "", checkedAt: undefined };
    const cached = this.channelCache.get(key);
    if (!force && cached && Date.now() - cached.checkedAt < this.freshMs) {
      return cached;
    }
    const fresh = await fetchLatestVersion(channel, { fetchImpl: this.fetchImpl });
    if (fresh) {
      const entry = { latestVersion: fresh, checkedAt: Date.now() };
      this.channelCache.set(key, entry);
      this.saveCache();
      return entry;
    }
    // A stale runtime tag is not authority to install a withdrawn preview.
    if (channel.track && cached) {
      this.channelCache.delete(key);
      this.saveCache();
      return { latestVersion: "", checkedAt: undefined };
    }
    // Other checks retain the last known version when offline.
    return cached ?? { latestVersion: "", checkedAt: undefined };
  }

  /** Checks one CLI-backed provider and updates its cached snapshot. Returns null for keyed/API providers. */
  async checkOne(providerId, { force = false, preferBinary = false } = {}) {
    const provider = this.providers?.byId?.get?.(providerId);
    if (!provider || provider.harness) return null;
    const check = Symbol();
    this.checks.set(providerId, check);
    const inspected = await this.inspectProvider(provider, { preferBinary });
    if (!inspected) return null;
    const { copy, installedVersion, plan } = inspected;
    // If not installed at all (no binary and not bundled), no update check applies yet.
    if (!copy.binaryPath && !installedVersion && copy.binarySource !== "bundled") {
      this.byProvider.delete(providerId);
      return null;
    }
    const latestInfo = await this.available(inspected, { force });
    if (this.checks.get(providerId) !== check) return this.snapshot(providerId);
    const prev = this.byProvider.get(providerId);
    const activeJob = this.jobs.get(providerId);
    if (!force && !activeJob && prev?.state === "error" && prev.runtime?.fallbackReason && latestInfo.runtime) {
      latestInfo.runtime.fallbackReason = prev.runtime.fallbackReason;
    }
    const next = {
      ...(installedVersion && { installedVersion }),
      ...(latestInfo.latestVersion && { latestVersion: latestInfo.latestVersion }),
      updateAvailable: latestInfo.updateAvailable,
      ...(latestInfo.runtime && { runtime: latestInfo.runtime, sdkUpdateAvailable: latestInfo.sdkUpdateAvailable }),
      ...(copy.binaryPath && { binaryPath: copy.binaryPath }),
      ...(copy.realPath && copy.realPath !== copy.binaryPath && { realPath: copy.realPath }),
      binarySource: copy.binarySource,
      canUpdate: plan.canUpdate,
      ...(latestInfo.checkedAt && { checkedAt: latestInfo.checkedAt }),
      state: activeJob ? activeJob.state : prev?.state === "error" && !force ? "error" : "idle",
      ...(activeJob?.message ? { message: activeJob.message } : prev?.state === "error" && !force && prev.message ? { message: prev.message } : {}),
      ...(activeJob?.error ? { error: activeJob.error } : prev?.state === "error" && !force && prev.error ? { error: prev.error } : {}),
      ...(prev?.updatedAt && { updatedAt: prev.updatedAt }),
    };
    const changed =
      !prev ||
      prev.installedVersion !== next.installedVersion ||
      prev.latestVersion !== next.latestVersion ||
      JSON.stringify(prev.runtime) !== JSON.stringify(next.runtime) ||
      prev.updateAvailable !== next.updateAvailable ||
      prev.binaryPath !== next.binaryPath ||
      prev.canUpdate !== next.canUpdate ||
      prev.state !== next.state;
    this.byProvider.set(providerId, next);
    if (changed) this.onChange();
    return next;
  }

  /** Checks all CLI-backed providers (enabled ones first, or all installed). Quiet offline. */
  async checkAll({ force = false } = {}) {
    if (!force && this.checking) return this.checking;
    const runCheck = (async () => {
      const list = (this.providers?.list ?? []).filter(p => {
        const meta = !p.harness && p.cliInfo?.();
        // Do not run a PATH probe for a disabled managed runtime.
        return meta && (!meta.runtime || this.providers.isEnabled(p));
      });
      await Promise.allSettled(list.map((p) => this.checkOne(p.id, { force })));
      return this.summary();
    })().finally(() => {
      if (this.checking === runCheck) this.checking = null;
    });
    this.checking = runCheck;
    return runCheck;
  }

  /** Synchronous read of the last known CLI update status for a provider (null for non-CLI providers). */
  snapshot(providerId) {
    const entry = this.byProvider.get(providerId);
    if (!entry) return null;
    // A passive check can finish before first use negotiates a fallback. Don't
    // start a client just to check, or keep advertising a rejected PATH copy.
    if (entry.runtime) {
      const active = this.providers.byId.get(providerId)?.cliInfo()?.runningRuntime?.();
      if (active && (active.source !== entry.runtime.source || active.installedVersion !== entry.runtime.installedVersion)) {
        const runtime = runtimeUpdate(active, entry.runtime.latestVersion);
        return { ...entry, runtime, updateAvailable: entry.sdkUpdateAvailable || runtime.updateAvailable };
      }
      // Startup can confirm the predicted copy but only then explain why it was used.
      if (active?.fallbackReason && active.fallbackReason !== entry.runtime.fallbackReason) {
        return { ...entry, runtime: { ...entry.runtime, fallbackReason: active.fallbackReason } };
      }
    }
    return { ...entry };
  }

  /** Compact list of providers with available updates or active update jobs (for Settings badges & notices). */
  summary() {
    const out = [];
    for (const p of this.providers?.list ?? []) {
      if (!this.providers.isEnabled(p)) continue;
      const entry = this.snapshot(p.id);
      if (!entry) continue;
      if ((entry.updateAvailable && (entry.binarySource !== "bundled" || entry.canUpdate)) || (entry.state && entry.state !== "idle")) {
        out.push({
          id: p.id,
          name: p.name,
          ...(entry.installedVersion && { installedVersion: entry.installedVersion }),
          ...(entry.latestVersion && { latestVersion: entry.latestVersion }),
          ...(entry.runtime && { runtime: entry.runtime, sdkUpdateAvailable: entry.sdkUpdateAvailable }),
          updateAvailable: entry.updateAvailable,
          canUpdate: entry.canUpdate,
          state: entry.state ?? "idle",
          ...(entry.message && { message: entry.message }),
          ...(entry.error && { error: entry.error }),
        });
      }
    }
    return out;
  }

  /** Returns the update plan for a CLI-backed provider without running anything (used by CLI confirmation). */
  async plan(providerId, { channel } = {}) {
    const provider = this.providers?.require?.(providerId);
    if (!provider || provider.harness) throw new Error("Unknown model provider");
    const inspected = await this.inspectProvider(provider);
    if (!inspected) throw new Error(provider.name + " doesn't use a separate CLI tool.");
    const { copy, installedVersion, plan } = inspected;
    if (!copy.binaryPath && !installedVersion && copy.binarySource !== "bundled") {
      throw new Error(provider.name + " isn't installed on this computer.");
    }
    const latestInfo = await this.available(inspected, { force: true, channel });
    const { runtime, sdkUpdateAvailable } = latestInfo;
    const reason = latestInfo.reason || plan.reason;
    const channelChange = runtime && channel !== undefined && channel !== inspected.runtime.channel;
    let command = plan.command ?? null;
    if (runtime?.updateAvailable) command = `Update ${provider.name} ${sdkUpdateAvailable ? "SDK and " : ""}runtime (${runtime.channel}) in Botkins data`;
    else if (channelChange) command = `Save the ${runtime.channel} channel${sdkUpdateAvailable ? " and update the SDK" : ""} in Botkins data`;
    else if (runtime && !sdkUpdateAvailable) command = null;
    return {
      id: provider.id,
      name: provider.name,
      installedVersion: installedVersion || null,
      latestVersion: latestInfo.latestVersion || null,
      updateAvailable: !latestInfo.reason && (latestInfo.updateAvailable || !!channelChange),
      ...(runtime && { runtime, sdkUpdateAvailable }),
      binaryPath: copy.binaryPath,
      binarySource: copy.binarySource,
      canUpdate: plan.canUpdate && !latestInfo.reason,
      command: latestInfo.reason ? null : command,
      ...(reason && { reason }),
    };
  }

  setJobState(providerId, patch) {
    const prev = this.byProvider.get(providerId) ?? { updateAvailable: false, canUpdate: true, binarySource: "unknown" };
    const next = { ...prev, ...patch };
    if (!patch.message) delete next.message;
    if (!patch.error) delete next.error;
    this.byProvider.set(providerId, next);
    const job = this.jobs.get(providerId);
    if (job) {
      job.state = next.state;
      job.message = next.message;
      job.error = next.error;
    }
    this.onChange();
    return next;
  }

  providerBusy(provider) {
    return Boolean(this.isBusy(provider.id) || provider.isBusy?.());
  }

  async awaitIdle(provider) {
    if (!this.providerBusy(provider)) return;
    await new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;
      let unsub = null;
      const cleanup = () => {
        if (timer) clearInterval(timer);
        timer = null;
        if (unsub) unsub();
        unsub = null;
        this.waitCancelers.delete(cancel);
      };
      const check = () => {
        if (settled) return;
        if (this.stopped) {
          settled = true;
          cleanup();
          reject(new Error("Botkins stopped before the update could run."));
          return;
        }
        if (!this.providerBusy(provider)) {
          settled = true;
          cleanup();
          resolve();
        }
      };
      const cancel = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error("Botkins stopped before the update could run."));
      };
      this.waitCancelers.add(cancel);
      if (typeof this.onIdleSubscribe === "function") {
        unsub = this.onIdleSubscribe(check);
      }
      timer = setInterval(check, this.idlePollMs);
      timer.unref?.();
      check();
    });
  }

  async executePlan(plan, provider, beforeLaunch) {
    const baseEnv = await (provider.cliResolver?.environment() ?? cliEnv({}, this.env));
    const nodeBinDir = dirname(process.execPath);
    const envWithNode = { ...baseEnv, PATH: baseEnv.PATH + delimiter + nodeBinDir };

    if (plan.kind === "npm") {
      const npmBin = (await this.findBin("npm", { env: envWithNode })) || (this.platform === "win32" ? "npm.cmd" : "npm");
      // Drop NPM_CONFIG_PREFIX from env so --prefix targets the exact copy in use (nvm-safe too).
      const cleanEnv = { ...envWithNode };
      delete cleanEnv.NPM_CONFIG_PREFIX;
      delete cleanEnv.npm_config_prefix;
      const res = await this.installTool(npmBin, ["install", "-g", "--prefix", plan.prefix, `${plan.package}@latest`], {
        beforeLaunch,
        env: cleanEnv,
        timeoutMs: INSTALL_TIMEOUT_MS,
      });
      if (res.code !== 0) {
        const detail = (res.stderr || res.stdout || "").trim().split("\n").slice(-4).join(" ");
        throw new Error(detail || `npm exited with code ${res.code}`);
      }
      return;
    }

    if (plan.kind === "homebrew") {
      const brewBin = (await this.findBin("brew", { env: envWithNode })) || "brew";
      const res = await this.installTool(brewBin, ["upgrade", plan.formula], {
        beforeLaunch,
        env: envWithNode,
        timeoutMs: INSTALL_TIMEOUT_MS,
      });
      if (res.code !== 0) {
        const detail = (res.stderr || res.stdout || "").trim().split("\n").slice(-4).join(" ");
        throw new Error(detail || `brew exited with code ${res.code}`);
      }
      return;
    }

    if (plan.kind === "self") {
      const res = await this.installTool(plan.file, plan.args, {
        beforeLaunch,
        env: envWithNode,
        timeoutMs: INSTALL_TIMEOUT_MS,
      });
      if (res.code !== 0) {
        const detail = (res.stderr || res.stdout || "").trim().split("\n").slice(-4).join(" ");
        throw new Error(detail || `${provider.name} update exited with code ${res.code}`);
      }
      return;
    }

    throw new Error(plan.reason || `${provider.name} can't be updated automatically.`);
  }

  /**
   * Starts (or joins) a wait-for-idle CLI update for `providerId`.
   * - With `wait: false` (Desktop & Mobile UI): returns immediately with the live state
   *   (`"waiting-for-idle"` or `"updating"`) so the UI never blocks.
   * - With `wait: true` (CLI & tests): awaits completion and returns `{ id, name, previousVersion,
   *   version, binaryPath, binarySource, modelsRefreshed, modelCount }` (or throws on error).
   */
  async update(providerId, { wait = false, channel } = {}) {
    const provider = this.providers?.require?.(providerId);
    if (!provider || provider.harness) throw new Error("Unknown model provider");

    // Inspection yields while probing the binary. Another client may claim the job in that gap.
    const inspected = this.jobs.has(provider.id) ? null : await this.inspectProvider(provider);
    if (provider.cliResolver?.changing) throw new Error("Wait for the command change to finish.");
    const existing = this.jobs.get(provider.id);
    if (existing) {
      if (channel !== undefined && existing.channel !== channel) throw new Error("A different runtime update is already in progress.");
      if (wait) return existing.promise;
      return {
        id: provider.id,
        name: provider.name,
        state: existing.state,
        ...(existing.message && { message: existing.message }),
      };
    }

    if (!inspected) throw new Error(provider.name + " doesn't use a separate CLI tool.");
    if (channel !== undefined && (!inspected.runtime || !["stable", "prerelease"].includes(channel))) {
      throw new Error("Choose a supported runtime channel: stable or prerelease.");
    }
    if (!inspected.copy.binaryPath && !inspected.installedVersion && inspected.copy.binarySource !== "bundled") {
      throw new Error(provider.name + " isn't installed on this computer.");
    }
    if (!inspected.plan.canUpdate) {
      throw new Error(inspected.plan.reason || provider.name + " can't be updated automatically.");
    }

    const previousVersion = inspected.installedVersion || null;
    const cachedLatest = this.byProvider.get(provider.id)?.latestVersion || "";
    const busyNow = this.providerBusy(provider);
    const initialState = busyNow ? "waiting-for-idle" : "updating";
    const initialMessage = busyNow ? "Updating when idle..." : `Updating ${provider.name}...`;

    const job = { state: initialState, message: initialMessage, error: undefined, promise: null, channel: channel ?? inspected.runtime?.channel };
    this.jobs.set(provider.id, job);
    this.setJobState(provider.id, {
      ...(previousVersion && { installedVersion: previousVersion }),
      ...(cachedLatest && { latestVersion: cachedLatest }),
      ...(inspected.copy.binaryPath && { binaryPath: inspected.copy.binaryPath }),
      binarySource: inspected.copy.binarySource,
      canUpdate: true,
      state: initialState,
      message: initialMessage,
      error: undefined,
    });

    const runJob = (async () => {
      let failedUpdate;
      try {
        const waitIfBusy = async () => {
          if (this.stopped) throw new Error("Botkins stopped before the update could run.");
          if (this.providerBusy(provider)) {
            this.setJobState(provider.id, { state: "waiting-for-idle", message: "Updating when idle...", error: undefined });
            await this.awaitIdle(provider);
          }
        };
        await waitIfBusy();

        // A cold PATH candidate may fail the SDK handshake. Compare the runtime
        // that actually started, not the probe, when the owner asks to update.
        await inspected.meta.install?.prepare?.();
        const current = (await this.inspectProvider(provider)) ?? inspected;
        const available = await this.available(current, { channel });
        const latestBefore = available.latestVersion || cachedLatest;
        const { runtime } = available;

        // Re-check idle after async re-inspect / registry fetch so a newly started turn is never disturbed.
        await waitIfBusy();

        const beforeLaunch = async () => {
          if (this.stopped) throw new Error("Update cancelled: workspace is shutting down");
          if (!provider.cliResolver) return;
          const { selected } = await provider.cliResolver.scan();
          if (!selected || selected.bundled || selected.path !== inspected.copy.binaryPath || selected.realPath !== inspected.copy.realPath) {
            throw new Error("The selected command changed. Check it again before updating.");
          }
          if (this.providerBusy(provider)) throw new Error("The provider is busy again. Retry the update when it is idle.");
        };
        if (!current.plan.canUpdate || current.plan.command !== inspected.plan.command) throw new Error("The update changed. Check it again.");

        this.setJobState(provider.id, { state: "updating", message: `Updating ${provider.name}...`, error: undefined });
        try {
          if (current.plan.kind === "managed") {
            const comparison = compareCliVersions(current.installedVersion, latestBefore);
            const changeChannel = runtime && runtime.channel !== current.runtime.channel;
            if (available.reason) throw new Error(available.reason);
            if (!comparison.valid && !runtime?.latestVersion && !changeChannel) throw new Error("Could not determine a compatible SDK version.");
            if (comparison.updateAvailable || runtime?.updateAvailable || changeChannel) {
              await current.meta.install.update(comparison.updateAvailable ? latestBefore : null, waitIfBusy,
                runtime ? { version: runtime.updateAvailable ? runtime.latestVersion : null, channel: runtime.channel } : undefined);
            }
          } else {
            await this.executePlan(current.plan, provider, beforeLaunch);
          }
        } catch (error) {
          if (runtime) {
            // The channel can be saved even when its new runtime never started.
            const running = current.meta.runningRuntime?.() ?? current.runtime;
            const prior = this.byProvider.get(provider.id)?.runtime;
            const latest = runtime.channel === running.channel ? runtime.latestVersion : prior?.latestVersion;
            const kept = runtimeUpdate(running, latest);
            kept.fallbackReason = available.reason ?? `Couldn't apply the ${runtime.channel} update. Botkins kept the previous runtime.`;
            failedUpdate = { runtime: kept, sdkUpdateAvailable: available.sdkUpdateAvailable,
              updateAvailable: available.sdkUpdateAvailable || kept.updateAvailable };
          }
          throw new Error(plainUpdateError(provider.name, current.plan.prefix || current.copy.binaryPath, error));
        }

        // Re-check idle right before restarting so a turn that began during install finishes cleanly first.
        await waitIfBusy();

        // Restart the provider process and clear cached binary location so the new copy takes over.
        this.setJobState(provider.id, { state: "restarting", message: `Restarting ${provider.name}...`, error: undefined });
        // Managed providers already started and verified their candidate before committing it.
        if (current.plan.kind !== "managed") await provider.stop?.().catch(() => {});
        current.meta?.resetLocate?.();
        if (provider.cliResolver) {
          const { selected } = await provider.cliResolver.scan();
          if (!selected || selected.path !== current.copy.binaryPath || selected.bundled) throw new Error(`Could not start the updated copy of ${provider.name}. Check the selected path.`);
        }
        this.providers.invalidate(provider.id);

        // Respawn / re-probe status so long-lived app-servers boot on the newly installed binary.
        const statusAfter = await provider.status().catch(() => null);
        const verified = await this.inspectProvider(provider, { preferBinary: true });
        // An SDK's runtime reports a different version from the package we just installed.
        const afterVersion = current.plan.kind === "managed" ? verified?.installedVersion : parseVersion(statusAfter?.version) || verified?.installedVersion || "";
        if (current.plan.kind === "managed" && (!afterVersion || (latestBefore && semver.lt(afterVersion, latestBefore)))) {
          throw new Error(`Could not verify ${provider.name} SDK ${latestBefore}.`);
        }
        let afterRuntime;
        if (runtime) {
          const actual = semver.valid(statusAfter?.version) || verified?.runtime?.installedVersion;
          if (!actual || actual !== verified?.runtime?.installedVersion || runtime.channel !== verified.runtime.channel ||
              !meetsRuntimeFloor(actual, runtime.updateAvailable ? runtime.latestVersion : runtime.installedVersion, runtime.channel)) {
            throw new Error(`Could not verify the running ${provider.name} CLI runtime.`);
          }
          afterRuntime = runtimeUpdate(verified.runtime, runtime.latestVersion);
        }
        const afterPath = verified?.copy?.binaryPath ?? current.copy.binaryPath;
        const afterSource = verified?.copy?.binarySource ?? current.copy.binarySource;

        // If another older copy on PATH shadowed the newly installed copy, report it plainly.
        if (latestBefore && afterVersion) {
          const check = compareCliVersions(afterVersion, latestBefore);
          if (check.updateAvailable) {
            throw new Error(
              `Updated ${provider.name}, but Botkins is still running ${afterVersion}${afterPath ? " from " + afterPath : ""} (latest is ${latestBefore}). Check for duplicate copies on PATH.`,
            );
          }
        }

        // Refresh models for this provider so newly added models appear immediately everywhere.
        let modelCount = 0;
        let modelsRefreshed = false;
        try {
          const catalog = await this.afterUpdate(provider.id);
          modelsRefreshed = true;
          if (Array.isArray(catalog)) {
            modelCount = catalog.filter((m) => m.provider === provider.id && !m.virtual).length;
          }
        } catch (error) {
          console.error(provider.name + " post-update model refresh:", error?.message ?? error);
        }

        const latestFinal = runtime ? latestBefore : afterVersion || latestBefore;
        const compareFinal = compareCliVersions(afterVersion, latestFinal);
        this.checks.delete(provider.id);
        this.setJobState(provider.id, {
          ...(afterVersion && { installedVersion: afterVersion }),
          ...(latestFinal && { latestVersion: latestFinal }),
          updateAvailable: compareFinal.updateAvailable || !!afterRuntime?.updateAvailable,
          ...(afterRuntime && { runtime: afterRuntime, sdkUpdateAvailable: compareFinal.updateAvailable }),
          ...(afterPath && { binaryPath: afterPath }),
          binarySource: afterSource,
          canUpdate: verified?.plan?.canUpdate ?? true,
          checkedAt: Date.now(),
          updatedAt: Date.now(),
          state: "idle",
          message: undefined,
          error: undefined,
        });

        return {
          id: provider.id,
          name: provider.name,
          previousVersion,
          version: afterVersion || null,
          ...(afterRuntime && { runtime: afterRuntime }),
          binaryPath: afterPath,
          binarySource: afterSource,
          modelsRefreshed,
          modelCount,
        };
      } catch (error) {
        const message = String(error?.message ?? error ?? `Couldn't update ${provider.name}.`);
        if (failedUpdate) this.checks.delete(provider.id);
        this.setJobState(provider.id, {
          state: "error",
          ...failedUpdate,
          message: undefined,
          error: message,
        });
        throw error;
      } finally {
        if (this.jobs.get(provider.id) === job) this.jobs.delete(provider.id);
      }
    })();

    job.promise = runJob;
    // Prevent unhandled rejection when caller does not await (fire-and-forget UI tap); error state is already pushed via onChange.
    if (!wait) {
      runJob.catch(() => {});
      return {
        id: provider.id,
        name: provider.name,
        state: initialState,
        message: initialMessage,
      };
    }
    return runJob;
  }
}
