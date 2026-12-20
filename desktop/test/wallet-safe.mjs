import { chromium, expect } from "@playwright/test";
import { build } from "vite";
import { mkdirSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";
const out = process.env.OUT;
mkdirSync(out, { recursive: true });
const { output } = await build({
  configLoader: "runner",
  logLevel: "error",
  build: { write: false, rollupOptions: { input: "test/wallet-safe.jsx", output: { inlineDynamicImports: true } } },
});
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || "/usr/bin/chromium" });
try {
  const p = await browser.newPage();
  p.setDefaultTimeout(3500);
  await p.route("**/*", (r) => r.abort());
  await p.setContent('<!doctype html><div id="root"></div>');
  for (const f of output.filter((x) => x.fileName.endsWith(".css"))) await p.addStyleTag({ content: f.source });
  await p.addScriptTag({ content: output.find((f) => f.isEntry).code, type: "module" });
  await p.getByText("Closed").waitFor();
  const rows = [];
  for (const [width, height, mode] of [
    [900, 760, "light"],
    [360, 640, "dark"],
  ])
    for (const action of ["escape", "deny", "approve", "scheduled"]) {
      await p.setViewportSize({ width, height });
      await p.evaluate(
        ([mode, later]) => {
          void window.start(mode, later);
        },
        [mode, action === "scheduled"],
      );
      const pay = p.getByRole("button", { name: /^Pay|^Approve for later/ }),
        deny = p.getByRole("button", { name: "Deny" }),
        radios = p.getByRole("radio");
      await expect(pay).toBeDisabled();
      await expect(radios.first()).toBeDisabled();
      await p.getByRole("button", { name: /Show items/ }).click();
      await expect(p.locator(".decision-item").filter({ hasText: "Three" })).toBeVisible();
      await expect(p.getByText("Tax", { exact: true })).toBeVisible();
      await radios.last().check();
      await p.locator(".decision-pages").press("End");
      await expect(pay).toBeEnabled();
      assert.equal(await p.evaluate(() => window.sent.length), 1);
      const row = {
        width,
        action,
        hit: await pay.evaluate((b) => {
          const r = b.getBoundingClientRect();
          return {
            center: b.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)),
            bottom: r.bottom,
            h: r.height,
            overflow: b.closest("dialog").scrollWidth - b.closest("dialog").clientWidth,
          };
        }),
      };
      row.clearance = await pay.evaluate(
        (b) => b.getBoundingClientRect().top - document.querySelector(".wallet-total").getBoundingClientRect().bottom,
      );
      await p.screenshot({ path: `${out}/${width}-${action}.png` });
      assert.ok(
        row.hit.center && row.hit.bottom <= height && row.hit.overflow <= 1 && row.clearance >= 0,
        JSON.stringify(row),
      );
      if (action === "escape") await p.keyboard.press("Escape");
      else if (action === "deny") await deny.click();
      else await pay.click();
      await p.getByText("Closed").waitFor();
      row.sent = await p.evaluate(() => window.sent);
      assert.equal(row.sent.length, 2);
      assert.equal(row.sent[1].decision, ["escape", "deny"].includes(action) ? "deny" : "approve");
      rows.push(row);
      writeFileSync(`${out}/results.json`, JSON.stringify(rows, null, 2));
    }
  for (const [width, height, mode] of [[320, 568, "dark"], [360, 640, "light"], [560, 420, "light"], [900, 760, "light"]]) {
    await p.setViewportSize({ width, height });
    await p.evaluate(mode => { void window.start(mode, false, true); }, mode);
    const dialog = p.getByRole("dialog");
    const processor = "https://checkout.pci.shopifyinc.com";
    const pay = dialog.getByRole("button", { name: "Pay $34.99 USD" });
    const pages = dialog.locator(".decision-pages");
    await expect(dialog.getByText(processor, { exact: true })).toHaveCount(1);
    await expect(dialog.locator("code, a")).toHaveCount(0);
    await expect(dialog.getByText("Shipping", { exact: true })).toBeVisible();
    await expect(dialog.getByText("$29.99", { exact: true })).toHaveCount(1);
    for (const area of [dialog, pages]) assert.ok(await area.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    await p.screenshot({ path: `${out}/hosted-${width}.png` });
    if (await pages.evaluate(el => el.scrollHeight > el.clientHeight + 1)) {
      await expect(pay).toBeDisabled();
      await pages.press("End");
    }
    await expect(pay).toBeEnabled();
    await expect(pay).toBeInViewport({ ratio: 1 });
    await pay.click();
    await p.getByText("Closed").waitFor();
    assert.deepEqual(await p.evaluate(() => window.sent), [
      { openWallet: true }, { review: "offline", decision: "approve", card: "demo", processor },
    ]);
  }
} finally {
  await browser.close();
}
