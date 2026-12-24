// Building and staging the host program (scripts/build-host.mjs). Nothing is built here: `run` is a fake.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { buildCommand, buildHost, builtPath, programName, stageHost, tripleFor } from "../scripts/build-host.mjs";
import { linuxBuild } from "../scripts/package-linux.mjs";
import { macBuild } from "../scripts/package-mac.mjs";
import { appModules, packageFolders, stageApp } from "../scripts/stage-app.mjs";

test("a platform and architecture are Rust's target names, and others are refused in plain words", () => {
  assert.equal(tripleFor("darwin", "arm64"), "aarch64-apple-darwin");
  assert.equal(tripleFor("darwin", "x64"), "x86_64-apple-darwin");
  assert.equal(tripleFor("linux", "x64"), "x86_64-unknown-linux-gnu");
  assert.equal(tripleFor("win32", "x64"), "x86_64-pc-windows-msvc");
  assert.throws(() => tripleFor("freebsd", "x64"), /no Botkins host for freebsd on x64/);
  assert.equal(programName("win32"), "botkins-host.exe");
  assert.equal(programName("darwin"), "botkins-host");
});

test("the built program is beside the host's own build, or in a folder of the target's name", () => {
  const current = { platform: "darwin", arch: "arm64" };
  assert.equal(builtPath({ platform: "darwin", arch: "arm64", rust: "/r", current }), join("/r", "target", "release", "botkins-host"));
  assert.equal(builtPath({ platform: "darwin", arch: "x64", rust: "/r", current }), join("/r", "target", "x86_64-apple-darwin", "release", "botkins-host"));
  assert.equal(builtPath({ platform: "win32", arch: "x64", rust: "/r", current }), join("/r", "target", "x86_64-pc-windows-msvc", "release", "botkins-host.exe"));
});

test("another system's host is built with that system's tools, and a Mac's only on a Mac", () => {
  const mac = { platform: "darwin", arch: "arm64" };
  assert.deepEqual(buildCommand({ platform: "darwin", arch: "arm64", current: mac }), { command: ["build"], target: [] });
  assert.deepEqual(buildCommand({ platform: "darwin", arch: "x64", current: mac }), { command: ["build"], target: ["--target", "x86_64-apple-darwin"] });
  const linux = buildCommand({ platform: "linux", arch: "x64", current: mac });
  assert.deepEqual([linux.command, linux.target], [["zigbuild"], ["--target", "x86_64-unknown-linux-gnu.2.28"]]);
  const windows = buildCommand({ platform: "win32", arch: "x64", current: mac });
  assert.deepEqual([windows.command, windows.target], [["xwin", "build"], ["--target", "x86_64-pc-windows-msvc"]]);
  assert.throws(() => buildCommand({ platform: "darwin", arch: "arm64", current: { platform: "linux", arch: "x64" } }), /built on a Mac/);
});

test("the host and the programs beside it are built in release, locked, and for the target when it is not this computer", () => {
  const calls = [];
  const dir = mkdtempSync(join(tmpdir(), "bk-pack-"));
  try {
    const other = process.arch === "arm64" ? "x64" : "arm64";
    const { command: words, target } = buildCommand({ platform: "linux", arch: other });
    assert.throws(() => buildHost({ platform: "linux", arch: other, rust: dir, run: (...args) => calls.push(args), log() {} }), /did not make/);
    const [command, args, options] = calls[0];
    assert.equal(command, "cargo");
    const programs = ["-p", "bk-host", "--bin", "botkins-host", "-p", "bk-compute", "--bin", "bk-exec", "-p", "bk-cli", "--bin", "botkins"];
    assert.deepEqual(args, [...words, "--release", "--locked", ...programs, "--target-dir", join(dir, "target"), ...target]);
    assert.equal(options.cwd, dir);
    const failing = () => { throw new Error("no such command: zigbuild"); };
    assert.throws(() => buildHost({ platform: "linux", arch: other, rust: dir, run: failing, log() {} }), /needs cargo-zigbuild and Zig/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a host that is already built is staged as it is, and nothing is built", () => {
  const dir = mkdtempSync(join(tmpdir(), "bk-pack-"));
  try {
    const source = join(dir, "built");
    writeFileSync(source, "#!host 1.2.3");
    for (const beside of ["bk-exec", "botkins"]) writeFileSync(join(dir, beside), "#!" + beside + " 1.2.3");
    let built = false;
    const target = stageHost({ platform: "linux", arch: "x64", destDir: join(dir, "out", "host"), env: { BOTKINS_HOST_BIN: source }, build: () => (built = true), version: "1.2.3", log() {} });
    // One name for several targets, as a release packages them.
    const several = join(dir, "x86_64-unknown-linux-gnu");
    mkdirSync(several, { recursive: true });
    for (const name of ["botkins-host", "bk-exec", "botkins"]) writeFileSync(join(several, name), "1.2.3 for x64: " + name);
    const chosen = stageHost({ platform: "linux", arch: "x64", destDir: join(dir, "out", "x64"), env: { BOTKINS_HOST_BIN: join(dir, "{triple}", "botkins-host") }, build: () => (built = true), version: "1.2.3", log() {} });
    assert.equal(readFileSync(chosen, "utf8"), "1.2.3 for x64: botkins-host");
    // They say their version themselves: programs of another one are never packaged.
    assert.throws(() => stageHost({ platform: "linux", arch: "x64", destDir: join(dir, "out", "new"), env: { BOTKINS_HOST_BIN: source }, version: "1.2.4", log() {} }), /not built as version 1\.2\.4/);
    assert.equal(existsSync(join(dir, "out", "new")), false);
    assert.equal(built, false);
    assert.equal(target, join(dir, "out", "host", "botkins-host"));
    assert.equal(readFileSync(target, "utf8"), "#!host 1.2.3");
    for (const path of [target, join(dir, "out", "host", "bk-exec"), join(dir, "out", "host", "botkins")]) assert.equal(statSync(path).mode & 0o111, 0o111, "it can be run");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Windows gets no command line: it has no control socket to talk to", () => {
  const dir = mkdtempSync(join(tmpdir(), "bk-pack-"));
  try {
    for (const program of ["botkins-host.exe", "bk-exec.exe"]) writeFileSync(join(dir, program), "MZ");
    const target = stageHost({ platform: "win32", arch: "x64", destDir: join(dir, "out"), env: { BOTKINS_HOST_BIN: join(dir, "botkins-host.exe") }, version: "MZ", log() {} });
    assert.equal(target, join(dir, "out", "botkins-host.exe"));
    assert.deepEqual([existsSync(join(dir, "out", "bk-exec.exe")), existsSync(join(dir, "out", "botkins.exe"))], [true, false]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a host or a program beside it that is not there is said so, and nothing is staged", () => {
  const dir = mkdtempSync(join(tmpdir(), "bk-pack-"));
  try {
    const stage = () => stageHost({ platform: "linux", arch: "x64", destDir: join(dir, "out"), env: { BOTKINS_HOST_BIN: join(dir, "host") }, log() {} });
    assert.throws(stage, /missing: .*host$/);
    writeFileSync(join(dir, "host"), "#!host");
    assert.throws(stage, /missing: .*bk-exec$/);
    assert.equal(existsSync(join(dir, "out")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A folder with these files in it. */
const folder = (t, files) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "bk-pack-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), typeof text === "string" ? text : JSON.stringify(text));
  }
  return dir;
};
const inside = (dir) => readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => relative(dir, join(entry.parentPath, entry.name)).split(sep).join("/")).sort();

test("the app's package has what the shell imports or opens by name, and no JavaScript host", () => {
  const { files, packages } = appModules();
  for (const file of ["desktop/start.mjs", "desktop/shell/main.mjs", "desktop/preload.cjs", "desktop/app-preload.cjs", "desktop/host/screen-recorder.html", "desktop/themes.json", "shared/windowLists.mjs"]) assert.ok(files.includes(file), file);
  for (const file of ["desktop/main.mjs", "desktop/runtime.mjs", "desktop/workspace.mjs"]) assert.ok(!files.includes(file), file);
  assert.deepEqual(packages, ["electron-updater", "koffi", "mime", "semver"]);
  const { dependencies } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  for (const name of packages) assert.ok(dependencies[name], name);
});

test("a staged app is whole: its page, its modules, what the host reads, and the Copilot runtime beside it", (t) => {
  const root = folder(t, {
    "package.json": { name: "app", version: "1.2.3", scripts: { x: "y" }, bin: { x: "y" }, dependencies: { used: "1.0.0", idle: "2.0.0" }, devDependencies: { electron: "42.0.0", vite: "1.0.0" }, build: { appId: "a" } },
    "dist/index.html": "<html>",
    "assets/icon-mac.png": "png",
    "build/entitlements.mac.plist": "plist",
    "desktop/start.mjs": 'import { app } from "electron";\nif (app) await import(1 ? "./shell/main.mjs" : "./main.mjs");',
    "desktop/main.mjs": 'import "idle";',
    "desktop/shell/main.mjs": 'import used from "used";\nimport { one } from "../one.mjs";\nconst here = (path) => path;\nexport default [used, one, here("preload.cjs"), new URL("../page.html", import.meta.url), new URL("../../dist/index.html", import.meta.url)];',
    "desktop/one.mjs": "export const one = 1;",
    "desktop/page.html": "<p>",
    "desktop/preload.cjs": 'require("electron");',
    "desktop/idle.mjs": 'import "idle";',
    "desktop/skills/s/SKILL.md": "skill",
    ...Object.fromEntries(["customize.js", "motion/m.json", "avatars/a.json"].map((name) => ["design/botkins-kit/" + name, "{}"])),
    "node_modules/used/package.json": { name: "used", main: "index.js", dependencies: { deep: "1.0.0", shared: "2.0.0" } },
    "node_modules/used/index.js": "",
    "node_modules/used/node_modules/shared/package.json": { name: "shared", version: "2.0.0" },
    "node_modules/shared/package.json": { name: "shared", version: "1.0.0" },
    "node_modules/deep/package.json": { name: "deep" },
    "node_modules/idle/package.json": { name: "idle" },
    "node_modules/@microsoft/copilot-sdk/package.json": { name: "@microsoft/copilot-sdk", version: "2.0.0" },
    "node_modules/@microsoft/copilot-sdk/dist/cliVersion.js": "v",
    "node_modules/@microsoft/copilot-sdk/dist/index.js": "not used",
    "node_modules/@microsoft/copilot-sdk-linux-x64/package.json": { name: "x" },
    "node_modules/@microsoft/copilot-sdk-linux-x64/prebuilds/linux-x64/copilot-runtime": "program",
  });
  const stage = folder(t, {});
  const modules = join(root, "node_modules");
  stageApp({ stage, modules, platform: "linux", arch: "x64", updates: false, build: { appId: "a" }, root });
  assert.deepEqual(inside(stage), [
    "assets/icon-mac.png", "build/entitlements.mac.plist", "design/botkins-kit/avatars/a.json", "design/botkins-kit/customize.js", "design/botkins-kit/motion/m.json",
    "desktop/one.mjs", "desktop/page.html", "desktop/preload.cjs", "desktop/shell/main.mjs", "desktop/skills/s/SKILL.md", "desktop/start.mjs", "dist/index.html",
    "node_modules/deep/package.json", "node_modules/used/index.js", "node_modules/used/node_modules/shared/package.json", "node_modules/used/package.json", "package.json",
    "resources/node_modules/@microsoft/copilot-sdk-linux-x64/package.json", "resources/node_modules/@microsoft/copilot-sdk-linux-x64/prebuilds/linux-x64/copilot-runtime",
    "resources/node_modules/@microsoft/copilot-sdk/dist/cliVersion.js", "resources/node_modules/@microsoft/copilot-sdk/package.json",
  ]);
  const pkg = JSON.parse(readFileSync(join(stage, "package.json"), "utf8"));
  assert.deepEqual([pkg.version, pkg.updates, pkg.dependencies, pkg.devDependencies, pkg.scripts, pkg.bin], ["1.2.3", false, { used: "1.0.0" }, { electron: "42.0.0" }, undefined, undefined]);
  assert.deepEqual(pkg.build, { appId: "a", files: ["dist/**", "desktop/**", "design/**", "package.json"] });
  assert.throws(() => stageApp({ stage: folder(t, {}), modules, platform: "win32", arch: "x64", build: {}, root }), /Copilot runtime for win32 on x64/);
  assert.throws(() => packageFolders(["gone"], modules), /gone is not installed/);
});

test("koffi goes into the Windows package with its program for that system, and into no other", (t) => {
  const root = folder(t, {
    "package.json": { name: "app", version: "1.2.3", dependencies: { koffi: "1.0.0" }, devDependencies: { electron: "42.0.0" } },
    "dist/index.html": "<html>",
    "assets/icon.png": "png",
    "build/entitlements.mac.plist": "plist",
    "desktop/start.mjs": 'import { createRequire } from "node:module";\nexport default () => createRequire(import.meta.url)("koffi");',
    "desktop/preload.cjs": "",
    "desktop/skills/s/SKILL.md": "skill",
    ...Object.fromEntries(["customize.js", "motion/m.json", "avatars/a.json"].map((name) => ["design/botkins-kit/" + name, "{}"])),
    "node_modules/koffi/package.json": { name: "koffi", optionalDependencies: { "@koromix/koffi-win32-x64": "1.0.0", "@koromix/koffi-darwin-arm64": "1.0.0" } },
    // As `npm ci --os=win32` leaves it: the other systems' programs aren't there.
    "node_modules/@koromix/koffi-win32-x64/package.json": { name: "@koromix/koffi-win32-x64" },
    "node_modules/@microsoft/copilot-sdk-win32-x64/package.json": { name: "x" },
    "node_modules/@microsoft/copilot-sdk-darwin-arm64/package.json": { name: "x" },
  });
  const staged = (platform, arch) => {
    const stage = folder(t, {});
    stageApp({ stage, modules: join(root, "node_modules"), platform, arch, build: {}, root });
    return [inside(stage).filter((path) => path.startsWith("node_modules/")), JSON.parse(readFileSync(join(stage, "package.json"), "utf8")).dependencies];
  };
  assert.deepEqual(staged("win32", "x64"), [["node_modules/@koromix/koffi-win32-x64/package.json", "node_modules/koffi/package.json"], { koffi: "1.0.0" }]);
  assert.deepEqual(staged("darwin", "arm64"), [[], {}]);
});

test("a Mac package that isn't notarized never replaces itself, and one that isn't signed names no certificate", () => {
  const build = { appId: "a", directories: { output: "x" }, mac: { target: "zip", notarize: true, forceCodeSigning: true } };
  const settings = (options) => macBuild(build, { output: "/out", ...options });
  assert.deepEqual([settings({}).mac, settings({}).directories.output], [{ target: "zip", notarize: true, forceCodeSigning: true }, "/out"]);
  assert.equal(settings({ notarize: false }).mac.notarize, false);
  assert.deepEqual(settings({ sign: false }).mac, { target: "zip", notarize: false, forceCodeSigning: false, identity: "-" });
});

test("the arm64 AppImage is built with a runtime that needs no development library, and x64's stays", () => {
  const build = { appId: "a", directories: { output: "x" }, mac: { target: "zip" } };
  const arm = linuxBuild(build, { arch: "arm64", output: "/out" });
  assert.deepEqual([arm.toolsets, arm.appImage.executableArgs, arm.directories.output], [{ appimage: "1.0.3" }, ["--no-sandbox"], "/out"]);
  const x64 = linuxBuild(build, { arch: "x64", output: "/out" });
  assert.deepEqual([x64.toolsets, x64.appImage, x64.mac], [undefined, undefined, { target: "zip" }]);
  assert.equal(build.directories.output, "x", "the settings it was given are unchanged");
});

test("the package takes the host from resources/host, where the shell looks first", async () => {
  const { hostBinary } = await import("../desktop/shell/host-process.mjs");
  const exe = process.platform === "win32" ? "botkins-host.exe" : "botkins-host";
  const found = hostBinary({ env: {}, resourcesPath: "/App/Contents/Resources", repo: "/nowhere/", exists: (path) => path === join("/App/Contents/Resources", "host", exe) });
  assert.equal(found, join("/App/Contents/Resources", "host", exe));
});

test("everything the app's own process names is a file that can be packaged", () => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const { files } = appModules();
  assert.ok(files.length > 40);
  assert.deepEqual(files.filter((file) => !statSync(join(root, file)).isFile()), [], "a call like here(\"name\") is read as a file beside the app");
});
