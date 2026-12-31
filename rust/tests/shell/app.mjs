// The desktop app itself (Electron, its windows and pages) on the Rust host, for a test: started on a folder of its own,
// with its windows drawn unseen, and what would show on this screen kept by native-watch.cjs.
//
//   BOTKINS_APP_SHOTS=<folder> keeps a picture of each step.
//   BOTKINS_APP=<Botkins.app>  uses a packaged app with the host inside it, instead of this checkout.
//                              On Linux: the folder of the tar.gz, or an AppImage's `squashfs-root`.
//   BOTKINS_APP_SANDBOX=1      keeps Chromium's sandbox on, which Playwright otherwise turns off.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const desktop = resolve(here, "../../../desktop");
const { _electron, expect } = createRequire(join(desktop, "package.json"))("@playwright/test");
const host = process.env.BOTKINS_HOST_BIN || join(process.env.CARGO_TARGET_DIR || resolve(here, "../../target"), "debug/botkins-host");
export { expect };
const shots = process.env.BOTKINS_APP_SHOTS;
if (shots) mkdirSync(shots, { recursive: true });

const fixtures = [join(here, "native-watch.cjs"), join(desktop, "test/fixtures/quiet-windows.cjs")];

/**
 * A copy of a packaged app that loads the fixtures before itself: a packaged app takes none on its
 * command line. Answers its program.
 */
function packaged(bundle, folder) {
  const mac = process.platform === "darwin";
  const copy = join(folder, mac ? "Botkins.app" : "app");
  // A Mac's copy is a clone, where the disk can make one.
  execFileSync("/bin/cp", [mac ? "-cR" : "-a", bundle, copy]);
  // Linux's sandbox helper must stay root's, which a copy by another user is not.
  const sandbox = join(copy, "chrome-sandbox");
  if (!mac && existsSync(sandbox)) {
    rmSync(sandbox);
    symlinkSync(join(bundle, "chrome-sandbox"), sandbox);
  }
  const inside = join(copy, mac ? "Contents/Resources/app" : "resources/app");
  const pkg = JSON.parse(readFileSync(join(inside, "package.json"), "utf8"));
  writeFileSync(join(inside, "watched.cjs"), fixtures.map((file) => `require(${JSON.stringify(file)});\n`).join("") + `import("./${pkg.main}");\n`);
  writeFileSync(join(inside, "package.json"), JSON.stringify({ ...pkg, main: "watched.cjs" }));
  return join(copy, mac ? "Contents/MacOS/Botkins" : "botkins-desktop");
}

/** The processes of the host on this folder: `{ workspace: 123, … }`, and `run` for the one that holds them. */
export function processes(root, listing = spawnSync("/bin/ps", ["-axo", "pid=,command="], { encoding: "utf8" }).stdout) {
  const marker = " --root " + root + " ";
  return Object.fromEntries(listing.split("\n").flatMap(line => {
    const [, pid, command] = /^\s*(\d+)\s+(.+)$/.exec(line) ?? [];
    if (!command) return [];
    const split = command.indexOf(marker);
    if (split < 0) return [];
    // A packaged executable can be inside a folder with spaces. Match the exact
    // data root and role before treating a PID as part of this test.
    const program = command.slice(0, split);
    if (!/^(?:\/.*\/)?botkins-host$/.test(program) || /\s-/.test(program)) return [];
    const [, role] = /^(run|role \S+)(?: |$)/.exec(command.slice(split + marker.length)) ?? [];
    return role ? [[role.replace("role ", ""), Number(pid)]] : [];
  }));
}

/** A folder for one app's data. */
export const folder = (name) => realpathSync(mkdtempSync(join(tmpdir(), name)));

/** The app on the folder `root`, which goes with everything in it at `end`. */
export function appOn(root) {
  mkdirSync(join(root, "home"));
  const env = {
    ...process.env,
    BOTKINS_DATA_DIR: root,
    BOTKINS_HOST: "rust",
    BOTKINS_HOST_BIN: host,
    BOTKINS_FOLDERS_HOME: join(root, "home"),
    BOTKINS_SIGNED_OUT: "1",
    BOTKINS_KEY_SOURCE: "file",
    BOTKINS_LINK_BIND: "127.0.0.1",
    BOTKINS_PROVIDERS: "openai-api,botkins",
    HTTPS_PROXY: "http://127.0.0.1:9",
    HTTP_PROXY: "http://127.0.0.1:9",
    NO_PROXY: "127.0.0.1,localhost",
  };
  delete env.ELECTRON_RUN_AS_NODE;
  if (process.env.BOTKINS_APP) delete env.BOTKINS_HOST_BIN;
  // Beside the data, not in it: the workspace counts what is in its folder.
  const bundles = process.env.BOTKINS_APP && mkdtempSync(join(dirname(realpathSync(process.env.BOTKINS_APP)), ".app-test-"));
  const program = bundles && packaged(process.env.BOTKINS_APP, bundles);
  let app;
  let step = 0;
  return {
    /** The app that runs now. */
    get app() {
      return app;
    },
    async launch() {
      const how = program ? { executablePath: program, args: [], env } : { cwd: desktop, args: [...fixtures.flatMap((file) => ["-r", file]), "."], env };
      app = await _electron.launch({ ...how, chromiumSandbox: process.env.BOTKINS_APP_SANDBOX === "1" });
      const page = await app.firstWindow();
      await page.waitForFunction(() => !!window.botkins);
      return page;
    },
    picture: async (page, name) => shots && page.screenshot({ path: join(shots, String(++step).padStart(2, "0") + "-" + name + ".png") }),
    async end() {
      await app?.close().catch(() => {});
      for (const pid of Object.values(processes(root))) process.kill(pid, "SIGKILL");
      if (!process.env.KEEP) for (const folder of [root, bundles]) if (folder) rmSync(folder, { recursive: true, force: true });
    },
  };
}
