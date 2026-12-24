// Settings › Computers with a pairing the keychain can't open now (desktop/remotehosts.mjs lists it as
// "locked"): it stays in the list, says so and can be tried again or unpaired. It can't be opened, used or
// renamed until then, and Computer in use doesn't offer it.
import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import { findChromiumExecutable } from "../desktop/browser/chromium.mjs";

test("a locked computer stays in the list, to try again or unpair", async (t) => {
  const executablePath = findChromiumExecutable();
  if (!executablePath) return t.skip("Chromium or Google Chrome is not installed");
  const { outputFiles } = await build({
    stdin: {
      contents: `import { createRoot } from 'react-dom/client';
        import './style.css'; import './settings.css';
        import { ComputersAndTeams } from './RemoteHosts';
        import ComputerSwitch from './SettingsComputer';
        import { useMenu } from './Pages';
        const root = createRoot(document.getElementById('app'));
        function Page({ state }) {
          const menu = useMenu();
          return <><ComputersAndTeams state={state} menu={menu} open={(id) => window.calls.push(['open', id])} fleet={() => undefined} /><ComputerSwitch state={state} /></>;
        }
        window.show = (state) => root.render(<Page state={state} />);`,
      loader: "tsx", resolveDir: fileURLToPath(new URL("../src/", import.meta.url)),
    },
    bundle: true, write: false, jsx: "automatic", outdir: "out", loader: { ".ttf": "empty", ".png": "empty", ".svg": "empty", ".webp": "empty" },
    // Avatars come from Vite's kit (virtual:botkins-kit); these pages draw none.
    plugins: [{
      name: "no-avatar-kit",
      setup(b) {
        b.onResolve({ filter: /^\.\.?\/(Avatar|botkins)$/ }, (args) => ({ path: args.path, namespace: "no-avatar" }));
        b.onLoad({ filter: /.*/, namespace: "no-avatar" }, () => ({
          contents: "export const lookOf = () => ({ head: 'mallow', palette: 'original' }); export const colorOf = () => '#ffc4d7'; export const botkinArt = () => () => {}; export const useAvatarAnimations = () => false; export const BotAvatar = () => null, hasHead = () => false, activityLabel = () => '', botActivity = () => 'idle', chatActivity = () => 'idle';",
          loader: "js",
        }));
      },
    }],
  });
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 760, height: 900 } });
  page.setDefaultTimeout(30000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route("**/*", (route) => route.abort());
  await page.route("https://localhost/", (route) => route.fulfill({ contentType: "text/html", body: '<html><body class="settings-page"><main id="app"></main></body></html>' }));
  await page.goto("https://localhost/");
  await page.evaluate(() => {
    window.calls = [];
    window.botkins = new Proxy({}, { get: (_t, name) => typeof name !== "string" ? undefined : async (...args) => { window.calls.push([name, ...args]); } });
    window.confirm = (text) => { window.calls.push(["confirm", text]); return false; };
    const host = (id, name, state) => ({ id, name, addedAt: 0, current: false, included: state !== "locked", state });
    window.stateOf = (unified) => ({ bots: [], chats: [], settings: {}, remote: { localName: "Desk", using: null, unified, unifiedEnabled: unified, unifiedHosts: [], selection: 1, hosts: [host("mini", "Mini", "online"), host("locked-1", "Studio", "locked")] } });
  });
  for (const file of outputFiles.filter((item) => item.path.endsWith(".css"))) await page.addStyleTag({ content: file.text });
  await page.addScriptTag({ content: outputFiles.find((item) => item.path.endsWith(".js")).text });
  const calls = () => page.evaluate(() => window.calls.splice(0));
  const row = (name) => page.locator(".host-row").filter({ hasText: name });

  // The shared menu takes a click in a page's first 400 ms for the end of the press that opened it (useMenu in src/Pages.tsx).
  await page.waitForFunction(() => performance.now() > 500);
  for (const unified of [false, true]) {
    await page.evaluate((one) => window.show(window.stateOf(one)), unified);
    const locked = row("Studio");
    await locked.getByText("Locked. Your keychain can't open this pairing right now.", { exact: true }).waitFor();
    assert.equal(await locked.getByRole("button", { name: "Open Studio" }).count(), 0, "it has no page to open");
    assert.equal(await locked.getByRole("button", { name: "Use Studio" }).count(), 0);
    assert.equal(await locked.getByRole("switch").count(), 0);
    assert.equal(await row("Mini").getByRole("button", { name: "Open Mini" }).count(), 1, "the other row is as before");
    await calls();
    await locked.getByRole("button", { name: "Try Studio again" }).click();
    assert.deepEqual(await calls(), [["setUnifiedHostIncluded", "locked-1", true]]);
    await locked.getByRole("button", { name: "More for Studio" }).click();
    await page.getByRole("menuitem", { name: "Unpair" }).waitFor();
    assert.deepEqual(await page.getByRole("menuitem").allTextContents(), ["Unpair"], "nothing to rename or show");
    await page.getByRole("menuitem", { name: "Unpair" }).click();
    assert.deepEqual(await calls(), [["confirm", "Unpair Studio? Pair again to use it here."]], "and Cancel keeps it");
  }
  // Computer in use lists it, and it can't be picked.
  await page.evaluate(() => window.show(window.stateOf(false)));
  const inUse = page.getByRole("radiogroup", { name: "Computer in use" });
  assert.equal(await inUse.getByRole("radio", { name: /^Studio\s*Locked/ }).isDisabled(), true);
  assert.equal(await inUse.getByRole("radio", { name: /^Mini/ }).isDisabled(), false);
  assert.deepEqual(errors, []);
});
