import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { expectedFiles } from "../scripts/check-release.mjs";
import { packageRelease, uploadDraft } from "../scripts/release-draft.mjs";

const version = "1.2.3";
const desktop = "Botkins-1.2.3-win.zip";
const terminal = "botkins-terminal-1.2.3-linux-x64.tar.gz";
const names = expectedFiles(version).map(file => file.name);
const local = {
  paths: new Map(names.map(name => [name, "/fixture/" + name])),
  files: new Map(names.map((name, i) => [name, i.toString(16).repeat(64)])),
};
function fixture({ existing = false, published = false, rejectGate = false } = {}) {
  const calls = [];
  const assets = [];
  let draft = existing;
  const run = (tool, args) => {
    calls.push([tool, args]);
    if (tool === process.execPath) {
      if (rejectGate) throw Error("Release signature failed");
      return "";
    }
    assert.equal(tool, "gh");
    const action = args[1];
    if (action === "list") return JSON.stringify(draft || published ? [{ tagName: "v" + version, isDraft: !published }] : []);
    if (action === "create") {
      assert.ok(args.includes("--draft") && args.includes("--verify-tag"));
      draft = true;
    } else if (action === "view") {
      return JSON.stringify({ isDraft: draft, assets });
    } else if (action === "upload") {
      assert.ok(draft && !published);
      assert.ok(!args.includes("--clobber"));
      for (const name of names.filter(n => args.includes(local.paths.get(n)))) {
        assets.push({ name, digest: "sha256:" + local.files.get(name), state: "uploaded" });
      }
    } else assert.fail("Unexpected release action " + action);
    return "";
  };
  return { calls, assets, run };
}
function prepare(mock, overrides = {}) {
  return uploadDraft({ version, names, local, run: mock.run, ...overrides });
}
test("uploads installer and terminal assets and ends by checking the GitHub draft", () => {
  const mock = fixture();
  prepare(mock);
  assert.deepEqual(mock.assets.map(a => a.name), names);
  assert.equal(names.filter(name => name.startsWith("botkins-terminal-")).length, 4);
  assert.ok(names.includes("install.sh"));
  assert.deepEqual(mock.calls.at(-1), [process.execPath, ["scripts/check-release.mjs", version]]);
});
test("a preview's draft is a prerelease that can never be the latest", () => {
  const calls = [];
  const run = (tool, args) => {
    calls.push(args);
    if (args[1] === "list") return "[]";
    if (args[1] === "view") return JSON.stringify({ isDraft: true, assets: [] });
    return "";
  };
  uploadDraft({ version: "1.2.4-preview.1", names: [], local, run });
  const create = calls.find((args) => args[1] === "create");
  assert.ok(create.includes("--prerelease") && create.includes("--latest=false") && create.includes("--draft"));
});
test("a missing terminal build stops before a draft is created", () => {
  const mock = fixture();
  const partial = { ...local, paths: new Map(local.paths) };
  partial.paths.delete(terminal);
  assert.throws(() => prepare(mock, { local: partial }), /linux-x64/);
  assert.equal(mock.calls.length, 0);
});
test("a failed draft gate fails the command and the release stays a draft", () => {
  const mock = fixture({ rejectGate: true });
  assert.throws(() => prepare(mock), /signature failed/);
  assert.ok(!mock.calls.some(([, args]) => args.includes("--latest")));
});
test("a retry keeps matching assets and rejects different bytes and a published version", () => {
  const mock = fixture({ existing: true });
  mock.assets.push({ name: desktop, digest: "sha256:" + local.files.get(desktop), state: "uploaded" });
  prepare(mock);
  assert.ok(!mock.calls.find(([, args]) => args[1] === "upload")[1].includes(local.paths.get(desktop)));
  mock.assets[0].digest = "sha256:" + "f".repeat(64);
  assert.throws(() => prepare(mock), /different|match/i);
  assert.throws(() => prepare(fixture({ published: true })), /published/i);
});

function packaging({ failBuild = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), "botkins-release-draft-"));
  const calls = [];
  const builds = [];
  const packaged = new Map();
  const hashes = (dir) => Object.fromEntries(readdirSync(dir).sort().map(name => [name, createHash("sha256").update(readFileSync(join(dir, name))).digest("hex")]));
  // A stale renderer from an earlier tag must never reach a package.
  mkdirSync(join(root, "dist"));
  writeFileSync(join(root, "dist", "stale.js"), "old tag");
  const run = (tool, args) => {
    calls.push([tool, args]);
    if (tool === "npm") {
      assert.deepEqual(args, ["run", "build"]);
      assert.ok(!existsSync(join(root, "dist")), "the release build starts without an old dist");
      if (failBuild) throw Error("vite build failed");
      builds.push(builds.length);
      mkdirSync(join(root, "dist"));
      writeFileSync(join(root, "dist", "index.html"), "<script src=app.js>");
      writeFileSync(join(root, "dist", "app.js"), "renderer " + builds.length);
      return "";
    }
    assert.equal(tool, process.execPath);
    const target = args.includes("--mac") ? "mac" : basename(args[0]).replace(/^package-|\.mjs$/g, "");
    packaged.set(target, hashes(join(root, "dist")));
    mkdirSync(join(root, "release", version), { recursive: true });
    return "";
  };
  return { root, calls, builds, packaged, run, done: () => rmSync(root, { recursive: true, force: true }) };
}
process.env.npm_execpath ??= "/fixture/npm-cli.js";

test("a full release builds the renderer once and packages that same dist for every OS", () => {
  const mock = packaging();
  try {
    packageRelease({ root: mock.root, version, commit: "abc", run: mock.run });
    assert.equal(mock.builds.length, 1);
    assert.deepEqual([...mock.packaged.keys()], ["mac", "windows", "linux"]);
    const [mac, ...others] = mock.packaged.values();
    assert.deepEqual(Object.keys(mac), ["app.js", "index.html"]);
    for (const files of others) assert.deepEqual(files, mac);
    assert.ok(!mock.calls.some(([tool, args]) => tool === "npm" && args.some(arg => arg.startsWith("package"))), "no packager rebuilds dist");
    assert.equal(readFileSync(join(mock.root, "release", ".built-" + version), "utf8"), "abc");
  } finally { mock.done(); }
});

test("a failed renderer build stops before any packaging and leaves no receipt", () => {
  const mock = packaging({ failBuild: true });
  try {
    assert.throws(() => packageRelease({ root: mock.root, version, commit: "abc", run: mock.run }), /vite build failed/);
    assert.equal(mock.calls.length, 1);
    assert.equal(mock.packaged.size, 0);
    assert.ok(!existsSync(join(mock.root, "release", ".built-" + version)));
  } finally { mock.done(); }
});

test("resume builds nothing and needs the receipt of this commit", () => {
  const mock = packaging();
  try {
    const resume = (commit) => packageRelease({ root: mock.root, version, commit, resume: true, run: mock.run });
    assert.throws(() => resume("abc"), /Finish packaging/);
    mkdirSync(join(mock.root, "release", version), { recursive: true });
    writeFileSync(join(mock.root, "release", ".built-" + version), "abc");
    assert.throws(() => resume("def"), /Finish packaging/);
    resume("abc");
    assert.equal(mock.calls.length, 0);
    assert.throws(() => packageRelease({ root: mock.root, version, commit: "abc", run: mock.run }), /already has build output/);
    assert.equal(mock.calls.length, 0);
  } finally { mock.done(); }
});
