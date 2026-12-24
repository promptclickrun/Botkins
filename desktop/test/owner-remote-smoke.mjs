// An owner's window on another computer, clicked through as a person would (desktop/owner-calls.mjs):
// a real built window (Electron) paired with a real link host in this process. Settings › Credentials
// loads that computer's password managers (never "Checking…" for good) and its saved credentials, and
// Check works on one; Settings › Skills uploads a skill file to it, through this computer's file dialog,
// and adds a folder with the folder browser, which lists that computer's folders.
// Linux: npm run build && xvfb-run -a node test/owner-remote-smoke.mjs
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron, expect } from "@playwright/test";
import { LinkHost } from "../desktop/link/index.mjs";
import { REMOTE_HOSTS } from "../desktop/remotehosts.mjs";
import { Workspace, seedApp } from "./starter.mjs";
import { fakeClient } from "./fake-copilot.mjs";
import { home, openPlace } from "./welcome-helper.mjs";

const dir = mkdtempSync(join(tmpdir(), "botkins-owner-remote-"));
let app, link;
try {
  const watchers = new Set();
  const ws = new Workspace(join(dir, "host"), fakeClient().client, () => watchers.forEach((fn) => fn()));
  const uploads = [];
  const folders = [];
  const skillFolder = join(dir, "host-skills", "garden");
  mkdirSync(skillFolder, { recursive: true });
  writeFileSync(join(skillFolder, "SKILL.md"), "---\nname: garden\ndescription: Keeps the garden.\n---\nWater on Thursday.");
  const handlers = {
    skills: () => ({ skills: [], folders: [], plugins: [], disabled: [] }),
    "skills.upload": (file) => (uploads.push([file.filename, file.bots]), { added: ["weather"], conflicts: [] }),
    listFolders: (path) => ({ path: path ?? join(dir, "host-skills"), parent: null, folders: [{ name: "garden", path: skillFolder }] }),
    addSkillFolderAt: (path, { bots }) => (folders.push([path, bots]), { kind: "skill", name: "garden" }),
  };
  link = new LinkHost({
    dir: join(dir, "link"),
    port: 0,
    managerSearchPath: [],
    backend: {
      info: () => ({ app: "botkins", version: "9.9.9", platform: "linux" }),
      capabilities: [REMOTE_HOSTS, "install-bots-v1"],
      snapshot: () => ws.snapshot(),
      subscribe: (fn) => (watchers.add(fn), () => watchers.delete(fn)),
      call: async (method, args) => {
        if (!handlers[method]) throw new Error("not in this smoke: " + method);
        return handlers[method](...args);
      },
    },
  });
  await link.start();
  await link.setEnabled(true);
  link.renameComputer?.("Cloud");
  const saved = await link.credentials.save({ name: "Deploy key", kind: "api-key", value: "sk-smoke-REMOTE-VALUE-42" });

  seedApp(join(dir, "client"));
  const skillFile = join(dir, "weather.md");
  writeFileSync(skillFile, "---\nname: weather\ndescription: Says the weather.\n---\nLook outside.");
  const env = { ...process.env, BOTKINS_DATA_DIR: join(dir, "client"), BOTKINS_PROVIDERS: "copilot", BOTKINS_TOOL_PATH: join(dir, "no-tools") };
  delete env.ELECTRON_RUN_AS_NODE;
  app = await _electron.launch({ args: ["--no-sandbox", "."], env });
  const page = await home(app);
  await page.setViewportSize({ width: 1180, height: 820 });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.evaluate(async ({ address, code }) => {
    const host = await window.botkins.pairRemoteHost({ address, code });
    await window.botkins.useRemoteHost(host.id);
  }, { address: "127.0.0.1:" + link.status().port, code: link.startPairing().code });
  await expect.poll(() => page.evaluate(() => window.botkins.snapshot().then((s) => s.remote?.using?.state)), { timeout: 30_000 }).toBe("online");
  // This computer's file dialog answers with the skill file.
  await app.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
  }, skillFile);

  await openPlace(page, "Settings");
  const settings = page.getByRole("dialog", { name: "Settings" });
  const tab = (name) => settings.getByRole("tablist", { name: "Settings" }).getByRole("tab", { name, exact: true });

  // Credentials: the managers load from Cloud, the saved one is listed, and Check reads it there.
  await tab("Permissions").click();
  await settings.getByRole("button", { name: /^Credential Vault/ }).click();
  await expect(settings.getByText("That can only be done on", { exact: false })).toHaveCount(0);
  await expect(settings.getByRole("button", { name: "Check again" })).toBeVisible({ timeout: 30_000 });
  await expect(settings.getByText("Not installed").first()).toBeVisible({ timeout: 30_000 });
  await settings.getByRole("button", { name: "Check Deploy key" }).click();
  await expect(settings.getByText("Can be read now.")).toBeVisible({ timeout: 30_000 });
  assert.equal(await page.evaluate(() => document.body.innerText.includes("sk-smoke-REMOTE-VALUE-42")), false, "no value in the window");
  assert.ok(saved);

  // Skills: Upload skill reads the file here and sends it to Cloud.
  await tab("Apps & skills").click();
  await settings.getByRole("button", { name: /^Skills/ }).click();
  await settings.getByRole("button", { name: "Add skill" }).first().click();
  await page.getByRole("menuitem", { name: "Upload skill" }).click();
  const upload = page.getByRole("dialog", { name: "Upload skill" });
  await upload.getByRole("checkbox", { name: "Pip" }).check();
  await upload.getByRole("button", { name: "Upload skill" }).click();
  await expect(settings.getByText("Added 1 skill.")).toBeVisible({ timeout: 30_000 });
  assert.deepEqual(uploads, [["weather.md", ["pip"]]]);
  // Add from folder: the folder browser lists Cloud's folders, and the one chosen is added there.
  await settings.getByRole("button", { name: "Add skill" }).first().click();
  await page.getByRole("menuitem", { name: "Add from folder…" }).click();
  const sheet = page.getByRole("dialog").filter({ hasText: "garden" }).last();
  await sheet.getByText("garden", { exact: true }).click();
  await sheet.getByRole("checkbox", { name: /All bots/ }).check();
  await sheet.getByRole("button", { name: /^(Choose|Use|Add)/ }).last().click();
  await expect(settings.getByText("Added the skill garden.")).toBeVisible({ timeout: 30_000 });
  assert.deepEqual(folders, [[skillFolder, "all"]]);
  assert.deepEqual(errors, []);
  console.log("Owner's window on Cloud: credentials loaded and checked, a skill uploaded, a folder added there.");
} finally {
  await app?.close();
  await link?.stop();
  rmSync(dir, { recursive: true, force: true });
}
