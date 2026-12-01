import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { electronNodeExecutable } from "../desktop/electron-node.mjs";
import { launcher as piLauncher } from "../desktop/providers/pi/index.mjs";

const DESKTOP_ROOT = fileURLToPath(new URL("../desktop/", import.meta.url));

test("resolves the companion Electron Helper binary on macOS for packaged, renamed, and dev bundles", () => {
  const packaged = "/Applications/Botkins.app/Contents/MacOS/Botkins";
  const packagedHelper = "/Applications/Botkins.app/Contents/Frameworks/Botkins Helper.app/Contents/MacOS/Botkins Helper";
  assert.equal(
    electronNodeExecutable({ execPath: packaged, platform: "darwin", electron: true, exists: (p) => p === packagedHelper }),
    packagedHelper,
  );

  const renamed = "/Applications/Botkins Mini.app/Contents/MacOS/Botkins";
  const renamedHelper = "/Applications/Botkins Mini.app/Contents/Frameworks/Botkins Helper.app/Contents/MacOS/Botkins Helper";
  assert.equal(
    electronNodeExecutable({ execPath: renamed, platform: "darwin", electron: true, exists: (p) => p === renamedHelper }),
    renamedHelper,
  );

  const dev = "/Users/dev/Botkins/desktop/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron";
  const devHelper = "/Users/dev/Botkins/desktop/node_modules/electron/dist/Electron.app/Contents/Frameworks/Electron Helper.app/Contents/MacOS/Electron Helper";
  assert.equal(
    electronNodeExecutable({ execPath: dev, platform: "darwin", electron: true, exists: (p) => p === devHelper }),
    devHelper,
  );
});

test("falls back to Helper (Plugin), Electron Helper, or execPath when primary Helper is absent", () => {
  const packaged = "/Applications/Botkins.app/Contents/MacOS/Botkins";
  const pluginHelper = "/Applications/Botkins.app/Contents/Frameworks/Botkins Helper (Plugin).app/Contents/MacOS/Botkins Helper (Plugin)";
  const genericHelper = "/Applications/Botkins.app/Contents/Frameworks/Electron Helper.app/Contents/MacOS/Electron Helper";

  assert.equal(
    electronNodeExecutable({ execPath: packaged, platform: "darwin", electron: true, exists: (p) => p === pluginHelper }),
    pluginHelper,
  );
  assert.equal(
    electronNodeExecutable({ execPath: packaged, platform: "darwin", electron: true, exists: (p) => p === genericHelper }),
    genericHelper,
  );
  assert.equal(
    electronNodeExecutable({ execPath: packaged, platform: "darwin", electron: true, exists: () => false }),
    packaged,
  );
});

test("leaves Helper binaries, standalone Node, non-bundle paths, and non-macOS platforms untouched", () => {
  const helper = "/Applications/Botkins.app/Contents/Frameworks/Botkins Helper.app/Contents/MacOS/Botkins Helper";
  const packaged = "/Applications/Botkins.app/Contents/MacOS/Botkins";
  const always = () => true;

  assert.equal(electronNodeExecutable({ execPath: helper, platform: "darwin", electron: true, exists: always }), helper);
  assert.equal(electronNodeExecutable({ execPath: packaged, platform: "darwin", electron: false, exists: always }), packaged);
  assert.equal(electronNodeExecutable({ execPath: "/opt/homebrew/bin/node", platform: "darwin", electron: true, exists: always }), "/opt/homebrew/bin/node");
  assert.equal(electronNodeExecutable({ execPath: packaged, platform: "linux", electron: true, exists: always }), packaged);
  assert.equal(electronNodeExecutable({ execPath: "C:\\Program Files\\Botkins\\Botkins.exe", platform: "win32", electron: true, exists: always }), "C:\\Program Files\\Botkins\\Botkins.exe");
});

test("resolves Helper from the real filesystem layout on disk", (t) => {
  const root = mkdtempSync(join(tmpdir(), "bk-electron-node-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const execPath = join(root, "Botkins.app", "Contents", "MacOS", "Botkins");
  const helperPath = join(root, "Botkins.app", "Contents", "Frameworks", "Botkins Helper.app", "Contents", "MacOS", "Botkins Helper");
  mkdirSync(join(root, "Botkins.app", "Contents", "MacOS"), { recursive: true });
  mkdirSync(join(root, "Botkins.app", "Contents", "Frameworks", "Botkins Helper.app", "Contents", "MacOS"), { recursive: true });
  writeFileSync(execPath, "");
  writeFileSync(helperPath, "");

  assert.equal(
    electronNodeExecutable({ execPath: execPath.replaceAll("\\", "/"), platform: "darwin", electron: true }),
    helperPath.replaceAll("\\", "/"),
  );
});

test("Pi bundled launcher uses the macOS Electron Helper binary instead of the main app executable", () => {
  const packaged = "/Applications/Botkins.app/Contents/MacOS/Botkins";
  const helper = "/Applications/Botkins.app/Contents/Frameworks/Botkins Helper.app/Contents/MacOS/Botkins Helper";
  const start = piLauncher("/tmp/pi-cli.js", ["--mode", "rpc"], {
    execPath: packaged,
    platform: "darwin",
    electron: true,
    exists: (p) => p === helper,
  });
  assert.equal(start.file, helper);
  assert.deepEqual(start.env, { ELECTRON_RUN_AS_NODE: "1" });
});

test("ELECTRON_RUN_AS_NODE spawn sites route through electronNodeExecutable instead of raw process.execPath", () => {
  const sites = [
    "providers/pi/index.mjs",
    "plugin-runtime.mjs",
    "terminal/reach.mjs",
  ];
  for (const rel of sites) {
    const source = readFileSync(join(DESKTOP_ROOT, rel), "utf8");
    assert.match(source, /electronNodeExecutable/, `${rel} should use electronNodeExecutable`);
    assert.doesNotMatch(
      source,
      /ELECTRON_RUN_AS_NODE[\s\S]{0,160}process\.execPath|process\.execPath[\s\S]{0,160}ELECTRON_RUN_AS_NODE/,
      `${rel} must not pair ELECTRON_RUN_AS_NODE with raw process.execPath`,
    );
  }
});

test("cross-platform background child-process sites pass windowsHide: true", () => {
  const sites = [
    ["plugin-mcp-launcher.mjs", 1],
    ["plugin-runtime.mjs", 1],
    ["projects.mjs", 1],
    ["jobs.mjs", 3],
    ["node-exec.mjs", 1],
    ["runtime.mjs", 1],
    ["workflow-github.mjs", 3],
    ["workflow-github-output.mjs", 1],
  ];
  for (const [rel, expected] of sites) {
    const source = readFileSync(join(DESKTOP_ROOT, rel), "utf8");
    const count = (source.match(/\bwindowsHide\s*:\s*true\b/g) ?? []).length;
    assert.ok(
      count >= expected,
      `${rel} should set windowsHide: true on at least ${expected} background child-process call(s) (found ${count})`,
    );
  }
});
