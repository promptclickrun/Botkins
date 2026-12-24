// GitHub's Copilot packages say MIT in their package.json and bring no copy of the license. It is in
// Botkins' third-party notices, which every package holds: the app (scripts/after-pack.mjs) and the
// terminal host's tarball (scripts/package-terminal.mjs), which the Docker image is made of.
// Microsoft's sign-in library, which GitHub's Mac and Windows packages also carry, is in none of them.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import afterPack from "../scripts/after-pack.mjs";
import { build } from "../scripts/package-terminal.mjs";
import { stageCopilot } from "../scripts/stage-app.mjs";

const NOTICES = "THIRD-PARTY-NOTICES.txt";
const lock = JSON.parse(readFileSync(new URL("../package-lock.json", import.meta.url), "utf8"));
const LOCKED = Object.keys(lock.packages).map((path) => /^node_modules\/(@microsoft\/copilot-sdk[\w-]*)$/.exec(path)?.[1]).filter(Boolean);

/** Each of these packages is named in the list that GitHub's license follows. */
function noticed(notices, packages) {
  const listed = /\n((?:@microsoft\/copilot-sdk[\w-]*\n)+)\nMIT License\n\nCopyright GitHub, Inc\.\n\nPermission is hereby granted[^]*?USE OR OTHER DEALINGS IN THE\nSOFTWARE\.\n/.exec(notices.replaceAll("\r\n", "\n"));
  assert.ok(listed, "the notices hold GitHub's license and the packages it is for");
  assert.deepEqual(packages.filter((name) => !listed[1].split("\n").includes(name)), []);
}

/** Microsoft's sign-in library and its terms, as GitHub's package for a system brings them. */
const SIGN_IN = {
  darwin: ["OneAuthInterop.LICENSE.txt", "libMicrosoftAuthClientCore.dylib", "libMicrosoftAuthClientCore.dylib.stamp.json"],
  win32: ["MicrosoftAuthClientCore.dll", "MicrosoftAuthClientCore.dll.stamp.json", "OneAuthInterop.LICENSE.txt"],
  linux: [],
};
/** What Botkins passes on from beside the programs: a program, and the notice the package brings for it. */
const KEPT = ["Unicode.LICENSE.txt", "copilot-runtime"];
const beside = (platform, arch) => `@microsoft/copilot-sdk-${platform}-${arch}/prebuilds/${platform}-${arch}`;

const temp = (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "bk-notices-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const write = (root, path, text) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
};

/** Stand-ins for GitHub's packages for one system, in a node_modules. */
function modules(root, platform, arch) {
  write(root, "@microsoft/copilot-sdk/package.json", JSON.stringify({ name: "@microsoft/copilot-sdk", version: "2.0.11" }));
  write(root, `@microsoft/copilot-sdk-${platform}-${arch}/package.json`, "{}");
  for (const name of [...KEPT, ...SIGN_IN[platform]]) write(root, `${beside(platform, arch)}/${name}`, `${name} for ${platform}`);
  return root;
}

/** What a package ships in `folder` (its resources) is noticed there, and Microsoft's sign-in library is not in it. */
function check(folder, platform, arch) {
  const shipped = readdirSync(join(folder, "node_modules/@microsoft")).filter((name) => name.startsWith("copilot-sdk")).map((name) => "@microsoft/" + name);
  assert.deepEqual(shipped.sort(), ["@microsoft/copilot-sdk", `@microsoft/copilot-sdk-${platform}-${arch}`]);
  assert.ok(existsSync(join(folder, NOTICES)), "the third-party notices are in the package");
  noticed(readFileSync(join(folder, NOTICES), "utf8"), shipped);
  assert.deepEqual(readdirSync(join(folder, "node_modules", beside(platform, arch))).sort(), KEPT);
  for (const name of KEPT) assert.equal(readFileSync(join(folder, "node_modules", beside(platform, arch), name), "utf8"), `${name} for ${platform}`);
}

/** No program is downloaded or signed while a test packs. */
function packingAlone(t) {
  const set = { BOTKINS_SKIP_HOST_BUNDLE: "1", BOTKINS_SKIP_PTTS_DOWNLOAD: "1", BOTKINS_SKIP_SHERPA_DOWNLOAD: "1", BOTKINS_SKIP_CUA_DRIVER_DOWNLOAD: "1", BOTKINS_SKIP_COPILOT_DOWNLOAD: "0", BOTKINS_SIGN: "off" };
  const before = Object.keys(set).map((name) => [name, process.env[name]]);
  Object.assign(process.env, set);
  t.after(() => before.forEach(([name, value]) => (value === undefined ? delete process.env[name] : (process.env[name] = value))));
}

test("the notices give GitHub's license for every Copilot package the lock file has, and none for a library left out", () => {
  assert.ok(LOCKED.length > 1);
  const notices = readFileSync(new URL("../desktop/" + NOTICES, import.meta.url), "utf8");
  noticed(notices, LOCKED);
  assert.doesNotMatch(notices, /OneAuth|MicrosoftAuth/);
});

test("the app for a Mac, Windows and Linux holds the notices of the Copilot packages in it", async (t) => {
  packingAlone(t);
  for (const [platform, resources] of [["darwin", "Botkins.app/Contents/Resources"], ["win32", "resources"], ["linux", "resources"]]) {
    const dir = temp(t);
    const stage = join(dir, "stage");
    stageCopilot({ folder: join(stage, "resources"), modules: modules(join(dir, "modules"), platform, "x64"), platform, arch: "x64" });
    // electron-builder's 1 is x64: for an arm64 Mac the hook also downloads the simulator's helper.
    await afterPack({ appOutDir: join(dir, "app"), electronPlatformName: platform, arch: 1, packager: { projectDir: stage, appInfo: { productFilename: "Botkins" } } });
    check(join(dir, "app", resources), platform, "x64");
  }
});

test("the terminal host's tarball holds them too", { skip: process.platform === "win32" && "The terminal host runs on Linux and macOS." }, (t) => {
  packingAlone(t);
  const dir = temp(t);
  const source = join(dir, "modules");
  modules(source, "linux", "x64");
  modules(source, "darwin", "x64");
  const host = ({ destDir }) => write(destDir, "botkins", "program");
  const files = build({ out: join(dir, "out"), only: ["linux-x64", "macos-x64"], host, modules: source, log() {} });
  for (const [file, platform] of [[files[0], "linux"], [files[1], "darwin"]]) {
    execFileSync("tar", ["-xzf", join(dir, "out", file), "-C", dir]);
    check(join(dir, file.replace(".tar.gz", ""), "share/botkins"), platform, "x64");
  }
});

// The stand-ins above are laid out as this is. A new SDK version that moves or renames these files
// fails here, so that what is left out stays left out.
test("GitHub's package for this system has its notice and the sign-in library where the packaging expects them", (t) => {
  const folder = fileURLToPath(new URL("../node_modules/" + beside(process.platform, process.arch), import.meta.url));
  if (!existsSync(folder)) return t.skip("GitHub's package for this system is not installed here.");
  assert.ok(existsSync(join(folder, "Unicode.LICENSE.txt")));
  assert.deepEqual(readdirSync(folder).filter((name) => /auth/i.test(name)).sort(), SIGN_IN[process.platform]);
});
