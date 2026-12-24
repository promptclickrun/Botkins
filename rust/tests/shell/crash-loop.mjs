// A message sent around the moment the workspace dies: it is shown as sent once, or given back to the person to send
// again. It never stays "Sending", and it is never in the chat twice. Run by hand, since it takes minutes:
//
//   node crash-loop.mjs [tries]
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { withEngine } from "../parity/lib.mjs";
import { MODEL, startModel } from "../parity/model.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const desktop = resolve(here, "../../../desktop");
const { _electron } = createRequire(join(desktop, "package.json"))("@playwright/test");
const host = process.env.BOTKINS_HOST_BIN || join(process.env.CARGO_TARGET_DIR || resolve(here, "../../target"), "debug/botkins-host");
const tries = Number(process.argv[2] ?? 40);
const root = realpathSync(mkdtempSync(join(tmpdir(), "bk-loop-")));
const processes = () => Object.fromEntries(spawnSync("/bin/ps", ["-axo", "pid=,command="], { encoding: "utf8" }).stdout.split("\n").flatMap((line) => {
  const [, pid, does] = /^\s*(\d+) \S*botkins-host --root (?:.*?) (role \S+|run)/.exec(line.includes(root) ? line : "") ?? [];
  return pid ? [[does.replace("role ", ""), Number(pid)]] : [];
}));

const model = await startModel((text) => (/Reply with the title/.test(text) ? "A title" : { text: "Yes.", pace: 5 }));
withEngine(root);
mkdirSync(join(root, "home"));
const env = {
  ...process.env, BOTKINS_DATA_DIR: root, BOTKINS_HOST: "rust", BOTKINS_HOST_BIN: host, BOTKINS_FOLDERS_HOME: join(root, "home"), BOTKINS_SIGNED_OUT: "1", BOTKINS_KEY_SOURCE: "file",
  BOTKINS_LINK_BIND: "127.0.0.1", BOTKINS_PROVIDERS: "openai-api,botkins", HTTPS_PROXY: "http://127.0.0.1:9", HTTP_PROXY: "http://127.0.0.1:9", NO_PROXY: "127.0.0.1,localhost",
};
delete env.ELECTRON_RUN_AS_NODE;
const fixtures = [join(here, "native-watch.cjs"), join(desktop, "test/fixtures/quiet-windows.cjs")];
let app;
const launch = async () => {
  app = await _electron.launch({ cwd: desktop, args: [...fixtures.flatMap((file) => ["-r", file]), "."], env });
  const page = await app.firstWindow();
  await page.waitForFunction(() => !!window.botkins);
  return page;
};
const outcomes = { sent: 0, "given back": 0, stuck: 0 };
let failed = false;
try {
  let page = await launch();
  await page.evaluate(async ([baseUrl, model]) => {
    const { botkins } = window;
    await botkins.providerConfigure("openai-api", { baseUrl, api: "completions", models: [{ id: model, contextWindow: 200000, maxOutput: 8192 }] });
    await botkins.setModel("global", null, { provider: "openai-api", model });
    await botkins.addBot({ name: "Ada", role: "Helper", instructions: "Be brief.", color: "blue" });
    await botkins.setPreferences({ onboarded: true, aiSharing: "allow" });
  }, [model.baseUrl, MODEL]);
  await page.reload();
  await page.getByRole("button", { name: "Continue without a profile" }).click({ timeout: 60000 });
  const given = {};
  for (let n = 1; n <= tries; n++) {
    // Each on a start of its own: a workspace that dies again and again is started later each time.
    if (n > 1) page = await launch();
    await page.getByRole("button", { name: /^Ada, Helper, / }).click({ timeout: 60000 });
    const box = page.getByLabel("Message", { exact: true });
    await box.waitFor();
    const text = `Try number ${n}.`;
    const before = processes().workspace;
    // Every other one dies just after the message was sent, with the answer still to come.
    const wait = n % 2 ? Math.round(Math.random() * 1500) : -Math.round(Math.random() * 60);
    if (wait >= 0) {
      process.kill(before, "SIGKILL");
      await sleep(wait);
    }
    await box.fill(text);
    await box.press("Enter");
    if (wait < 0) {
      await sleep(-wait);
      process.kill(before, "SIGKILL");
    }
    const began = Date.now();
    let outcome = "stuck";
    while (Date.now() - began < 30000) {
      const now = await page.evaluate((text) => {
        const rows = [...document.querySelectorAll("article.user")].filter((row) => row.textContent.includes(text));
        return { shown: rows.some((row) => row.getAttribute("aria-label") !== "Sending message"), sending: rows.some((row) => row.getAttribute("aria-label") === "Sending message") };
      }, text);
      if (now.shown) { outcome = "sent"; break; }
      if (!now.sending && (await box.inputValue()).includes(text)) { outcome = "given back"; break; }
      await sleep(50);
    }
    outcomes[outcome]++;
    given[text] = outcome;
    console.log(String(n).padStart(3), wait < 0 ? `the end ${-wait} ms after it:` : `${wait} ms after the end:`, outcome, `in ${Date.now() - began} ms`);
    if (outcome === "stuck") {
      failed = true;
      console.log(JSON.stringify(await page.evaluate(async (text) => {
        const state = await window.botkins.snapshot();
        const chat = state.chats[0];
        return { inState: chat.messages.filter((one) => one.text?.includes(text)), queued: state.queued?.[chat.id], runs: state.runs.filter((run) => run.chatId === chat.id).slice(0, 2).map(({ id, status, detail, title }) => ({ id, status, detail, title })) };
      }, text), null, 1));
      const logs = join(root, "logs");
      for (const file of readdirSync(logs)) console.log("--- " + file + "\n" + readFileSync(join(logs, file), "utf8").split("\n").slice(-25).join("\n"));
      const db = new DatabaseSync(join(root, "data/workspace.db"), { readOnly: true });
      console.log("in the database:", db.prepare("SELECT data FROM messages WHERE data LIKE ?").all("%" + text + "%"));
      db.close();
      break;
    }
    await app.close();
  }
  await sleep(3000);
  const db = new DatabaseSync(join(root, "data/workspace.db"), { readOnly: true });
  const count = (text) => db.prepare("SELECT count(*) AS n FROM messages WHERE role = 'user' AND data LIKE ?").get("%" + text + "%").n;
  const wrong = Object.entries(given).filter(([text, outcome]) => count(text) > 1 || (outcome === "sent" && count(text) !== 1));
  const both = Object.entries(given).filter(([text, outcome]) => outcome === "given back" && count(text) === 1).length;
  db.close();
  console.log(JSON.stringify(outcomes), "| given back although it was kept:", both, "| lost or twice:", JSON.stringify(wrong));
  assert.deepEqual(wrong, []);
} finally {
  await app?.close().catch(() => {});
  await model.close();
  for (const pid of Object.values(processes())) process.kill(pid, "SIGKILL");
  if (!process.env.KEEP) rmSync(root, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
