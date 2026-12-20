import { createHash, randomUUID } from "node:crypto";
import { constants, createWriteStream, readFileSync } from "node:fs";
import { access, chmod, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";
import { extract } from "tar";
import semver from "semver";
import { bundledCliVersion, discoverSystemCli, executable, runtimeTarget, validRuntime } from "./cli-runtime.mjs";

const name = "@microsoft/copilot-sdk";
const bundled = JSON.parse(readFileSync(new URL("../package.json", import.meta.resolve(name)), "utf8")).version;
const stable = (v) => typeof v === "string" && semver.valid(v) === v && !semver.prerelease(v) && !v.includes("+");
const registry = "https://registry.npmjs.org";

// Microsoft's v2 SDK pins its dependencies exactly. Resolve only this known graph, never
// execute lifecycle scripts or rely on npm, a shell, or writable application resources.
async function unpack(root, pkg, version, fetchImpl, channel = "stable") {
  if (!validRuntime(version, channel)) throw new Error(`Expected an exact version for ${pkg}.`);
  const options = { signal: AbortSignal.timeout(180_000), redirect: "error" };
  const meta = await fetchImpl(`${registry}/${pkg}/${version}`, options);
  if (!meta.ok) throw new Error(`Cannot fetch ${pkg} ${version} (${meta.status}).`);
  const { dist, name: published, version: actual } = await meta.json();
  const url = new URL(dist.tarball);
  if (published !== pkg || actual !== version || url.origin !== registry || !dist.integrity?.startsWith("sha512-")) {
    throw new Error(`Unexpected registry metadata for ${pkg}.`);
  }
  const archive = join(root, randomUUID() + ".tgz");
  const res = await fetchImpl(url, options);
  if (!res.ok) throw new Error(`Cannot download ${pkg} (${res.status}).`);
  const hash = createHash("sha512");
  await pipeline(res.body, async function* (chunks) {
    for await (const chunk of chunks) { hash.update(chunk); yield chunk; }
  }, createWriteStream(archive, { flags: "wx" }), { signal: options.signal });
  if (`sha512-${hash.digest("base64")}` !== dist.integrity) throw new Error(`Integrity check failed for ${pkg}.`);
  const cwd = join(root, "node_modules", pkg);
  await mkdir(cwd, { recursive: true });
  await extract({ file: archive, cwd, strip: 1, strict: true, preserveOwner: false,
    filter: (path, entry) => path.startsWith("package/") && ["File", "Directory"].includes(entry.type) });
  await rm(archive);
  const manifest = JSON.parse(await readFile(join(cwd, "package.json"), "utf8"));
  if (manifest.name !== pkg || manifest.version !== version) throw new Error(`Unexpected package: ${pkg}.`);
  return manifest;
}

export class CopilotSdkStore {
  constructor(baseDirectory, { fetchImpl = globalThis.fetch } = {}) {
    this.root = join(baseDirectory, "sdk");
    this.pointer = join(this.root, "active");
    this.runtimeRoot = join(baseDirectory, "cli");
    this.channel = "stable";
    this.runtime = null;
    this.fetch = fetchImpl;
  }

  compatible(version) {
    return stable(version) && semver.major(version) === semver.major(bundled) && semver.gt(version, bundled);
  }

  async load(version) {
    if (!this.compatible(version)) throw new Error("Expected a newer compatible Copilot SDK.");
    const dir = join(this.root, version, "node_modules", name);
    const manifest = JSON.parse(await readFile(join(dir, "package.json"), "utf8"));
    if (manifest.name !== name || manifest.version !== version) throw new Error("Unexpected Copilot SDK version.");
    const sdk = await import(pathToFileURL(join(dir, "dist/index.js")).href);
    for (const key of ["CopilotClient", "RuntimeConnection", "CopilotRequestHandler", "CopilotWebSocketHandler", "CopilotWebSocketCloseStatus", "convertMcpCallToolResult", "defineTool", "approveAll"]) {
      if (!sdk[key]) throw new Error(`Incompatible Copilot SDK: missing ${key}.`);
    }
    return { version, sdk, runtimeVersion: bundledCliVersion(join(dir, "dist/cliVersion.js")) };
  }

  async current() {
    this.channel = "stable";
    this.runtime = null;
    const raw = await readFile(this.pointer, "utf8").catch(() => null);
    if (!raw) return null;
    // #1169 stored just the SDK version. Never deserialize an executable path.
    try {
      if (stable(raw)) return await this.load(raw);
      const { sdk, runtime, channel } = JSON.parse(raw);
      if (!["stable", "prerelease"].includes(channel)) throw new Error("Invalid selection");
      this.channel = channel;
      this.runtime = validRuntime(runtime, this.channel) ? runtime : null;
      return sdk ? await this.load(sdk) : null;
    } catch { await this.reset().catch(() => {}); return null; }
  }

  system() { return discoverSystemCli(); }

  async managed(version = this.runtime, channel = this.channel) {
    if (!validRuntime(version, channel)) return null;
    const pkg = `@github/copilot-${runtimeTarget()}`;
    const dir = join(this.runtimeRoot, version, "node_modules", pkg);
    const path = join(dir, executable);
    try {
      const manifest = JSON.parse(await readFile(join(dir, "package.json"), "utf8"));
      if (manifest.name !== pkg || manifest.version !== version) return null;
      await access(path, constants.X_OK);
      return { source: "managed", path, version };
    } catch { return null; }
  }

  async installRuntime(version, channel) {
    if (!validRuntime(version, channel)) throw new Error("Invalid Copilot CLI version for this channel.");
    const installed = await this.managed(version, channel);
    if (installed) return installed;
    const target = runtimeTarget();
    const pkg = `@github/copilot-${target}`;
    await mkdir(this.runtimeRoot, { recursive: true, mode: 0o700 });
    const stage = await mkdtemp(join(this.runtimeRoot, ".install-"));
    try {
      const manifest = await unpack(stage, pkg, version, this.fetch, channel);
      if (manifest.bin?.[`copilot-${target}`] !== executable) throw new Error("Unexpected Copilot CLI package layout.");
      await chmod(join(stage, "node_modules", pkg, executable), 0o755);
      const dest = join(this.runtimeRoot, version);
      // Recheck after the download. An incomplete directory can survive a damaged
      // install, but a usable copy must never be removed under a running client.
      const existing = await this.managed(version, channel);
      if (existing) return existing;
      await rm(dest, { recursive: true, force: true });
      await rename(stage, dest);
      return { source: "managed", path: join(dest, "node_modules", pkg, executable), version };
    } finally { await rm(stage, { recursive: true, force: true }); }
  }

  async install(version) {
    if (!this.compatible(version)) throw new Error("Expected a newer compatible Copilot SDK.");
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const stage = await mkdtemp(join(this.root, ".install-"));
    try {
      const get = (pkg, v) => unpack(stage, pkg, v, this.fetch);
      const manifest = await get(name, version);
      const { platform, arch } = process;
      const runtime = `${name}-${runtimeTarget()}`;
      if (manifest.optionalDependencies?.[runtime] !== version) throw new Error(`No matching Copilot runtime for ${runtimeTarget()}.`);
      const allowed = new Set(["koffi", "lossless-json", "vscode-jsonrpc", "zod"]);
      for (const [pkg, v] of Object.entries(manifest.dependencies ?? {})) {
        if (!allowed.has(pkg)) throw new Error(`Unsupported Copilot SDK dependency: ${pkg}.`);
        const dep = await get(pkg, v);
        if (pkg === "koffi") {
          const native = `@koromix/koffi-${platform}-${arch}`;
          await get(native, dep.optionalDependencies?.[native]);
        }
      }
      await get(runtime, version);
      const dest = join(this.root, version);
      const saved = await readFile(this.pointer, "utf8").catch(() => null);
      if (saved === version || (saved?.startsWith("{") && JSON.parse(saved).sdk === version)) return await this.load(version);
      await rm(dest, { recursive: true, force: true });
      await rename(stage, dest);
      return await this.load(version);
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
  }

  async activate(version, { runtime = this.runtime, channel = this.channel } = {}) {
    if (version !== null) await this.load(version);
    if (!["stable", "prerelease"].includes(channel) || (runtime !== null && !validRuntime(runtime, channel))) {
      throw new Error("Invalid Copilot runtime selection.");
    }
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const tmp = join(this.root, randomUUID());
    try {
      await writeFile(tmp, JSON.stringify({ sdk: version, runtime, channel }), { flag: "wx", mode: 0o600 });
      await rename(tmp, this.pointer);
      this.channel = channel;
      this.runtime = runtime;
    } finally { await rm(tmp, { force: true }).catch(() => {}); }
  }

  // Only retire old copies after the previous client has actually stopped.
  async prune() {
    const raw = await readFile(this.pointer, "utf8").catch(() => null);
    if (!raw?.startsWith("{")) return;
    let selection;
    try { selection = JSON.parse(raw); } catch { return; }
    const { sdk: version, runtime } = selection;
    for (const old of await readdir(this.root).catch(() => [])) {
      if (stable(old) && old !== version) await rm(join(this.root, old), { recursive: true, force: true }).catch(() => {});
    }
    for (const old of await readdir(this.runtimeRoot).catch(() => [])) {
      if (validRuntime(old, "prerelease") && old !== runtime) await rm(join(this.runtimeRoot, old), { recursive: true, force: true }).catch(() => {});
    }
  }

  async reset() {
    if (this.runtime || this.channel !== "stable") return this.activate(null);
    await rm(this.pointer, { force: true });
  }
}
