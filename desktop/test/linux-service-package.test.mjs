// The Linux package holds what an administrator installs beside the app (desktop/linux-service). The
// app names these files by their path in itself, so a package without them gives a command that fails.
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { stageApp } from "../scripts/stage-app.mjs";

/** The files that 0.18.2's package held. */
const FILES = ["49-botkins-update.rules.example", "README.md", "botkins-release.asc", "botkins-update-helper.mjs", "botkins-update.service", "botkins-update@.service", "update.json.example"];
const OURS = fileURLToPath(new URL("../desktop/linux-service", import.meta.url));

/** The paths that the app prints for an administrator, read out of the words it prints (bk-host). */
function printed() {
  const host = readFileSync(new URL("../../rust/crates/bk-host/src/shell.rs", import.meta.url), "utf8");
  const start = host.indexOf("fn newer_helper(");
  const body = start < 0 ? "" : host.slice(start, host.indexOf("\n}\n", start));
  // In a package the app is resources/app, which is the staged folder and, in the checkout, desktop/.
  const [, folder] = body.match(/join\("resources\/app\/([^"]+)"\)/) ?? [];
  const names = [...body.matchAll(/quoted\("([^"]+)"\)/g)].map(([, name]) => name);
  // Both sentences name a file: the line that installs the helper, and the steps in the README.
  assert.ok(folder && names.length >= 2, "newer_helper in shell.rs no longer writes its paths this way: change how this test reads them");
  return names.map((name) => `${folder}/${name}`);
}

/** A package of the smallest app there is, with this checkout's linux-service files and those in `also`. */
function packageFor(t, platform, arch, also = []) {
  const temp = () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "bk-linux-")));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
  };
  const root = temp();
  const stage = temp();
  const files = {
    "package.json": JSON.stringify({ name: "app", version: "1.2.3", devDependencies: { electron: "42.0.0" } }),
    "dist/index.html": "<html>",
    "assets/icon-mac.png": "png",
    "build/entitlements.mac.plist": "plist",
    "desktop/start.mjs": 'import { app } from "electron";\nexport default app;',
    "desktop/preload.cjs": 'require("electron");',
    "desktop/skills/s/SKILL.md": "skill",
    "design/botkins-kit/customize.js": "{}",
    "design/botkins-kit/motion/m.json": "{}",
    "design/botkins-kit/avatars/a.json": "{}",
    [`node_modules/@microsoft/copilot-sdk-${platform}-${arch}/package.json`]: "{}",
  };
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), text);
  }
  cpSync(OURS, join(root, "desktop/linux-service"), { recursive: true });
  for (const path of also) cpSync(fileURLToPath(new URL(`../${path}`, import.meta.url)), join(root, path));
  stageApp({ stage, modules: join(root, "node_modules"), build: {}, platform, arch, root });
  return stage;
}

const held = (stage) => {
  try {
    return readdirSync(join(stage, "desktop/linux-service")).sort();
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
};

test("the Linux package holds the updater's files, as they are here", (t) => {
  const stage = packageFor(t, "linux", "x64");
  const names = held(stage);
  assert.deepEqual(names, readdirSync(OURS).sort(), "the whole folder");
  for (const name of FILES) assert.ok(names.includes(name), name);
  for (const name of names) assert.deepEqual(readFileSync(join(stage, "desktop/linux-service", name)), readFileSync(join(OURS, name)), name);
  // electron-builder takes the app's files from this list.
  assert.ok(JSON.parse(readFileSync(join(stage, "package.json"), "utf8")).build.files.includes("desktop/**"));
});

test("the files that the app names to an administrator are in the package", (t) => {
  const paths = printed();
  // Each is taken from where the checkout has it, so a file that moves is looked for where it went.
  const stage = packageFor(t, "linux", "arm64", paths);
  for (const path of paths) assert.ok(existsSync(join(stage, path)), `${path} is not in the Linux package`);
});

test("Mac and Windows packages don't hold them", (t) => {
  for (const [platform, arch] of [["darwin", "arm64"], ["win32", "x64"]]) assert.deepEqual(held(packageFor(t, platform, arch)), [], platform);
});
