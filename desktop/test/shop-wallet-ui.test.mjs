import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { findChromiumExecutable } from "../desktop/browser/chromium.mjs";
import { grantInput } from "../src/shared/shopWalletForm.ts";

test("store limits reject ambiguous domains and amounts rather than rounding", () => {
  const draft = { shop: "tea.myshopify.com", currency: "JPY", limit: "1200", perOrder: "400", period: "total", purpose: "tea" };
  const grant = grantInput(draft);
  assert.equal(grant.limit, 1200);
  assert.equal(grant.perOrder, 400);
  assert.ok(grant.intent.length >= 100 && grant.intent.length <= 500);
  assert.match(grant.intent, /tea.*JPY 400.*JPY 1200.*total/);
  assert.ok(!grant.intent.includes(draft.shop));
  for (const purpose of ["", "store.example", "https://example.org", "me@example.org", "123 Main St", "4111 1111 1111 1111", "tea".repeat(200)]) {
    assert.equal(typeof grantInput({ ...draft, purpose }), "string");
  }
  for (const change of [{ shop: "tea.myshopify.com.test" }, { shop: "a.b.myshopify.com" }, { shop: "tea.myshopify.com/" },
    { limit: "399" }, { perOrder: "1.5" }, { limit: "1e6" }, { limit: "9007199254740992" }, { perOrder: "0" }]) {
    assert.equal(typeof grantInput({ ...draft, ...change }), "string");
  }
});

test("Wallet opens consent only for an explicit Shop action and refreshes once on return", async t => {
  const executablePath = findChromiumExecutable();
  if (!executablePath) return t.skip("Chromium is not installed");
  const { outputFiles } = await build({
    stdin: { contents: `import { createRoot } from 'react-dom/client';
      import './style.css'; import './integrations.css';
      import { ShopWalletRows } from './ShopWalletRows';
      createRoot(document.getElementById('app')).render(<ShopWalletRows />);`,
      loader: "tsx", resolveDir: new URL("../src/", import.meta.url).pathname },
    bundle: true, write: false, jsx: "automatic", outdir: "out", loader: { ".ttf": "empty", ".webp": "empty" },
    plugins: [{ name: "dialogs", setup(build) {
      build.onLoad({ filter: /Pages\.tsx$/ }, () => ({ contents: "export const useAsk = () => ({ ask: async options => confirm(options.body) });" }));
    } }],
  });
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({ executablePath });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 380, height: 740 } });
  page.setDefaultTimeout(4000);
  await page.route("**/*", route => route.abort());
  await page.setContent('<main id="app"></main>');
  await page.evaluate(() => {
    const status = { connected: true, canConnect: true, canPay: true, canGrant: true, permissions: [], orders: [], approvalUrl: "https://shop.app/approve" };
    status.orders = [1, 2].map(id => ({ id, shop: "tea.myshopify.com", currency: "USD", at: id, amount: 125, status: "paid" }));
    window.calls = [];
    window.botkins = {
      shopWalletStatus: async () => status,
      shopWalletAction: async input => {
        window.calls.push(input);
        if (input.action === "refresh") status.permissions = [{ ...window.calls[0], id: "grant", active: true, used: 100, pending: 125, remaining: 775 }];
        return status;
      },
      openLink: async url => window.calls.push(url),
    };
  });
  await page.addStyleTag({ content: outputFiles.find(f => f.path.endsWith(".css")).text });
  await page.addScriptTag({ content: outputFiles.find(f => f.path.endsWith(".js")).text });
  const click = name => page.getByRole("button", { name, exact: true }).click();
  await click("Add store");
  await click("tea.myshopify.com · USD");
  await page.getByLabel("What can bots buy?").fill("Green tea");
  await page.getByLabel("Maximum per order").fill("2.05");
  await page.getByLabel("Budget", { exact: true }).fill("10");
  await page.getByLabel("Budget period").selectOption("week");
  await click("Review in Shop");
  await page.getByRole("dialog").waitFor({ state: "detached" });
  await page.evaluate(() => { window.dispatchEvent(new Event("focus")); window.dispatchEvent(new Event("focus")); });
  await page.getByText(/1\.25 pending/).waitFor();
  const intent = await page.evaluate(() => window.calls[0].intent);
  assert.match(intent, /Green tea.*USD 2\.05.*USD 10\.00.*per week/);
  assert.deepEqual(await page.evaluate(() => window.calls), [
    { action: "grant", shop: "tea.myshopify.com", currency: "USD", limit: 1000, perOrder: 205, period: "week", intent },
    "https://shop.app/approve", { action: "refresh" },
  ]);
  page.once("dialog", dialog => dialog.dismiss());
  await click("Stop using");
  assert.equal(await page.evaluate(() => window.calls.length), 3);
  page.once("dialog", dialog => dialog.accept());
  await click("Stop using");
  assert.deepEqual(await page.evaluate(() => window.calls.slice(3)), [{ action: "revoke", id: "grant" }]);
});
