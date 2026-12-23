import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { findChromiumExecutable } from "../desktop/browser/chromium.mjs";
import { Workspace } from "./starter.mjs";
import { tempDir } from "./fake-copilot.mjs";

test("Inbox sheet: private capture, retry, undo, explicit assignment and computer changes", async t => {
  const executablePath = findChromiumExecutable();
  if (!executablePath) return t.skip("Chromium or Google Chrome is not installed");
  const { outputFiles } = await build({
    stdin: {
      contents: `import { createRoot } from 'react-dom/client';
        import './style.css'; import './integrations.css';
        import { InboxTodos } from './InboxTodos';
        const root = createRoot(document.getElementById('app'));
        window.show = (newItem, using = null) => root.render(<InboxTodos state={{ remote: { using, selection: using ? 3 : 2 } }} newItem={newItem} />);
        window.show(0);`,
      loader: "tsx", resolveDir: new URL("../src/", import.meta.url).pathname,
    },
    bundle: true, write: false, jsx: "automatic", outdir: "out", loader: { ".ttf": "empty" },
  });
  const ws = new Workspace(tempDir(t), async () => ({}), () => {});
  t.after(() => ws.close());
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 340, height: 620 } });
  page.setDefaultTimeout(4000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.route("**/*", route => route.abort());
  await page.route("https://localhost/", route => route.fulfill({ contentType: "text/html", body: '<html style="--text-scale:1.2"><body><main id="app"></main></body></html>' }));
  await page.goto("https://localhost/");
  let drop = true;
  const hosts = [];
  await page.exposeFunction("rpc", (request, guard) => {
    hosts.push(guard.hostId);
    const result = ws.inboxTodos.call(request);
    if (request.op === "save" && drop) { drop = false; throw new Error("reply lost"); }
    return result;
  });
  await page.evaluate(() => { window.botkins = { inboxTodos: window.rpc }; });
  await page.addStyleTag({ content: outputFiles.find(file => file.path.endsWith(".css")).text });
  await page.addScriptTag({ content: outputFiles.find(file => file.path.endsWith(".js")).text });
  const button = name => page.getByRole("button", { name, exact: true });
  const title = page.getByRole("textbox", { name: "To-do" });
  const dialog = page.getByRole("dialog");
  await page.getByRole("status").getByText("No to-dos yet.", { exact: true }).waitFor();
  await page.evaluate(() => window.show(1));
  await title.fill("An item");
  await title.press("Enter");
  await dialog.getByRole("alert").waitFor();
  assert.equal(await title.inputValue(), "An item");
  await button("Save").click();
  await dialog.waitFor({ state: "detached" });
  assert.equal(ws.inboxTodos.call({ op: "list" }).items.length, 1);
  assert.equal(ws.tasks.all.length, 0);
  await page.getByRole("checkbox", { name: "An item" }).click();
  await button("Undo").click();
  await page.getByText("An item", { exact: true }).click();
  await button("Shared").click();
  await page.getByRole("checkbox", { name: "Pip" }).check();
  assert.ok(await dialog.evaluate(d => d.scrollWidth <= d.clientWidth));
  await button("Save").click();
  await dialog.waitFor({ state: "detached" });
  assert.deepEqual(ws.inboxTodos.call({ op: "list" }).items[0].sharedWith, ["pip"]);
  assert.equal(ws.tasks.all.length, 0);
  await page.evaluate(() => window.show(2));
  await title.fill("A separate task");
  await button("Assign").click();
  await page.getByRole("radio", { name: "Pip" }).check();
  await title.press("Enter");
  assert.equal(ws.tasks.all.length, 0);
  await button("Assign task").click();
  await dialog.waitFor({ state: "detached" });
  assert.equal(ws.tasks.all.length, 1);
  await button("New to-do").click();
  await title.fill("Local only");
  await page.evaluate(() => window.show(2, { id: "old", name: "Other", state: "online", capabilities: [] }));
  await dialog.waitFor({ state: "detached" });
  assert.ok(!(await page.locator("body").innerText()).includes("An item"));
  // A list that can't be read is not an empty one.
  assert.equal((await page.locator("body").innerText()).trim(), "Update Other to use My to-dos.");
  await page.evaluate(() => window.show(2, { id: "old", name: "Other", state: "offline", capabilities: ["inbox-todos-v1"] }));
  await page.getByText("Reconnect to that computer to open My to-dos.", { exact: true }).waitFor();
  await page.evaluate(() => window.show(3, { id: "old", name: "Other", state: "online", capabilities: [] }));
  await page.getByText(/Update .* to/).first().waitFor();
  assert.deepEqual([...new Set(hosts)], ["local"]);
  assert.deepEqual(errors, []);
});
