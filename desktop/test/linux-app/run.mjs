// The packaged Linux desktop app, started as a person starts it: a data folder of its own in a
// made-up HOME (no BOTKINS_DATA_DIR), Chromium's sandbox on, and a scripted model on this computer.
// Run it in a container, under xvfb-run, as a normal user (test/linux-app/Dockerfile):
//
//   node test/linux-app/run.mjs --app <folder of the tar.gz> [--appimage <the AppImage>]
//                               [--js <the JavaScript app, packaged>]
//                               [--only sandbox,keys,keyring,second,quit,path,data,appimage]
//
// `keys` runs with no keyring and `keyring` with a gnome-keyring of its own, made for this run with
// a made-up password. `data` opens the JavaScript app's data folder with this app, and back.
// `appimage` starts the AppImage itself: its runtime and its launcher.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { MODEL, resultOf, startModel } from "../../../rust/tests/parity/model.mjs";

const { _electron, expect } = createRequire(fileURLToPath(new URL("../../package.json", import.meta.url)))("@playwright/test");
const { values } = parseArgs({ options: { app: { type: "string" }, appimage: { type: "string" }, js: { type: "string" }, only: { type: "string" } } });
assert.ok(values.app, "--app names the packaged app's folder");
const KEY = "a-made-up-key-for-this-test";
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const say = (line) => console.log(line);

const model = await startModel((text, body) => {
  const done = resultOf(body);
  if (done !== null) return "It answered: " + done.trim();
  if (/Reply with the title/.test(text)) return "A greeting";
  if (/where is botkins/i.test(text)) {
    const shell = body.tools.find((tool) => /shell$/.test(tool.function.name)).function.name;
    return { text: "Let me look.", tools: [{ name: shell, arguments: { command: "command -v botkins; botkins --version; botkins bots list", description: "Look for botkins" } }] };
  }
  // The first line is the person's: the host may add notes of its own under it.
  const said = text.split("\n").find((line) => line.trim() && !line.startsWith("["));
  return { text: "You said: " + said, pace: 5 };
});

// ── processes ───────────────────────────────────────────────────────────────────────────────────
/** Every process of this user that runs one of the app's programs: { pid, args }. */
const processes = (folder) =>
  readdirSync("/proc").flatMap((name) => {
    if (!/^\d+$/.test(name)) return [];
    try {
      // Chromium's own children write their whole command line as one word. No path here has a space.
      const args = readFileSync(join("/proc", name, "cmdline"), "utf8").split(/[\0 ]+/).filter(Boolean);
      return args[0]?.startsWith(folder) && Number(name) !== process.pid ? [{ pid: Number(name), args }] : [];
    } catch {
      return [];
    }
  });
const hosts = (folder) => processes(folder).filter(({ args }) => args[0].endsWith("botkins-host"));
const nothingLeft = (folder) => expect.poll(() => processes(folder).map(({ args }) => args.slice(0, 3).join(" ")), { message: "nothing of the app is left", timeout: 30000 }).toEqual([]);

// ── a person's computer ─────────────────────────────────────────────────────────────────────────
const cleanups = [];
function computer() {
  const home = mkdtempSync(join(tmpdir(), "bk-home-"));
  const runtime = join(home, "run");
  mkdirSync(runtime, { mode: 0o700 });
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  const env = { HOME: home, XDG_RUNTIME_DIR: runtime, PATH: (process.env.BOTKINS_TEST_PATH ? process.env.BOTKINS_TEST_PATH + ":" : "") + process.env.PATH, DISPLAY: process.env.DISPLAY, XAUTHORITY: process.env.XAUTHORITY ?? "", LANG: "C.UTF-8", SHELL: "/bin/bash", BOTKINS_TELEMETRY: "0", DO_NOT_TRACK: "1" };
  return { home, env, data: join(home, ".config", "Botkins", "data") };
}

/** A session bus and a gnome-keyring of this computer's own, unlocked with a made-up password. */
async function keyring(pc) {
  // What a desktop's sign-in leaves: the login keyring is the default one. Without it the daemon asks
  // the person to make one, in a window that nobody here answers.
  mkdirSync(join(pc.home, ".local", "share", "keyrings"), { recursive: true });
  writeFileSync(join(pc.home, ".local", "share", "keyrings", "default"), "login");
  const bus = spawn("dbus-daemon", ["--session", "--nofork", "--print-address=1"], { env: pc.env, stdio: ["ignore", "pipe", "ignore"] });
  const address = await new Promise((done) => bus.stdout.once("data", (line) => done(String(line).trim())));
  const env = { ...pc.env, DBUS_SESSION_BUS_ADDRESS: address };
  const daemon = spawn("gnome-keyring-daemon", ["--unlock", "--foreground", "--components=secrets"], { env, stdio: ["pipe", "ignore", "ignore"] });
  daemon.stdin.end("a-made-up-password");
  cleanups.push(() => (daemon.kill(), bus.kill()));
  // Ask the bus who has the name. A call to the keyring itself, before this one has its name, makes
  // the bus start a second daemon, a locked one, which then asks for a password on the screen.
  const owned = () => spawnSync("dbus-send", ["--session", "--print-reply", "--dest=org.freedesktop.DBus", "/", "org.freedesktop.DBus.NameHasOwner", "string:org.freedesktop.secrets"], { env, encoding: "utf8", timeout: 5000 }).stdout ?? "";
  await expect.poll(owned, { message: "the keyring is on the bus", timeout: 20000 }).toContain("boolean true");
  await sleep(500);
  return {
    env: { DBUS_SESSION_BUS_ADDRESS: address, XDG_CURRENT_DESKTOP: "GNOME" },
    /** The labels of what the keyring holds. Never a secret. */
    labels: () => {
      const found = spawnSync("secret-tool", ["search", "--all", "xdg:schema", "chrome_libsecret_os_crypt_password_v2"], { env, encoding: "utf8", timeout: 10000 });
      return (found.stdout + found.stderr).split("\n").filter((line) => /^label = |^attribute\.application = /.test(line));
    },
  };
}

/** Starts `program`; `folder` is where the processes it makes run from. */
async function start(folder, pc, extra = {}, program = join(folder, "botkins-desktop")) {
  const app = await _electron.launch({ executablePath: program, args: [], env: { ...pc.env, ...extra }, chromiumSandbox: true, timeout: 120000 });
  const child = app.process();
  let log = "";
  child.stdout?.on("data", (chunk) => (log += chunk));
  child.stderr?.on("data", (chunk) => (log += chunk));
  const page = await app.firstWindow({ timeout: 120000 }).catch((error) => {
    throw new Error(error.message + "\nThe app said:\n" + log.slice(-4000));
  });
  await page.waitForFunction(() => !!window.botkins, null, { timeout: 120000 });
  return { app, page, folder, log: () => log };
}
async function quit(run) {
  const ended = new Promise((done) => (run.app.process().exitCode === null ? run.app.process().once("exit", done) : done()));
  await run.app.evaluate(({ app }) => void setImmediate(() => app.quit())).catch(() => {});
  await Promise.race([ended, sleep(30000).then(() => assert.fail("the app did not quit"))]);
  await nothingLeft(run.folder);
}

/** The first start: a model, its key, a bot, and the first run done. */
async function setUp({ page }) {
  await page.evaluate(async ([baseUrl, model, key]) => {
    const { botkins } = window;
    await botkins.providerConfigure("openai-api", { baseUrl, api: "completions", models: [{ id: model, contextWindow: 200000, maxOutput: 8192 }] });
    await botkins.providerUseToken("openai-api", key);
    await botkins.setModel("global", null, { provider: "openai-api", model });
    await botkins.addBot({ name: "Ada", role: "Helper", instructions: "Be brief.", color: "blue" });
    await botkins.setPreferences({ onboarded: true });
  }, [model.baseUrl, MODEL, KEY]);
  await page.reload();
  await page.getByRole("button", { name: "Continue without a profile" }).click({ timeout: 90000 });
  await page.getByRole("heading", { name: "Your bots" }).first().waitFor({ timeout: 90000 });
}
/** Past the profile step, where a start shows it again. True when it did. */
async function pastProfile({ page }) {
  const without = page.getByRole("button", { name: "Continue without a profile" });
  await without.or(page.getByRole("button", { name: "Threads", exact: true })).first().waitFor({ timeout: 90000 });
  if (!(await without.isVisible())) return false;
  await without.click();
  return true;
}
/** The chat of the first start, after a later start. */
async function openChat({ page }) {
  const threads = page.getByRole("button", { name: "Threads", exact: true });
  await threads.click({ timeout: 90000 }).catch(async (error) => assert.fail(error.message + "\nThe window says: " + (await page.locator("body").innerText()).slice(0, 1500)));
  await page
    .getByRole("button", { name: /^A greeting/ })
    .first()
    .click()
    .catch(async (error) => assert.fail(error.message + "\nButtons: " + (await page.getByRole("button").allInnerTexts()).join(" | ")));
  await page.locator("article.user").first().waitFor();
}
async function talk({ page }, text) {
  const box = page.getByLabel("Message", { exact: true });
  await box.fill(text);
  await box.press("Enter");
  await expect(page.locator("article.assistant").filter({ hasText: "You said: " + text }).last())
    .toBeVisible({ timeout: 120000 })
    .catch(async (error) => assert.fail(error.message + "\nThe window says: " + (await page.locator("body").innerText()).slice(-1500)));
  assert.equal(model.asked.findLast(({ last }) => last.includes(text)).headers.authorization, "Bearer " + KEY, "the model is asked with the saved key");
  // The chat is named after its first message, which a later start looks for.
  await expect.poll(() => page.evaluate(async () => (await window.botkins.snapshot()).chats[0]?.title), { timeout: 60000 }).toBe("A greeting");
}
const said = async ({ page }) => (await page.locator("article.user").allTextContents()).map((text) => text.trim());

/** How this folder's two keys are kept: never the keys themselves. */
function stored(pc) {
  const json = (file) => {
    try {
      return JSON.parse(readFileSync(join(pc.data, file), "utf8"));
    } catch {
      return null;
    }
  };
  const vault = json("vault.json");
  const link = json(join("link", "link.json"));
  return { vaultKeyBy: vault?.key?.by ?? null, linkKeyWrapped: link ? link.wrapped === true : null, keySource: json("keystore.json")?.source ?? null };
}
/** No file of the data folder has the model's key as it is. */
function keyIsSealed(pc) {
  const walk = (folder) => {
    for (const name of readdirSync(folder)) {
      const path = join(folder, name);
      let info;
      try {
        info = statSync(path);
      } catch {
        continue;
      }
      if (info.isDirectory()) walk(path);
      else if (info.isFile() && info.size < 8e6) assert.ok(!readFileSync(path).includes(KEY), path + " has the key in the clear");
    }
  };
  walk(pc.data);
}

// ── the checks ──────────────────────────────────────────────────────────────────────────────────
const checks = {
  async sandbox() {
    const pc = computer();
    const run = await start(values.app, pc);
    const rows = processes(values.app);
    assert.ok(!rows.some(({ args }) => args.includes("--no-sandbox")), "started without --no-sandbox");
    const renderers = rows.filter(({ args }) => args.includes("--type=renderer"));
    assert.ok(renderers.length, "a renderer runs");
    const modes = renderers.map(({ pid }) => readFileSync(`/proc/${pid}/status`, "utf8").match(/^Seccomp:\s*(\d)/m)[1]);
    assert.deepEqual(modes, modes.map(() => "2"), "each renderer is under a seccomp filter");
    say(`sandbox: ${renderers.length} renderer(s) with Seccomp 2, no --no-sandbox`);
    await quit(run);
  },

  async appimage() {
    assert.ok(values.appimage, "--appimage names the AppImage file");
    const pc = computer();
    const temp = join(pc.home, "tmp");
    mkdirSync(temp);
    // A container has no FUSE: the runtime unpacks the app into TMPDIR, and the same launcher runs it.
    const run = await start(temp, pc, { APPIMAGE_EXTRACT_AND_RUN: "1", TMPDIR: temp }, values.appimage);
    await setUp(run);
    await talk(run, "From the AppImage");
    const main = processes(temp).find(({ args }) => args.some((arg) => arg.startsWith("--remote-debugging-port")));
    say("AppImage: started by its own runtime, a reply arrived; the launcher " + (main?.args.includes("--no-sandbox") ? "added --no-sandbox (no user namespaces here)" : "kept the sandbox"));
    await quit(run);
  },

  async keys() {
    const pc = computer();
    let run = await start(values.app, pc);
    await setUp(run);
    await talk(run, "No keyring here");
    const kept = stored(pc);
    say("no keyring: " + JSON.stringify(kept));
    assert.notEqual(kept.vaultKeyBy, "os");
    keyIsSealed(pc);
    await quit(run);
    run = await start(values.app, pc);
    await openChat(run);
    await talk(run, "Still no keyring");
    assert.deepEqual(stored(pc), kept);
    await quit(run);
    say("no keyring: the key was read again after a restart, and is in no file in the clear");
  },

  async keyring() {
    const pc = computer();
    const ring = await keyring(pc);
    let run = await start(values.app, pc, ring.env);
    await setUp(run);
    await talk(run, "With a keyring");
    const backend = await run.app.evaluate(({ safeStorage }) => safeStorage.getSelectedStorageBackend());
    const kept = stored(pc);
    say(`keyring: backend ${backend}, ${JSON.stringify(kept)}, keyring holds ${JSON.stringify(ring.labels())}`);
    assert.equal(backend, "gnome_libsecret");
    assert.equal(kept.vaultKeyBy, "os");
    assert.equal(kept.linkKeyWrapped, true);
    keyIsSealed(pc);
    await quit(run);
    run = await start(values.app, pc, ring.env);
    await openChat(run);
    await talk(run, "The keyring again");
    await quit(run);
    // One start without the keyring, as after a sign-in that left it locked. The app starts, and like
    // the JavaScript app asks about the profile again. It must not write over what it cannot open.
    const files = () => Object.fromEntries(["vault.json", join("link", "link.json")].map((file) => [file, createHash("sha256").update(readFileSync(join(pc.data, file))).digest("hex").slice(0, 12)]));
    const before = files();
    run = await start(values.app, pc);
    const asked = await pastProfile(run);
    await openChat(run);
    const provider = await run.page.evaluate(async () => [(await window.botkins.providers())].flat().find((p) => p.id === "openai-api"));
    await quit(run);
    say(`keyring taken away: asked about the profile: ${asked}, openai-api connected=${provider?.connected}, files before ${JSON.stringify(before)} after ${JSON.stringify(files())}`);
    assert.deepEqual(files(), before, "the two key files are as they were");
    run = await start(values.app, pc, ring.env);
    say("keyring back: asked about the profile: " + (await pastProfile(run)));
    await openChat(run);
    await talk(run, "The keyring is back");
    assert.equal(stored(pc).vaultKeyBy, "os");
    await quit(run);
    say("keyring: wrapped by the keyring, read again after restarts, and after one start without it");
  },

  async second() {
    const pc = computer();
    const run = await start(values.app, pc);
    await setUp(run);
    const before = hosts(values.app).map(({ pid }) => pid);
    await run.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
    await expect.poll(() => run.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().some((win) => win.isVisible()))).toBe(false);
    const second = spawn(join(values.app, "botkins-desktop"), [], { env: pc.env, stdio: "ignore" });
    const code = await Promise.race([new Promise((done) => second.once("exit", done)), sleep(30000).then(() => "still running")]);
    assert.equal(code, 0, "the second start ends by itself");
    await expect.poll(() => run.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().some((win) => win.isVisible())), { message: "the first app's window is back" }).toBe(true);
    assert.deepEqual(hosts(values.app).map(({ pid }) => pid), before, "no second host");
    say(`second start: it ended with 0, the window came back, the host's ${before.length} processes stayed the same`);
    await quit(run);
  },

  async quit() {
    for (const signal of ["SIGTERM", "SIGKILL"]) {
      const pc = computer();
      const run = await start(values.app, pc);
      await setUp(run);
      assert.ok(hosts(values.app).length >= 3, "the host runs");
      const began = Date.now();
      process.kill(run.app.process().pid, signal);
      await nothingLeft(values.app);
      say(`${signal} to the app: nothing of it was left after ${((Date.now() - began) / 1000).toFixed(1)} s`);
      await run.app.close().catch(() => {});
    }
    const pc = computer();
    const run = await start(values.app, pc);
    await setUp(run);
    const began = Date.now();
    await quit(run);
    say(`Quit: nothing of it was left after ${((Date.now() - began) / 1000).toFixed(1)} s`);
  },

  async path() {
    const pc = computer();
    const run = await start(values.app, pc);
    await setUp(run);
    const box = run.page.getByLabel("Message", { exact: true });
    await box.fill("Where is botkins?");
    await box.press("Enter");
    await run.page.getByRole("button", { name: "Approve", exact: true }).click({ timeout: 90000 });
    await expect(run.page.locator("article.assistant").filter({ hasText: "It answered:" }).last()).toBeVisible({ timeout: 90000 });
    const answer = model.asked.map(({ body }) => resultOf(body)).filter((text) => text !== null).at(-1);
    say("a bot's shell:\n" + answer);
    assert.match(answer, /\/botkins\b/);
    assert.match(answer, /\bAda\b/, "the command reaches this app");
    await quit(run);
  },

  async data() {
    assert.ok(values.js, "--js names the JavaScript app's folder");
    for (const withKeyring of [false, true]) {
      const pc = computer();
      const env = withKeyring ? (await keyring(pc)).env : {};
      const open = async (folder) => start(folder, pc, env);
      const lines = [];
      const turn = async (folder, name, first) => {
        const run = await open(folder);
        if (first) await setUp(run);
        else {
          await openChat(run);
          assert.deepEqual(await said(run), lines, name + " shows the whole chat");
        }
        const line = "Turn " + (lines.length + 1) + " in " + name;
        await talk(run, line);
        lines.push((await said(run)).at(-1));
        say(`data${withKeyring ? " (keyring)" : ""}: ${name}: ${line}; ${JSON.stringify(stored(pc))}`);
        await quit(run);
      };
      await turn(values.js, "the JavaScript app", true);
      await turn(values.app, "this app");
      await turn(values.js, "the JavaScript app again");
      await turn(values.app, "this app again");
      keyIsSealed(pc);
    }
  },
};

const names = values.only?.split(",") ?? Object.keys(checks).filter((name) => (name !== "data" || values.js) && (name !== "appimage" || values.appimage));
let failed = 0;
for (const name of names) {
  say("── " + name);
  try {
    await checks[name]();
    say("ok " + name);
  } catch (error) {
    failed++;
    say("FAILED " + name + ": " + (error?.stack ?? error));
    for (const folder of [values.app, values.js]) for (const { pid } of folder ? processes(folder) : []) process.kill(pid, "SIGKILL");
  }
}
for (const cleanup of cleanups.reverse()) cleanup();
await model.close();
say(failed ? `${failed} check(s) failed` : "all checks passed");
process.exit(failed ? 1 : 0);
