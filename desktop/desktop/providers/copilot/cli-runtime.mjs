import { readFileSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import semver from "semver";
import { cliEnv, findBinary, run, versionOf } from "../cli.mjs";

// The SDK's package version is unrelated to the CLI it ships. This is only the cold-start
// estimate. Once connected, status.get on the SDK client is authoritative.
export function bundledCliVersion(file = new URL("./cliVersion.js", import.meta.resolve("@microsoft/copilot-sdk"))) {
  try {
    return semver.valid(/\bCOPILOT_CLI_VERSION\s*=\s*["']([^"']+)/.exec(readFileSync(file, "utf8"))?.[1]) ?? "";
  } catch { return ""; }
}

export const runtimeTarget = () => {
  const os = process.platform === "linux" && !process.report.getReport().header.glibcVersionRuntime ? "linuxmusl" : process.platform;
  return `${os}-${process.arch}`;
};
export const executable = process.platform === "win32" ? "copilot.exe" : "copilot";
export const cliVersion = text => semver.valid(versionOf(text).replace(/\.+$/, "")) ?? "";

export function validRuntime(version, channel) {
  return typeof version === "string" && semver.valid(version) === version &&
    (channel === "prerelease" || (channel === "stable" && !semver.prerelease(version)));
}

// Prefer an already validated managed install on ties. Never let an old PATH entry
// downgrade the SDK. The SDK still negotiates protocol compatibility on start().
export function runtimeCandidates(bundled, channel, ...copies) {
  const eligible = copies.filter(copy => copy?.path && validRuntime(copy.version, channel) &&
    (!bundled || (semver.major(copy.version) === semver.major(bundled) && semver.gte(copy.version, bundled))));
  return [...eligible.sort((a, b) => semver.rcompare(a.version, b.version)), { source: "bundled", version: bundled }];
}

export async function discoverSystemCli({ locate = findBinary, probe = run } = {}) {
  const override = process.env.COPILOT_CLI_PATH;
  const file = await locate("copilot", { override: override && isAbsolute(override) ? override : undefined });
  // A project's local executable must never become the host's account-bearing runtime.
  if (!file || !isAbsolute(file) || /[/\\]node_modules[/\\]\.bin[/\\]/i.test(file)) return null;
  let path = await realpath(file);
  // npm's Windows shim needs a shell, and its JS loader can select another copy. Use
  // the signed platform binary beside the loader instead, on all supported platforms.
  if (/[/\\]npm-loader\.js$/i.test(path) || /\.(cmd|bat)$/i.test(path)) {
    const base = /\.js$/i.test(path) ? dirname(path) : join(dirname(path), "node_modules", "@github", "copilot");
    const pkg = `copilot-${runtimeTarget()}`;
    const nested = join(base, "node_modules", "@github", pkg, executable);
    path = await realpath(nested).catch(() => realpath(join(dirname(base), pkg, executable)));
  }
  const { PATH } = await cliEnv();
  const env = { PATH, ...(process.platform === "win32" && { SystemRoot: process.env.SystemRoot }) };
  const result = await probe(path, ["--version", "--no-auto-update"], { env, timeoutMs: 5000 });
  const output = result.stdout || result.stderr;
  const version = cliVersion(output);
  if (result.code !== 0 || !version || !/\bGitHub Copilot\b/i.test(output)) return null;
  return { source: "system", path, version };
}
