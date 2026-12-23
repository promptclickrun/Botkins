// Real renderer and keyboard. Keep sends local by intercepting IPC before typing.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron, expect } from "@playwright/test";
import { seedApp } from "./starter.mjs";
import { home, search } from "./welcome-helper.mjs";

const dir = mkdtempSync(join(tmpdir(), "botkins-authoring-"));
seedApp(dir);
const env = { ...process.env, BOTKINS_DATA_DIR: dir };
delete env.ELECTRON_RUN_AS_NODE;
const shots = process.env.MARKDOWN_SHOTS;
const mod = process.platform === "darwin" ? "Meta" : "Control";
let app;
try {
  app = await _electron.launch({ args: ["."], env });
  const page = await home(app);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await search(page, "New chat");
  await page.getByRole("dialog").getByRole("button", { name: /Pip/ }).click();
  await page.evaluate(async () => {
    const project = await window.botkins.createProject({ name: "Launch", description: "Example" });
    await window.botkins.setChatProject((await window.botkins.snapshot()).chats[0].id, project);
  });
  await expect(page.locator(".project-label")).toContainText("Launch");
  await app.evaluate(({ ipcMain, BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0].setSize(1100, 820);
    ipcMain.removeHandler("link.pullRequests");
    ipcMain.handle("link.pullRequests", (_event, where, query) => ({
      available: true, items: where.chatId && query === "42"
        ? [{ number: 42, title: "Fix [login]", url: "https://github.com/example/botkins/pull/42", state: "open" }]
        : [],
    }));
    globalThis.sent = [];
    ipcMain.removeHandler("send");
    ipcMain.handle("send", (_event, _chat, text) => {
      globalThis.sent.push(text);
      return new Promise((resolve) => {
        globalThis.done = resolve;
      });
    });
  });
  const input = page.getByRole("combobox", { name: "Message", exact: true });
  const button = (name) => page.getByRole("button", { name, exact: true });
  async function shoot(name) {
    if (!shots) return;
    mkdirSync(shots, { recursive: true });
    await page.screenshot({ path: join(shots, name + ".png") });
  }
  // Mention offsets in a formatted draft are different from their offsets in the wire text.
  await input.pressSequentially("**ask** @sc");
  await expect(page.getByRole("group", { name: "Teammates" }).getByRole("option")).toContainText("Scout");
  await input.press("Enter");
  await expect(input).toHaveValue("ask @Scout ");
  await input.pressSequentially("#42");
  const pull = page.getByRole("option", { name: /Fix .*login/ });
  await expect(pull).toBeVisible();
  await pull.click();
  await expect(input).toHaveValue("ask @Scout #42 Fix [login] ");
  await input.press(mod + "+Shift+m");
  await expect(input).toHaveValue("**ask** @Scout #42 Fix [login] ");
  await input.press(mod + "+Shift+m");
  await input.fill("");
  const typed = "**bold** *emphasis* ~~gone~~ `code`";
  await input.pressSequentially(typed);
  await expect(input).toHaveValue("bold emphasis gone code");
  await expect(page.locator(".author-ink .author-bold")).toHaveText("bold");
  await input.press(mod + "+Shift+m");
  await expect(input).toHaveValue(typed);
  await input.press(mod + "+Shift+m");
  await input.fill("");
  await input.press(mod + "+b");
  await input.pressSequentially("words");
  await expect(page.locator(".author-ink .author-bold")).toHaveText("words");
  // Bold off keeps the word bold and what follows plain. A space never shows the markers, and bold goes on after it.
  const bold = page.locator(".author-ink .author-bold");
  await input.fill("");
  await button("Format message").click();
  await button("Bold").click();
  await expect(button("Bold")).toHaveAttribute("aria-pressed", "true");
  await input.pressSequentially("test");
  await button("Bold").click();
  await expect(button("Bold")).not.toHaveAttribute("aria-pressed", "true");
  await expect(bold).toHaveText("test");
  await input.pressSequentially(" plain ");
  await expect(input).toHaveValue("test plain ");
  await expect(bold).toHaveText("test");
  await button("Bold").click();
  await input.pressSequentially("two");
  await input.press("Space");
  await expect(input).toHaveValue("test plain two ");
  await expect(button("Bold")).toHaveAttribute("aria-pressed", "true");
  await shoot("bold-space");
  await input.pressSequentially("words");
  await expect(bold.last()).toHaveText("two words");
  await input.press(mod + "+b");
  await input.pressSequentially(" end");
  await input.press(mod + "+Shift+m");
  await expect(input).toHaveValue("**test** plain **two words** end");
  await input.press(mod + "+Shift+m");
  await input.fill("");
  await button("Format message").click();
  await input.fill("Selected");
  await input.selectText();
  await input.press(mod + "+b");
  await expect(page.locator(".author-ink .author-bold")).toHaveText("Selected");
  await input.press(mod + "+z");
  await expect(page.locator(".author-ink .author-bold")).toHaveCount(0);
  await input.press(mod + "+Shift+z");
  await expect(page.locator(".author-ink .author-bold")).toHaveText("Selected");

  const md =
    "# Launch notes\n- **Review** the [guide](https://example.org)\n- *Check* `app.ts` and ~~old~~ new paths\n> Ready for Friday?\n\n| Task | Who |\n| --- | --- |\n| Draft | Ada |\n\n```js\nconst day = 5;\n```  ";
  await input.fill("");
  await app.evaluate(({ clipboard }, text) => clipboard.writeText(text), md);
  await input.press(mod + "+v");
  await expect(input).toHaveValue(/^Launch notes\n• Review the guide/);
  await button("Format message").click();
  await input.press(mod + "+Home");
  await shoot("composer");
  await button("Markdown source").click();
  await expect(input).toHaveValue(md);
  await shoot("source");
  await button("Markdown source").click();
  await input.press("Enter");
  const bubble = page.locator("article.user").last();
  await expect(bubble.locator("strong")).toHaveText("Review");
  await expect(bubble.getByRole("table")).toHaveCount(1);
  await expect(bubble.locator("pre")).toContainText("const day");
  assert.deepEqual(await app.evaluate(() => globalThis.sent), [md]);
  await shoot("optimistic");
  await app.evaluate(() => globalThis.done());
  for (const size of [120, 30000]) {
    await input.fill("**header**\n" + "a word ".repeat(Math.floor(size / 7)));
    await input.press(mod + "+End");
    await input.evaluate((el) => {
      window.latencies = [];
      // Start at the browser input event. Stop after React has updated
      // the formatted glyphs and a layout read has forced their placement.
      let at;
      const layer = el.parentElement.querySelector(".author-ink");
      const observer = new MutationObserver(() => {
        if (at === undefined) return;
        layer.getBoundingClientRect();
        window.latencies.push(performance.now() - at);
        at = undefined;
      });
      observer.observe(layer, { subtree: true, childList: true, characterData: true });
      el.addEventListener(
        "input",
        () => {
          at = performance.now();
        },
        { capture: true, signal: (window.measurement = new AbortController()).signal },
      );
      window.measurement.signal.onabort = () => observer.disconnect();
    });
    await input.pressSequentially("writing a few more words in this draft");
    const delays = await input.evaluate(() => {
      window.measurement.abort();
      return window.latencies.sort((a, b) => a - b);
    });
    assert.ok(delays.length >= 35);
    console.log({
      size,
      samples: delays.length,
      p50: delays[Math.floor(delays.length * 0.5)],
      p95: delays[Math.floor(delays.length * 0.95)],
    });
    assert.ok((await input.inputValue()).endsWith("this draft"));
  }
  assert.deepEqual(errors, []);
} finally {
  await app?.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
