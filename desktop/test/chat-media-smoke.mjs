// With VITE_GIPHY_WEB_KEY=local-fixture-only at build time, also exercise the SDK against local responses.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron, expect } from "@playwright/test";
import { seedApp } from "./starter.mjs";
import { home } from "./welcome-helper.mjs";

const dir = mkdtempSync(join(tmpdir(), "botkins-chat-media-"));
seedApp(dir);
const env = { ...process.env, BOTKINS_DATA_DIR: dir };
delete env.ELECTRON_RUN_AS_NODE;
const gif = Buffer.from("R0lGODlhDAAMAPAAAAAA/wAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQAFAAAACwAAAAADAAMAAACCoSPqcvtD6OclBUAIfkEABQAAAAsAAAAAAwADACA/6UAAAAAAgqEj6nL7Q+jnJQVADs=", "base64");
const path = join(dir, "local.gif");
writeFileSync(path, gif);
const item = { id: "sample123", title: "Sample", username: "artist", images: { fixed_height: { url: "https://media2.giphy.com/media/sample123/200.gif?rid=200.gif", width: "120", height: "100" } } };
let app;
try {
  app = await _electron.launch({ args: ["."], env });
  const page = await home(app);
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  const queries = [];
  await page.route("https://api.giphy.com/**", route => {
    const url = new URL(route.request().url());
    queries.push(url.searchParams.get("q"));
    return route.fulfill({ headers: { "access-control-allow-origin": "*" }, json: {
      data: url.pathname.endsWith(item.id) ? item : [item], meta: { response_id: "fixture" }, pagination: { total_count: 1 },
    } });
  });
  await page.route("https://media2.giphy.com/**", route => route.fulfill({ body: gif, contentType: "image/gif" }));
  await page.getByRole("button", { name: "New chat", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: /Pip/ }).click();
  await app.evaluate(({ ipcMain }, path) => {
    ipcMain.removeHandler("chooseFiles");
    ipcMain.handle("chooseFiles", () => [{ path, name: "local.gif" }]);
    ipcMain.removeHandler("send");
    ipcMain.handle("send", (_event, chatId, text, options) => new Promise((resolve, reject) => {
      globalThis.heldSend = { chatId, text, options, resolve, reject };
    }));
  }, path);
  const button = name => page.getByRole("button", { name, exact: true });
  const choose = async name => {
    await button("Attach files").click();
    await page.getByRole("menuitem", { name, exact: true }).click();
  };
  const input = page.getByRole("combobox", { name: "Message" });
  await expect(input).toHaveAttribute("placeholder", /Message Pip/);
  await input.fill("Here");
  await expect(input).toHaveValue("Here");
  await choose("Draw a sketch");
  await expect(button("Add")).toBeDisabled();
  const canvas = page.locator(".sketch-dialog canvas");
  const rect = await canvas.boundingBox();
  await page.mouse.move(rect.x + 60, rect.y + 60);
  await page.mouse.down();
  await page.mouse.move(rect.x + 140, rect.y + 140, { steps: 12 });
  await page.mouse.up();
  await button("Undo").click();
  await expect(button("Add")).toBeDisabled();
  await button("Redo").click();
  if (process.env.MEDIA_SHOTS) await page.screenshot({ path: join(process.env.MEDIA_SHOTS, "sketch.png") });
  await button("Add").click();
  const sketch = page.locator(".composer-tile").first();
  await expect(sketch.locator("img")).toBeVisible();
  await expect(input).toHaveValue("Here");
  const png = readFileSync(await sketch.getAttribute("title"));
  assert.equal(png.subarray(1, 4).toString(), "PNG");
  assert.ok(png.readUInt32BE(16) > 80 && png.readUInt32BE(16) < 1440, "crops to ink");
  await choose("Add a GIF");
  await expect(page.getByRole("dialog", { name: "Add a GIF" })).toBeVisible();
  const search = page.getByRole("searchbox", { name: "Search GIPHY" });
  const configured = await search.isVisible();
  if (configured) {
    await expect(button("Add Sample to draft")).toBeVisible();
    await expect(button("Add Sample to draft").locator("img")).toBeVisible();
    if (process.env.MEDIA_SHOTS) await page.screenshot({ path: join(process.env.MEDIA_SHOTS, "picker.png") });
    await search.fill("one & two");
    await expect.poll(() => queries.includes("one & two")).toBe(true);
    await button("Add Sample to draft").click();
    await expect(page.locator(".giphy-draft img")).toBeVisible();
  } else {
    await expect(page.getByRole("dialog")).toContainText("Choose files");
    await button("Close GIFs").click();
  }
  await expect(input).toHaveValue("Here");
  await choose("Choose files");
  await expect(input).toHaveValue("Here");
  await expect(page.locator(".composer-tile")).toHaveCount(configured ? 3 : 2);
  assert.equal(await app.evaluate(() => !!globalThis.heldSend), false);
  await button("Send message").click();
  await expect(page.locator("article.user")).toContainText("Here");
  const sent = await app.evaluate(() => ({ text: globalThis.heldSend.text, options: globalThis.heldSend.options }));
  assert.equal(sent.text, configured ? "Here\n\nhttps://giphy.com/gifs/sample123" : "Here");
  assert.equal(sent.options.attachments.length, 2);
  assert.ok(!JSON.stringify(sent).includes("data:image/"));
  if (configured) {
    const preview = page.locator("article.user .giphy-message");
    await expect(preview.locator("img")).toBeVisible();
    await preview.getByRole("button", { name: "Pause GIF" }).click();
    await expect(preview.locator("canvas")).toBeVisible();
    await preview.getByRole("button", { name: "Play GIF" }).click();
    await expect(preview.locator("img")).toBeVisible();
  }
  const local = page.locator("article.user .chat-carousel-slide .gif-player");
  await expect(local).toHaveCount(1);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(local.locator("canvas")).toHaveCount(1);
  await app.evaluate(() => globalThis.heldSend.reject(new Error("Offline")));
  await expect(input).toHaveValue("Here");
  await expect(page.locator(".composer-tile")).toHaveCount(configured ? 3 : 2);
  assert.deepEqual(errors, []);
  console.log("Cropped sketch, local GIF and refused send restored; GIPHY:", configured ? "fixture search and inline playback" : "unconfigured fallback");
} finally {
  if (app) await app.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
