import { createHash, randomUUID } from "node:crypto";
import { createWriteStream, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";
import { extract } from "tar";
import semver from "semver";

const name = "@microsoft/copilot-sdk";
const bundled = JSON.parse(readFileSync(new URL("../package.json", import.meta.resolve(name)), "utf8")).version;
const stable = (v) => typeof v === "string" && semver.valid(v) === v && !semver.prerelease(v) && !v.includes("+");
const registry = "https://registry.npmjs.org";

// Microsoft's v2 SDK pins its dependencies exactly. Resolve only this known graph, never
// execute lifecycle scripts or rely on npm, a shell, or writable application resources.
async function unpack(root, pkg, version, fetchImpl) {
  if (!stable(version)) throw new Error(`Expected an exact version for ${pkg}.`);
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
    return { version, sdk };
  }

  async current() {
    const version = await readFile(this.pointer, "utf8").catch(() => null);
    if (!version) return null;
    try { return await this.load(version); }
    catch { await this.reset().catch(() => {}); return null; }
  }

  async install(version) {
    if (!this.compatible(version)) throw new Error("Expected a newer compatible Copilot SDK.");
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const stage = await mkdtemp(join(this.root, ".install-"));
    try {
      const get = (pkg, v) => unpack(stage, pkg, v, this.fetch);
      const manifest = await get(name, version);
      const { platform, arch } = process;
      const os = platform === "linux" && !process.report.getReport().header.glibcVersionRuntime ? "linuxmusl" : platform;
      const runtime = `${name}-${os}-${arch}`;
      if (manifest.optionalDependencies?.[runtime] !== version) throw new Error(`No matching Copilot runtime for ${os}-${arch}.`);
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
      if (await readFile(this.pointer, "utf8").catch(() => null) === version) return await this.load(version);
      await rm(dest, { recursive: true, force: true });
      await rename(stage, dest);
      return await this.load(version);
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
  }

  async activate(version) {
    await this.load(version);
    const tmp = join(this.root, randomUUID());
    try {
      await writeFile(tmp, version, { flag: "wx" });
      await rename(tmp, this.pointer);
    } finally { await rm(tmp, { force: true }).catch(() => {}); }
    // The application bundle is always available for recovery.
    for (const old of await readdir(this.root).catch(() => [])) {
      if (stable(old) && old !== version) await rm(join(this.root, old), { recursive: true, force: true }).catch(() => {});
    }
  }

  async reset() { await rm(this.pointer, { force: true }); }
}
