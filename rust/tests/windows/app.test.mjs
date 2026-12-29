// The packaged Windows app on a real Windows machine, as a person meets it: the zip unpacked into a folder
// with a space and a non-ASCII letter in its path, a profile of its own, the native Rust harness,
// a stand-in model on 127.0.0.1, and the update from the last JavaScript version and back.
//
//   BOTKINS_ZIP=<Botkins-<version>-win.zip>  the package to prove
//   BOTKINS_PROOF_DIR=<folder>                where it is unpacked and runs (default: in the temporary folder)
//   BOTKINS_SHOTS=<folder> BOTKINS_LOGS=<folder>  what is kept of it
//   GH_TOKEN                                  only for asking GitHub the checksum of the old release
//
// .github/workflows/windows-app.yml runs it.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, createReadStream, createWriteStream, existsSync, mkdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { after, test } from "node:test";
import { MODEL, resultOf, startModel } from "../parity/model.mjs";
import { below, describe, endTree, expect, findFiles, from, hostRoles, launch, note, processes, profile, screenPicture, sizeOf, stillThere, unzip } from "./windows.mjs";

const skip = process.platform !== "win32" && "the packaged Windows app needs Windows";
const OLD = "0.18.2";
const REPO = "promptclickrun/Botkins";
/** A key that opens nothing. The stand-in model says which key it was asked with. */
const KEY = "made-up-key-for-the-windows-proof";
const SECRET = "made-up-saved-value-0000";

const base = resolve(process.env.BOTKINS_PROOF_DIR || join(tmpdir(), "Botkins Tést Folder"));
const shots = resolve(process.env.BOTKINS_SHOTS || join(base, "shots"));
const logs = resolve(process.env.BOTKINS_LOGS || join(base, "logs"));
const tools = join(base, "tools ü");
const installNew = join(base, "app new é");
const installOld = join(base, "app old é");
for (const folder of [base, shots, logs, tools]) mkdirSync(folder, { recursive: true });

// Two programs that a command starts and that would run on for ten minutes: one in the command's own
// group, one that asks to be on its own. `-n` says which is which.
const spawner = join(tools, "spawner.cjs");
writeFileSync(
  spawner,
  `const { spawn } = require("node:child_process");
spawn("ping", ["-n", "611", "127.0.0.1"], { stdio: "ignore" });
spawn("ping", ["-n", "612", "127.0.0.1"], { stdio: "ignore", detached: true }).unref();
setInterval(() => {}, 1000);
`,
);
const SPAWN = `node "${spawner.replaceAll("\\", "/")}"`;
const STARTED = /-n 61[12] 127\.0\.0\.1|spawner\.cjs/;

/** Everything a person says here. */
const PHRASES = ["Good morning", "Run the hostname command", "Start the helper programs", "Are you there after the stop", "Before the crash", "Tell me a long story", "After the crash", "Hello from the old app", "Hello from the new app", "Back on the old app"];
const commands = { "Run the hostname command": "hostname", "Start the helper programs": SPAWN };
let greeting;
const says = (text, body, asked) => {
  const done = resultOf(body);
  if (done !== null) return "It answered: " + done.trim().slice(0, 800);
  if (/Reply with the title/.test(text)) return "A greeting";
  // The host adds lines of its own to a turn, such as which tools are new, so the person's words are looked for.
  const typed = PHRASES.filter((phrase) => text.includes(phrase)).sort((a, b) => text.lastIndexOf(a) - text.lastIndexOf(b)).at(-1);
  const said = typed ?? text.split("\n").filter((line) => line.trim() && !line.startsWith("[")).at(-1) ?? "";
  // Observe the app while it is waiting for the actual chat response. A title request
  // can arrive later with the same key, and a child process can exit with the turn.
  if (said === "Good morning") greeting = { request: asked.at(-1), during: related(running) };
  const command = commands[said.trim()];
  const shell = body.tools?.find((tool) => /(shell|bash)$/.test(tool.function.name))?.function.name;
  if (command && shell) return { text: "Let me look.", tools: [{ name: shell, arguments: { command, description: "Do what was asked" } }] };
  // Slow enough that the host can be ended in the middle of it.
  if (/long story/.test(said)) return { text: "Once upon a time there was a very long garden. ".repeat(10), pace: 400 };
  return { text: "Hello from **your garden**. You said: " + said, pace: 10 };
};

let model;
/** The app that runs now: what `launch` answers, with where it is installed. */
let running = null;
const newUser = profile(join(base, "profile new ü"));
const updater = profile(join(base, "profile update ü"));
const results = {};

let count = 0;
async function picture(page, name) {
  const file = join(shots, `${String(++count).padStart(2, "0")}-${name}.png`);
  await page.screenshot({ path: file, timeout: 30000 }).catch((error) => console.log("no picture of the window:", error.message));
}
function deskPicture(name) {
  try {
    screenPicture(join(shots, `${String(++count).padStart(2, "0")}-screen-${name}.png`));
  } catch (error) {
    console.log("no picture of the screen:", error.message);
  }
}

/** Keeps the app's logs and the process list, for when something went wrong. */
function keep(name, data = running?.data) {
  const folder = join(logs, name);
  mkdirSync(folder, { recursive: true });
  // An app that never showed a window has said nothing of its folder: the usual places are looked at.
  const places = data ? [data] : [newUser.env.APPDATA, updater.env.APPDATA, process.env.APPDATA ?? base].map((appData) => join(appData, "Botkins"));
  places.forEach((place, at) => existsSync(join(place, "logs")) && cpSync(join(place, "logs"), join(folder, "logs-" + at), { recursive: true }));
  if (running) note(join(folder, "app-output.log"), running.output());
  try {
    note(join(folder, "processes.txt"), describe(processes()));
  } catch (error) {
    console.log("no process list:", error.message);
  }
}

/** A test of its own, with pictures and logs kept when it fails. */
function step(id, title, minutes, run) {
  test(`${id}. ${title}`, { skip, timeout: minutes * 60_000 }, async (t) => {
    model ??= await startModel(says);
    try {
      await run(t);
      results[id] = "passed";
    } catch (error) {
      results[id] = "failed: " + error.message.split("\n")[0];
      if (running) await picture(running.page, "failed-" + id);
      deskPicture("failed-" + id);
      keep("failed-" + id);
      throw error;
    } finally {
      note(join(logs, "results.json"), results);
    }
  });
}

async function start(install, who) {
  running = { ...(await launch(install, who.env)), install, who };
  return running;
}

/** What the app started, and what runs from its folders. */
const related = (run) => {
  const list = processes();
  const all = new Set([...below(list, run.app.process().pid), ...from(list, run.install, run.data, tools)]);
  return [...all];
};

/** Quits as the tray's Quit does, and waits until nothing of the app is left. */
async function quit(name) {
  const run = running;
  const before = related(run);
  const child = run.app.process();
  const gone = new Promise((done) => (child.exitCode === null ? child.once("exit", done) : done()));
  await run.app.evaluate(({ app }) => app.quit()).catch(() => {});
  let timer;
  await Promise.race([gone, new Promise((_, fail) => (timer = setTimeout(() => fail(new Error("the app did not quit within 90 seconds")), 90_000)))]).finally(() => clearTimeout(timer));
  keep(name, run.data);
  running = null;
  await expect.poll(() => describe(stillThere(before, processes())), { message: "processes left after quitting", timeout: 60_000, intervals: [2000] }).toBe("");
  const after = processes();
  assert.equal(describe(from(after, run.install, run.data, tools)), "", "something still runs from the app's folders");
  return before;
}

/** Ends the app that a failed step left, by force when it has to be. */
async function endRunning(name) {
  if (!running) return;
  try {
    await quit(name);
  } catch (error) {
    console.log("it did not quit:", error.message.split("\n")[0]);
    if (running) endTree(running.app.process().pid);
    running = null;
  }
}

const box = (page) => page.getByLabel("Message", { exact: true });
const users = (page) => page.locator("article.user");
const assistants = (page) => page.locator("article.assistant");
const failures = (page) => page.locator(".run-error");
/** How many failed turns the chat showed when something was last said. A new one ends the wait at once. */
let failedBefore = null;
async function replies(page, text, timeout = 120_000) {
  const reply = assistants(page).filter({ hasText: text }).last();
  const before = failedBefore;
  failedBefore = null;
  if (before !== null) await expect.poll(async () => (await reply.isVisible()) || (await failures(page).count()) > before, { timeout }).toBe(true);
  if (before !== null && !(await reply.isVisible())) throw new Error("No reply with " + text + ". The chat says: " + (await failures(page).last().innerText()));
  await expect(reply).toBeVisible({ timeout });
}

async function say(page, text) {
  failedBefore = await failures(page).count();
  await box(page).fill(text);
  await box(page).press("Enter");
  await expect(users(page).filter({ hasText: text }).last()).toBeVisible({ timeout: 60_000 });
}

/** From whatever the window shows to the chat of the one bot, past the prompts a first run has. */
async function openChat(page, bot) {
  const band = page.getByRole("button", { name: new RegExp("^" + bot.name + ", " + bot.role + ", ") }).first();
  const later = page.getByRole("button", { name: "Continue without a profile" });
  let opened = false;
  const until = Date.now() + 150_000;
  while (Date.now() < until) {
    if (await later.isVisible().catch(() => false)) await later.click().catch(() => {});
    else if (!opened && (await band.isVisible().catch(() => false))) {
      await band.click().catch(() => {});
      opened = true;
    } else if (await box(page).isVisible().catch(() => false)) return;
    await page.waitForTimeout(500);
  }
  throw new Error("The chat of " + bot.name + " did not open. The window says: " + (await page.locator("body").innerText().catch(() => "?")).slice(0, 1500));
}

/** Allows AI sharing, sets the stand-in model with its made-up key, and makes a bot. */
async function newBot(page, bot) {
  const asks = page.getByRole("heading", { name: "Allow AI sharing in Botkins?" });
  await asks.waitFor({ timeout: 180_000 });
  await picture(page, "ai-sharing");
  await page.getByRole("button", { name: "Allow", exact: true }).click();
  await asks.waitFor({ state: "detached", timeout: 60_000 });
  await page.evaluate(
    async ([baseUrl, model, key, bot]) => {
      const { botkins } = window;
      await botkins.providerConfigure("openai-api", { baseUrl, api: "completions", models: [{ id: model, contextWindow: 200000, maxOutput: 8192 }] });
      await botkins.providerUseToken("openai-api", key);
      await botkins.setModel("global", null, { provider: "openai-api", model });
      await botkins.addBot({ name: bot.name, role: bot.role, instructions: "Be brief.", color: "blue" });
      await botkins.setPreferences({ onboarded: true });
    },
    [model.baseUrl, MODEL, KEY, bot],
  );
  await page.reload();
  await page.waitForFunction(() => !!window.botkins, null, { timeout: 120_000 });
  await openChat(page, bot);
}

/** Waits for a reply, allowing whatever command it asks for first. */
async function allowAndReply(page, text, timeout = 180_000) {
  const approve = page.getByRole("button", { name: "Approve", exact: true }).first();
  const done = assistants(page).filter({ hasText: text }).last();
  const until = Date.now() + timeout;
  let allowed = false;
  while (Date.now() < until) {
    if (await done.isVisible().catch(() => false)) return allowed;
    if (await approve.isVisible().catch(() => false)) {
      await picture(page, "approval");
      await approve.click().catch(() => {});
      allowed = true;
    }
    await page.waitForTimeout(500);
  }
  throw new Error("No reply with " + text + ". The window says: " + (await page.locator("body").innerText()).slice(-2000));
}

const spoken = async (page) => (await users(page).allTextContents()).map((text) => PHRASES.find((phrase) => text.includes(phrase)) ?? text);

const ADA = { name: "Ada", role: "Helper" };
const OLGA = { name: "Olga", role: "Gardener" };
const settings = (page) => page.evaluate(async () => (await window.botkins.snapshot()).settings);
const bots = (page) => page.evaluate(async () => (await window.botkins.snapshot()).bots.map((bot) => bot.name));
/** The key the stand-in was asked with last. */
const askedWith = () => model.asked.at(-1)?.headers.authorization;

step("a", "it installs from the zip and starts, the window draws, and the host's processes run", 10, async () => {
  const zip = resolve(process.env.BOTKINS_ZIP ?? "");
  assert.ok(existsSync(zip), "BOTKINS_ZIP names the package to prove");
  unzip(zip, installNew);
  for (const file of ["Botkins.exe", "resources/host/botkins-host.exe", "resources/host/bk-exec.exe", "resources/cua-driver/cua-driver.exe", "resources/ptts/ptts.exe", "resources/sherpa/sherpa-onnx-offline.exe"]) assert.ok(existsSync(join(installNew, file)), file + " is in the package");
  assert.ok(!existsSync(join(installNew, "resources/app/desktop/main.mjs")), "the JavaScript host is not in the package");
  note(join(logs, "size-new.json"), { zip: statSync(zip).size, unpacked: sizeOf(installNew) });

  const { page, app, data } = await start(installNew, newUser);
  console.log("data folder:", data);
  results.dataFolder = data;
  await page.getByRole("heading", { name: "Allow AI sharing in Botkins?" }).waitFor({ timeout: 180_000 });
  await picture(page, "a-first-start");
  assert.ok(statSync(join(shots, `${String(count).padStart(2, "0")}-a-first-start.png`)).size > 20_000, "the window drew something");
  assert.ok((await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().filter((win) => win.isVisible()).length)) >= 1, "a window is on the screen");
  await expect.poll(() => Object.keys(hostRoles(processes(), data)).sort(), { message: "the host's processes", timeout: 120_000, intervals: [2000] }).toEqual(["harness", "link", "run", "workspace"]);
  keep("a", data);
});

step("b", "a fresh chat uses the packaged Rust harness and the saved model without OpenCode", 18, async () => {
  const { page, data } = running ?? (await start(installNew, newUser));
  await newBot(page, ADA);
  const { harness, harnessEngine } = await settings(page);
  assert.deepEqual([harness, harnessEngine], ["botkins", "botkins"], "the fresh profile uses the native defaults");
  await say(page, "Good morning");
  await replies(page, "You said: Good morning", 12 * 60_000);
  await picture(page, "b-reply");
  assert.ok(greeting, "the stand-in received the greeting");
  const { request, during } = greeting;
  assert.equal(request.body.model, MODEL, "the chat used the selected model");
  assert.ok(request.headers.authorization === "Bearer " + KEY, "the chat used the saved key");
  // The native router offers its own shell. OpenCode offers bash instead.
  assert.ok(request.body.tools?.some((tool) => tool.function.name === "shell"), "the chat received the native shell tool");
  const pid = hostRoles(during, data).harness;
  const program = during.find((p) => p.pid === pid)?.path;
  assert.equal(program?.toLowerCase(), join(installNew, "resources", "host", "botkins-host.exe").toLowerCase(), "the packaged harness served the turn");
  assert.deepEqual(findFiles(data, "opencode.exe"), [], "the fresh profile downloaded no OpenCode engine");
  const engines = [...during, ...related(running)].filter((p) => p.name?.toLowerCase() === "opencode.exe");
  assert.equal(describe(engines), "", "OpenCode ran during the chat or remained after it");
});

step("c", "a bot runs a real shell command and its output comes back", 8, async () => {
  const { page } = running ?? (await start(installNew, newUser));
  await openChat(page, ADA);
  await say(page, "Run the hostname command");
  await allowAndReply(page, new RegExp("It answered: [\\s\\S]*" + hostname(), "i"));
  await picture(page, "c-command");
  const answered = model.asked.map((asked) => resultOf(asked.body)).findLast((result) => result !== null);
  console.log("the tool answered:", answered);
  assert.match(answered, new RegExp(hostname(), "i"), "the engine gave the model what the command printed");
});

step("d", "Stop ends a running command and everything it started", 8, async () => {
  const { page } = running ?? (await start(installNew, newUser));
  await openChat(page, ADA);
  await say(page, "Start the helper programs");
  const approve = page.getByRole("button", { name: "Approve", exact: true }).first();
  const started = () => processes().filter((p) => STARTED.test(p.cmd ?? ""));
  await expect(async () => {
    if (await approve.isVisible().catch(() => false)) await approve.click().catch(() => {});
    const now = started();
    for (const mark of ["-n 611", "-n 612", "spawner.cjs"]) assert.ok(now.some((p) => p.cmd.includes(mark)), mark + " runs: " + describe(now));
  }).toPass({ timeout: 120_000, intervals: [2000] });
  const before = started();
  note(join(logs, "stop-before.txt"), describe(before));
  await picture(page, "d-running");
  await page.getByRole("button", { name: "Stop reply" }).first().click({ timeout: 30_000 });
  await expect.poll(() => describe(stillThere(before, processes())), { message: "processes left after Stop", timeout: 45_000, intervals: [2000] }).toBe("");
  assert.equal(describe(started()), "", "something that the command started still runs");
  await picture(page, "d-stopped");
  await say(page, "Are you there after the stop");
  await replies(page, "You said: Are you there after the stop");
});

step("e", "quitting leaves no process behind, and a second start shows the same chat", 10, async () => {
  if (!running) await start(installNew, newUser);
  await openChat(running.page, ADA);
  await replies(running.page, "You said: Are you there after the stop", 30_000);
  const earlier = await spoken(running.page);
  const before = await quit("e-quit");
  note(join(logs, "quit-before.txt"), describe(before));
  const { page } = await start(installNew, newUser);
  await openChat(page, ADA);
  await replies(page, "You said: Are you there after the stop");
  await expect.poll(() => spoken(page), { message: "the same messages", timeout: 60_000 }).toEqual(earlier);
  await picture(page, "e-second-start");
});

step("f", "a killed host comes back and loses no message", 10, async () => {
  const { page, data } = running ?? (await start(installNew, newUser));
  await openChat(page, ADA);
  const earlier = await spoken(page);
  await say(page, "Before the crash");
  await replies(page, "You said: Before the crash");
  await say(page, "Tell me a long story");
  await expect(assistants(page).filter({ hasText: "Once upon a time" }).last()).toBeVisible({ timeout: 60_000 });
  const old = hostRoles(processes(), data);
  assert.equal(Object.keys(old).length, 4, "the host's four processes run: " + JSON.stringify(old));
  await picture(page, "f-before-kill");
  execFileSync("taskkill", ["/F", "/IM", "botkins-host.exe"], { stdio: "inherit" });
  await expect.poll(() => Object.values(hostRoles(processes(), data)).filter((pid) => !Object.values(old).includes(pid)).length, { message: "a new host", timeout: 90_000, intervals: [2000] }).toBe(4);
  await expect.poll(() => page.evaluate(() => window.botkins.snapshot().then((held) => held.chats.length, () => 0)), { message: "the new host answers the window", timeout: 90_000 }).toBeGreaterThan(0);
  await expect.poll(() => spoken(page), { message: "every message, once", timeout: 60_000 }).toEqual([...earlier, "Before the crash", "Tell me a long story"]);
  await picture(page, "f-back");
  await say(page, "After the crash");
  await replies(page, "You said: After the crash", 4 * 60_000);
  assert.deepEqual(await spoken(page), [...earlier, "Before the crash", "Tell me a long story", "After the crash"]);
  await picture(page, "f-after");
  keep("f", data);
});

/** The published zip of the old version, checked against what the release says it is. */
async function downloadOld() {
  const folder = join(base, "download");
  mkdirSync(folder, { recursive: true });
  const name = `Botkins-${OLD}-win.zip`;
  const at = `https://github.com/${REPO}/releases/download/v${OLD}/`;
  const file = join(folder, name);
  const response = await fetch(at + name);
  assert.ok(response.ok, "download " + name + ": HTTP " + response.status);
  await pipeline(Readable.fromWeb(response.body), createWriteStream(file));
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  const found = hash.digest("hex");
  const sums = await (await fetch(at + "SHA256SUMS")).text();
  let expected = sums.split(/\r?\n/).map((line) => line.split("  ")).find(([, listed]) => listed === name)?.[0];
  let source = "SHA256SUMS";
  if (!expected) {
    // The release's signed checksums list only what the updaters take; the Windows zip is not among them.
    const token = process.env.GH_TOKEN;
    const release = await (await fetch(`https://api.github.com/repos/${REPO}/releases/tags/v${OLD}`, { headers: { accept: "application/vnd.github+json", ...(token && { authorization: "Bearer " + token }) } })).json();
    expected = release.assets?.find((asset) => asset.name === name)?.digest?.replace("sha256:", "");
    source = "the digest GitHub keeps of the release's file";
  }
  assert.equal(found, expected, name + " is what the release holds (" + source + ")");
  console.log("checked", name, "against", source);
  results.oldChecksum = source;
  return file;
}

step("g", `the update from ${OLD} by hand keeps bot, chat, settings and secrets, and a new reply works`, 25, async () => {
  await endRunning("f-quit");
  const zip = await downloadOld();
  unzip(zip, installOld);
  note(join(logs, "size-old.json"), { zip: statSync(zip).size, unpacked: sizeOf(installOld) });

  // A fresh data folder. Where the system does not take the profile of the test, both scenarios would share one.
  const used = results.dataFolder;
  if (used && !used.toLowerCase().startsWith(newUser.folder.toLowerCase()) && existsSync(used)) renameSync(used, used + " (first scenario)");

  // The old app, as a person had it.
  let { page, app, data } = await start(installOld, updater);
  assert.equal(await app.evaluate(({ app }) => app.getVersion()), OLD);
  results.dataFolderUpdate = data;
  await newBot(page, OLGA);
  const saved = await page.evaluate(async (value) => {
    const { botkins } = window;
    await botkins.setPreferences({ showUpdates: false, clarificationInstructions: "Ask before you water the plants.", appearance: { theme: "dark" } });
    return botkins.saveSavedCredential({ name: "Proof login", kind: "api-key", value });
  }, SECRET);
  await say(page, "Hello from the old app");
  await replies(page, "You said: Hello from the old app", 12 * 60_000);
  assert.equal((await page.evaluate((id) => window.botkins.checkSavedCredential(id), saved)).ok, true, "the old app reads what it saved");
  const chosen = await settings(page);
  await picture(page, "g-old-app");
  await quit("g-old");
  note(join(logs, "old-data.json"), { data, files: sizeOf(data) });

  // The new app, on the same data folder.
  ({ page, app, data } = await start(installNew, updater));
  assert.equal(data, results.dataFolderUpdate, "both apps keep their data in the same folder");
  await openChat(page, OLGA);
  await replies(page, "You said: Hello from the old app");
  assert.equal(await page.getByRole("heading", { name: "Allow AI sharing in Botkins?" }).count(), 0, "the choice about AI sharing is kept");
  assert.deepEqual(await bots(page), ["Olga"]);
  const kept = await settings(page);
  for (const key of ["aiSharing", "onboarded", "showUpdates", "clarificationInstructions"]) assert.deepEqual(kept[key], chosen[key], "the setting " + key);
  assert.equal(kept.appearance.theme, "dark", "the theme");
  await say(page, "Hello from the new app");
  await replies(page, "You said: Hello from the new app", 12 * 60_000);
  assert.equal(askedWith(), "Bearer " + KEY, "the key the old app saved still opens");
  const list = await page.evaluate(() => window.botkins.savedCredentials());
  assert.equal(list.locked, false, "the vault is not locked");
  assert.ok(list.entries.some((entry) => entry.id === saved && entry.name === "Proof login"), "the saved credential is listed");
  assert.equal((await page.evaluate((id) => window.botkins.checkSavedCredential(id), saved)).ok, true, "the saved credential opens");
  await picture(page, "g-new-app");
  results.credential = saved;
  await quit("g-new");
});

step("h", `going back to ${OLD} opens the data and shows what was written under the new version`, 15, async () => {
  await endRunning("g-quit");
  const { page, app } = await start(installOld, updater);
  assert.equal(await app.evaluate(({ app }) => app.getVersion()), OLD);
  await openChat(page, OLGA);
  await replies(page, "You said: Hello from the new app");
  await expect.poll(() => spoken(page), { timeout: 60_000 }).toEqual(["Hello from the old app", "Hello from the new app"]);
  assert.deepEqual(await bots(page), ["Olga"]);
  assert.equal((await settings(page)).clarificationInstructions, "Ask before you water the plants.");
  if (results.credential) assert.equal((await page.evaluate((id) => window.botkins.checkSavedCredential(id), results.credential)).ok, true, "the saved credential opens");
  await say(page, "Back on the old app");
  await replies(page, "You said: Back on the old app", 12 * 60_000);
  assert.equal(askedWith(), "Bearer " + KEY, "the key still opens");
  await picture(page, "h-old-app-again");
  await quit("h");
});

after(async () => {
  if (skip) return;
  if (running) {
    keep("end");
    await running.app.close().catch(() => {});
  }
  for (const name of ["Botkins.exe", "botkins-host.exe", "bk-exec.exe", "opencode.exe"]) {
    try {
      execFileSync("taskkill", ["/F", "/T", "/IM", name], { stdio: "ignore" });
    } catch {
      // Nothing of that name runs.
    }
  }
  await model?.close();
});
