// The desktop app itself (Electron, its windows and pages) on the Rust host, as a person uses it: a
// chat with a command to approve, a notification, the menu bar, Quick Chat, a file, a workspace that
// crashes, and the end. What would show on this screen is kept by native-watch.cjs, and the windows
// are drawn unseen.
//
//   BOTKINS_APP_SHOTS=<folder> keeps a picture of each step.
//   BOTKINS_APP=<Botkins.app>  uses a packaged app with the host inside it, instead of this checkout.
//                              On Linux: the folder of the tar.gz, or an AppImage's `squashfs-root`.
//   BOTKINS_APP_SANDBOX=1      keeps Chromium's sandbox on, which Playwright otherwise turns off.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { withEngine } from "../parity/lib.mjs";
import { MODEL, resultOf, startModel } from "../parity/model.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const desktop = resolve(here, "../../../desktop");
const { _electron, expect } = createRequire(join(desktop, "package.json"))("@playwright/test");
const host = process.env.BOTKINS_HOST_BIN || join(process.env.CARGO_TARGET_DIR || resolve(here, "../../target"), "debug/botkins-host");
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
const processes = (root) =>
  Object.fromEntries(
    spawnSync("/bin/ps", ["-axo", "pid=,command="], { encoding: "utf8" }).stdout.split("\n").flatMap((line) => {
      const [, pid, does] = /^\s*(\d+) \S*botkins-host --root (?:.*?) (role \S+|run)/.exec(line.includes(root) ? line : "") ?? [];
      return pid ? [[does.replace("role ", ""), Number(pid)]] : [];
    }),
  );

const says = (text, body) => {
  const done = resultOf(body);
  if (done !== null) return "It answered: " + done.trim();
  if (/Reply with the title/.test(text)) return "A greeting";
  if (/command/i.test(text)) return { text: "Let me look.", tools: [{ name: body.tools.find((tool) => /shell$/.test(tool.function.name)).function.name, arguments: { command: "echo garden", description: "Say garden" } }] };
  // The time and place of a message are on lines of their own, in brackets.
  const said = text.split("\n").filter((line) => line.trim() && !line.startsWith("[")).at(-1);
  return { text: "Hello from **your garden**. You said: " + said, pace: 10 };
};

test("the app on the Rust host, from the first message to the end", { timeout: 420000 }, async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "bk-app-")));
  const model = await startModel(says);
  withEngine(root);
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
  t.after(async () => {
    await app?.close().catch(() => {});
    await model.close();
    for (const pid of Object.values(processes(root))) process.kill(pid, "SIGKILL");
    if (!process.env.KEEP) for (const folder of [root, bundles]) if (folder) rmSync(folder, { recursive: true, force: true });
  });
  let step = 0;
  const picture = async (page, name) => shots && page.screenshot({ path: join(shots, String(++step).padStart(2, "0") + "-" + name + ".png") });
  const launch = async () => {
    const how = program ? { executablePath: program, args: [], env } : { cwd: desktop, args: [...fixtures.flatMap((file) => ["-r", file]), "."], env };
    app = await _electron.launch({ ...how, chromiumSandbox: process.env.BOTKINS_APP_SANDBOX === "1" });
    const page = await app.firstWindow();
    await page.waitForFunction(() => !!window.botkins);
    return page;
  };
  /** What the system was asked for, read in the app's main process. */
  const native = (read, given) => app.evaluate((_electron, [read, given]) => new Function("native", "given", "return " + read)(globalThis.__native, given), [read, given]);
  const replies = (page, text) => expect(page.locator("article.assistant").filter({ hasText: text }).last()).toBeVisible({ timeout: 60000 });
  const say = async (page, text) => {
    const box = page.getByLabel("Message", { exact: true });
    await box.fill(text);
    await box.press("Enter");
  };

  // ── the first start asks whether AI providers may receive anything, before anything else ─────
  let page = await launch();
  await page.getByRole("heading", { name: "Allow AI sharing in Botkins?" }).waitFor({ timeout: 60000 });
  await picture(page, "ai-sharing");
  const refusal = (name, ...args) => page.evaluate(([name, args]) => window.botkins[name](...args).then(() => "done", (error) => error.message), [name, args]);
  for (const call of [["send", "chat", "Hello."], ["transcribe", "AAAA", "wav"], ["runRoutine", "routine"]]) assert.match(await refusal(...call), /AI sharing is off\. Turn it on in Settings › Device access\./, call[0]);
  assert.equal(model.asked.length, 0, "nothing left this computer");
  // What the system lets the app do is looked at without asking it for anything.
  const access = await page.evaluate(() => window.botkins.computerAccess());
  const known = { darwin: ["accessibility", "screenRecording", "microphone", "notifications", "fullDisk"], win32: ["microphone", "notifications"], linux: ["notifications"] }[process.platform];
  assert.ok(access.every((row) => known.includes(row.id) && ["granted", "ask", "denied", "unknown"].includes(row.state)), JSON.stringify(access));
  if (process.platform === "darwin") assert.deepEqual(access.map((row) => row.id), known);
  await page.getByRole("button", { name: "Allow", exact: true }).click();
  await page.getByRole("heading", { name: "Allow AI sharing in Botkins?" }).waitFor({ state: "detached" });
  assert.equal(await page.evaluate(async () => (await window.botkins.snapshot()).settings.aiSharing), "allow");

  // ── a model, a bot, and a message typed in the window ───────────────────────────────────────
  await page.evaluate(async ([baseUrl, model]) => {
    const { botkins } = window;
    await botkins.providerConfigure("openai-api", { baseUrl, api: "completions", models: [{ id: model, contextWindow: 200000, maxOutput: 8192 }] });
    await botkins.setModel("global", null, { provider: "openai-api", model });
    await botkins.addBot({ name: "Ada", role: "Helper", instructions: "Be brief.", color: "blue" });
    await botkins.setPreferences({ onboarded: true });
  }, [model.baseUrl, MODEL]);
  await page.reload();
  // The bot was there before the first run ended: the app asks once whether to link computers.
  await page.getByRole("button", { name: "Continue without a profile" }).click({ timeout: 60000 });
  // Home shows each bot as a band with its face. The chat opens from there.
  const home = async () => {
    await page.getByRole("button", { name: /^Ada, Helper, / }).click({ timeout: 60000 });
    await page.getByLabel("Message", { exact: true }).waitFor();
  };
  await page.getByRole("button", { name: /^Ada, Helper, / }).waitFor({ timeout: 60000 });
  await picture(page, "start");
  await home();
  await say(page, "Good morning");
  await replies(page, "You said: Good morning");
  assert.equal(await page.locator("article.assistant strong").last().textContent(), "your garden", "the reply is drawn as Markdown");
  await picture(page, "reply");

  // ── a command waits for the person, and runs once it is allowed ─────────────────────────────
  await say(page, "Run a command");
  await expect(page.getByText("Run this command?", { exact: true })).toBeVisible({ timeout: 60000 });
  await picture(page, "approval");
  await page.getByRole("button", { name: "Approve", exact: true }).click();
  await replies(page, "It answered: ");
  assert.match(await page.locator("article.assistant").last().textContent(), /garden/);
  await picture(page, "answered");

  // ── a file, from the system's dialog ────────────────────────────────────────────────────────
  const file = join(root, "home", "plan.txt");
  writeFileSync(file, "Water the roses.\n");
  await native("void (native.files = [given])", file);
  const chosen = await page.evaluate(() => window.botkins.chooseFiles());
  assert.equal(chosen.length, 1);
  assert.match(JSON.stringify(chosen), /plan\.txt/);
  assert.equal(await native("native.dialogs.at(-1).title"), "Attach files");

  // ── the menu bar, and a notification for a reply that nobody sees ───────────────────────────
  assert.deepEqual(await native("native.tray.items.map((item) => item.label || item.type)"), ["Open Botkins", "Quick Chat", "separator", "Quit Botkins"]);
  const chat = await page.evaluate(async () => (await window.botkins.snapshot()).chats[0].id);
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
  await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().some((win) => win.isVisible())), "the window is closed").toBe(false);
  const before = await native("native.notes.length");
  await page.evaluate((id) => window.botkins.send(id, "Tell me later"), chat);
  await expect.poll(() => native("native.notes.length"), { message: "a notification", timeout: 60000 }).toBeGreaterThan(before);
  const note = await native("({ title: native.notes.at(-1).title, body: native.notes.at(-1).body })");
  assert.match(note.title + " " + note.body, /Ada/);
  assert.match(note.body, /You said: Tell me later/);
  // A click opens the window on that chat.
  await native("void native.notes.at(-1).emit('click')");
  await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().some((win) => win.isVisible())), "the window is back").toBe(true);
  await replies(page, "You said: Tell me later");
  await picture(page, "after-notification");

  // ── Quick Chat, by its shortcut ─────────────────────────────────────────────────────────────
  await page.evaluate(() => window.botkins.setPreferences({ quickChat: { enabled: true, shortcut: "Alt+Space" } }));
  await expect.poll(() => native("Object.keys(native.shortcuts)")).toEqual(["Alt+Space"]);
  const opens = app.waitForEvent("window");
  await native("void native.shortcuts['Alt+Space']()");
  const quick = await opens;
  const box = quick.getByRole("textbox", { name: "Message Ada" });
  await box.fill("A quick one");
  await box.press("Enter");
  await expect(quick.getByText("You said: A quick one")).toBeVisible({ timeout: 60000 });
  await picture(quick, "quick-chat");
  await native("void native.shortcuts['Alt+Space']()");
  await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().filter((win) => win.isVisible()).length), "Quick Chat is gone again").toBe(1);

  // ── the workspace crashes: the same window goes on with the next one ─────────────────────────
  const first = processes(root);
  assert.deepEqual(Object.keys(first).sort(), ["harness", "link", "run", "workspace"], "the host's processes");
  process.kill(first.workspace, "SIGKILL");
  await expect.poll(() => processes(root).workspace ?? first.workspace, { message: "another workspace", timeout: 60000 }).not.toBe(first.workspace);
  await expect(async () => {
    await say(page, "Are you still there?");
    await expect(page.locator("article.user").filter({ hasText: "Are you still there?" }).first()).toBeVisible({ timeout: 5000 });
  }).toPass({ timeout: 60000 });
  await replies(page, "You said: Are you still there?");
  await picture(page, "after-crash");

  // ── the end, and the next start on the same folder ──────────────────────────────────────────
  await app.close();
  await expect.poll(() => processes(root), { message: "nothing of the host is left", timeout: 20000 }).toEqual({});
  page = await launch();
  await home();
  await replies(page, "You said: Are you still there?");
  // All of it is in the bot's main chat, which Quick Chat writes to as well.
  await expect(page.locator("article.user")).toHaveText([/Good morning/, /Run a command/, /Tell me later/, /A quick one/, /Are you still there\?/]);
  await picture(page, "next-start");
});
