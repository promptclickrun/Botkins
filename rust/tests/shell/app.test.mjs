// The desktop app itself (Electron, its windows and pages) on the Rust host, as a person uses it: a
// chat with a command to approve, a notification, the menu bar, Quick Chat, a file, a workspace that
// crashes, and the end. What would show on this screen is kept by native-watch.cjs, and the windows
// are drawn unseen.
//
// The names of the environment that change how it runs are in app.mjs.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { DOCK_PLATFORMS } from "../../../desktop/desktop/dock.mjs";
import { MODEL, resultOf, startModel } from "../parity/model.mjs";
import { appOn, expect, folder, processes } from "./app.mjs";

test("packaged shell paths may contain spaces and only the exact test root matches", () => {
  const root = "/tmp/Voice trial";
  const host = "/tmp/Voice trial/Botkins.app/Contents/Resources/host/botkins-host";
  assert.deepEqual(processes(root, [
    "  100 " + host + " --root " + root + " run --shell --trial",
    "  101 " + host + " --root " + root + " role workspace --key-source file",
    "  102 " + host + " --root " + root + "2 role workspace",
    "  103 " + host + " --root /other run --shell " + root,
    "  104 /bin/sh -c " + host + " --root " + root + " run",
    "  105 /tmp/fake-botkins-host --root " + root + " run",
    "  106 /tmp/botkins-host --root " + root + " role computer",
  ].join("\n")), { run: 100, workspace: 101, computer: 106 });
});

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
  const root = folder("bk-app-");
  const model = await startModel(says);
  const on = appOn(root);
  const { launch, picture } = on;
  t.after(async () => {
    await on.end();
    await model.close();
  });
  /** What the system was asked for, read in the app's main process. */
  const native = (read, given) => on.app.evaluate((_electron, [read, given]) => new Function("native", "given", "return " + read)(globalThis.__native, given), [read, given]);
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
  // A fresh install and the next start both open Ada's Main without choosing a bot.
  const home = async () => {
    const chat = page.locator(".face-chat[data-home]");
    await chat.getByRole("button", { name: "Ada’s profile", exact: true }).waitFor({ timeout: 60000 });
    await chat.getByLabel("Message", { exact: true }).waitFor();
  };
  await home();
  await picture(page, "start");
  await say(page, "Good morning");
  await replies(page, "You said: Good morning");
  assert.ok(model.asked.some(({ last, body }) => last.includes("Good morning") && body.model === MODEL && body.tools?.some((tool) => tool.function.name === "shell")), "the selected model received the native chat tools");
  assert.deepEqual(readdirSync(root, { recursive: true }).filter((file) => /(^|[\\/])opencode(\.exe)?$/i.test(file)), [], "the first chat needed no OpenCode download");
  assert.equal(await page.locator("article.assistant strong").last().textContent(), "your garden", "the reply is drawn as Markdown");
  await picture(page, "reply");

  // ── a command waits for the person, and runs once it is allowed ─────────────────────────────
  await say(page, "Run a command");
  await expect(page.getByText("Run this command?", { exact: true })).toBeVisible({ timeout: 60000 });
  await picture(page, "approval");
  await page.getByRole("button", { name: "Approve", exact: true }).click();
  await replies(page, "It answered: garden");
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
  assert.deepEqual(await native("native.tray.items.map((item) => item.label || item.type)"), [
    "Open Botkins", "Quick Chat", ...(DOCK_PLATFORMS.includes(process.platform) ? ["Show dock"] : []), "separator", "Quit Botkins",
  ]);
  const chat = await page.evaluate(async () => (await window.botkins.snapshot()).chats[0].id);
  const completed = (title) => expect.poll(() => page.evaluate(async ([id, title]) => {
    const { runs } = await window.botkins.snapshot();
    return runs.find((run) => run.chatId === id && run.title === title)?.status;
  }, [chat, title]), { message: `the reply to “${title}” was committed`, timeout: 60000 }).toBe("Completed");
  // Closing while the command is still finishing can send its notification ahead of “Tell me later”.
  await completed("Run a command");
  await on.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
  await expect.poll(() => on.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().some((win) => win.isVisible())), "the window is closed").toBe(false);
  const before = await native("native.notes.length");
  await page.evaluate((id) => window.botkins.send(id, "Tell me later"), chat);
  await expect.poll(() => native("native.notes.length"), { message: "a notification", timeout: 60000 }).toBeGreaterThan(before);
  const note = await native("({ title: native.notes.at(-1).title, body: native.notes.at(-1).body })");
  assert.match(note.title + " " + note.body, /Ada/);
  assert.match(note.body, /You said: Tell me later/);
  // A click opens the window on that chat.
  await native("void native.notes.at(-1).emit('click')");
  await expect.poll(() => on.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().some((win) => win.isVisible())), "the window is back").toBe(true);
  await replies(page, "You said: Tell me later");
  await picture(page, "after-notification");

  // ── Quick Chat, by its shortcut ─────────────────────────────────────────────────────────────
  await page.evaluate(() => window.botkins.setPreferences({ quickChat: { enabled: true, shortcut: "Alt+Space" } }));
  await expect.poll(() => native("Object.keys(native.shortcuts)")).toEqual(["Alt+Space"]);
  const opens = on.app.waitForEvent("window");
  await native("void native.shortcuts['Alt+Space']()");
  const quick = await opens;
  const box = quick.getByRole("textbox", { name: "Message Ada" });
  await box.fill("A quick one");
  await box.press("Enter");
  await expect(quick.getByText("You said: A quick one")).toBeVisible({ timeout: 60000 });
  await picture(quick, "quick-chat");
  await native("void native.shortcuts['Alt+Space']()");
  await expect.poll(() => on.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().filter((win) => win.isVisible()).length), "Quick Chat is gone again").toBe(1);

  // ── the workspace crashes: the same window goes on with the next one ─────────────────────────
  // Quick Chat can show the last word while the turn is still running. If it
  // resumes after the crash, the next message may steer it instead of starting a new turn.
  await completed("A quick one");
  const first = processes(root);
  assert.deepEqual(Object.keys(first).sort(), ["harness", "link", "run", "workspace"], "the host's processes");
  process.kill(first.workspace, "SIGKILL");
  await expect.poll(() => processes(root).workspace ?? first.workspace, { message: "another workspace", timeout: 60000 }).not.toBe(first.workspace);
  await expect(async () => {
    await say(page, "Are you still there?");
    await expect(page.locator("article.user").filter({ hasText: "Are you still there?" }).first()).toBeVisible({ timeout: 5000 });
  }).toPass({ timeout: 60000 });
  await replies(page, "You said: Are you still there?").catch(async (error) => {
    // What the host knew of the message, and what its processes said.
    const kept = await page.evaluate(async () => {
      const state = await window.botkins.snapshot();
      return { queued: state.queued, runs: state.runs.slice(0, 3).map(({ id, status, detail, title }) => ({ id, status, detail, title })), last: state.chats[0]?.messages.slice(-3).map(({ role, text }) => ({ role, text })) };
    }).catch((failure) => failure.message);
    console.log("after the crash:", JSON.stringify(kept), JSON.stringify(processes(root)));
    for (const file of readdirSync(join(root, "logs"))) console.log("--- " + file + "\n" + readFileSync(join(root, "logs", file), "utf8").split("\n").slice(-60).join("\n"));
    throw error;
  });
  await picture(page, "after-crash");

  // ── the end, and the next start on the same folder ──────────────────────────────────────────
  // The last streamed word can be visible before the model ends its response. This is a
  // clean restart after a completed reply. once-killed.mjs cuts a live reply short.
  await completed("Are you still there?");
  await on.app.close();
  await expect.poll(() => processes(root), { message: "nothing of the host is left", timeout: 20000 }).toEqual({});
  page = await launch();
  await home();
  await replies(page, "You said: Are you still there?");
  // All of it is in the bot's main chat, which Quick Chat writes to as well.
  await expect(page.locator("article.user")).toHaveText([/Good morning/, /Run a command/, /Tell me later/, /A quick one/, /Are you still there\?/]);
  await picture(page, "next-start");
});
