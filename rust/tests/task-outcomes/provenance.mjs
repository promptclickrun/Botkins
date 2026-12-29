// Offline run identity. Keep paths, shell arguments and environment values
// out of the report. The digest of a launcher does not prove the version
// of an interpreter, an extension or a dynamic dependency behind it.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { access, readFile } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export async function fingerprint(path) {
  const sha = createHash("sha256");
  for await (const block of createReadStream(path)) sha.update(block);
  return sha.digest("hex");
}

const directory = fileURLToPath(new URL(".", import.meta.url));
const phoneFiles = [
  "package-lock.json",
  "src/features/chat/turn.ts",
  "src/link/client.ts",
  "link-host/device.mjs",
  ...["calendar", "home", "policy", "run", "shape", "tools"].map((name) => "src/device/" + name + ".ts"),
];
const originalPhone = (name) => name === "phone-original" || name.startsWith("warm-");
const protocols = [
  "comparison.json",
  "comparison-sources.json",
  "log-preview.json",
  "log-sources.json",
  "contract.json",
  "development.sha256",
  "expansion.json",
  "portable.json",
  "reference.json",
  "warm.json",
  "instruction-changes.json",
  "consent.json",
  "../../../contracts/answer-delivery.json",
  "../../../desktop/test/outcome-surface.mjs",
  "../../../desktop/package-lock.json",
  "../../../desktop/src/chatTimeline.ts",
  "../../../desktop/src/ChatView.tsx",
  "../../../desktop/src/app.tsx",
  "../../../desktop/src/completionScroll.ts",
  "../../../desktop/src/windowHistory.ts",
  "../../../mobile/src/features/chat/ChatScreen.tsx",
  "../../../mobile/src/features/chat/completion.ts",
  "../../../desktop/src/shared/answerParts.ts",
  "../../../desktop/src/shared/answerTiming.ts",
  ...phoneFiles.map((path) => "../../../mobile/" + path),
  "../../../mobile/src/device/agenda.ts",
  "../parity/lib.mjs",
  ...(
    "suite provenance agenda-link answer-cases answer-pages multipart botkins calendar-request cases compare competitors consent-link consent-server desktop-replay discovery display evidence expansion expansion-link " +
    "expansion-server fixture home-case home-link instruction-check instruction-link ledger mcp-pilot native-pilot phone-replay portable portable-oracle portable-policy portable-service primary-check " +
    "project projection-pilot read-pilot reference repo-replay terminal timing-pilot warm workloads"
  )
    .split(" ")
    .map((name) => name + ".mjs"),
];
export const protocol = () => digestFiles(directory, protocols);
async function digestFiles(base, paths) {
  const sum = createHash("sha256");
  for (const name of paths) {
    const data = await readFile(resolve(base, name));
    sum.update(JSON.stringify([name, data.length])).update(data);
  }
  return sum.digest("hex");
}

// Run Cargo once, outside every timed region. A later Cargo invocation may
// give another executable even with identical flags and package names.
export function releaseNative() {
  const raw = execFileSync(
    "cargo",
    ["test", "--locked", "--release", "-p", "bk-next", "--test", "native", "--no-run", "--message-format=json-render-diagnostics"],
    {
      cwd: resolve(directory, "../.."),
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "inherit"],
    },
  );
  const built = raw
    .trim()
    .split("\n")
    .map(JSON.parse)
    .filter((line) => line.reason === "compiler-artifact" && line.target?.name === "native" && line.target.kind.includes("test") && line.executable);
  assert.equal(built.length, 1, "expected one release native test executable");
  return built[0].executable;
}

const rivals = ["oppi", "pi", "hermes", "codex", "openclaw"];
async function external(name, env) {
  const custom = env["OUTCOMES_" + name.toUpperCase()];
  if (custom && isAbsolute(custom)) return fingerprint(custom);
  const command = custom || name;
  assert(!command.includes("/"), "Use an absolute path for " + name);
  for (const folder of (env.PATH ?? "").split(delimiter)) {
    if (!folder) continue;
    const file = join(folder, command);
    try {
      await access(file, constants.X_OK);
    } catch {
      continue;
    }
    return fingerprint(file);
  }
  throw Error("Supply the installed CLI for " + name);
}

export async function capture(work, env = process.env) {
  const programs = {};
  if (work.some((p) => !p.script.endsWith("-pilot"))) {
    for (const [key, exe] of [
      ["control", env.OUTCOMES_CONTROL],
      ["candidate", env.OUTCOMES_BOTKINS],
    ]) {
      assert(exe, "Supply the two built hosts");
      programs[key] = await fingerprint(exe);
      programs[key + "Exec"] = await fingerprint(join(dirname(exe), "bk-exec"));
      if (work.some((p) => p.name === "terminal")) programs[key + "CLI"] = await fingerprint(join(dirname(exe), "botkins"));
    }
    assert.notEqual(programs.control, programs.candidate, "Both hosts are the same build");
  }
  if (work.some((p) => originalPhone(p.name))) {
    assert(env.OUTCOMES_CONTROL_MOBILE, "Supply the original mobile tree");
    programs.controlMobile = await digestFiles(env.OUTCOMES_CONTROL_MOBILE, phoneFiles);
  }
  if (work.some((p) => p.script.endsWith("-pilot"))) programs.native = await fingerprint(env.OUTCOMES_NATIVE_TEST);
  if (work.some((p) => ["rivals", "portable"].includes(p.name))) {
    for (const name of rivals) programs[name] = await external(name, env);
  }
  return { node: process.version, system: process.platform, arch: process.arch, cpus: availableParallelism(), protocol: await protocol(), programs };
}

const hash = (value) => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
// Check the union of separately run groups. A native-only result need not
// provide the CLI builds, but any shared fields must match exactly.
export function joinedRuns(runs, nativeProbes) {
  let environment;
  const programs = new Map();
  for (const run of runs) {
    const { node, system, arch, cpus, protocol } = run;
    assert(
      [node, system, arch].every((x) => typeof x === "string" && x.length) && Number.isSafeInteger(cpus) && cpus > 0 && hash(protocol),
      "incomplete run identity",
    );
    const settings = { node, system, arch, cpus, protocol };
    environment ??= settings;
    assert.deepEqual(settings, environment, "mixed runtime or fixture versions");
    assert(run.records?.length, "empty probe group");
    const required = new Set();
    for (const { name } of run.records) {
      if (originalPhone(name)) required.add("controlMobile");
      if (nativeProbes.has(name)) required.add("native");
      else
        for (const key of ["control", "candidate"]) {
          required.add(key);
          required.add(key + "Exec");
          if (name === "terminal") required.add(key + "CLI");
        }
      if (name === "rivals" || name === "portable") for (const key of rivals) required.add(key);
    }
    for (const key of required) {
      const value = run.programs?.[key];
      assert(hash(value), "missing program identity for " + key);
      if (programs.has(key)) assert.equal(value, programs.get(key), "mixed program for " + key);
      programs.set(key, value);
    }
  }
  assert(environment && programs.get("control") !== programs.get("candidate"), "mixed or missing binaries");
  return { ...environment, programs: Object.fromEntries(programs) };
}
