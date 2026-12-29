// Browser assertions on the self-contained report. Uses desktop's test
// dependency and a private, intercepted origin, with no external requests.
import assert from "node:assert/strict";
import { readFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { createRequire } from "node:module";
import { render } from "./scorecard.mjs";

const { chromium, expect } = createRequire(new URL("../../../desktop/package.json", import.meta.url))("@playwright/test");
const [, , path, captures] = process.argv;
if (!path) throw Error("Supply scorecard.html and an optional screenshot directory");
const html = await readFile(path, "utf8");
const data = JSON.parse(html.match(/<script type="application\/json" id="study">([\s\S]*?)<\/script>/)[1]);
assert.equal(html.trim(), (await render(data)).trim(), "unexpected viewer or data");
if (captures) await mkdir(captures, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || "/usr/bin/chromium" });
const problems = [];
let tables = 0,
  exportsChecked = 0;
try {
  const page = await browser.newPage({ viewport: { width: 1536, height: 1024 }, reducedMotion: "reduce", serviceWorkers: "block" });
  const origin = "http://scorecard.test/";
  page.setDefaultTimeout(60000);
  page.on("pageerror", (e) => problems.push(e.message));
  page.on("console", (m) => {
    if (m.type() === "error") problems.push(m.text());
  });
  await page.route("**/*", (r) => {
    if (r.request().url() === origin) return r.fulfill({ contentType: "text/html", body: html });
    problems.push("unwanted external request");
    return r.abort();
  });
  await page.goto(origin);
  await page.evaluate(() => document.fonts.ready);
  await expect(page.locator("h1")).toHaveText("Task outcomes");
  await expect(page.locator(".subtitle")).toHaveText("Development replay with a scripted provider. No live model or billing data.");
  await expect(page.locator("nav a")).toHaveText(["Files", "Workflows", "Botkins", "Cost", "Method"]);
  await expect(page.getByRole("button", { name: "Export CSV" })).toBeVisible();
  const fit = async () => {
    const issues = await page.evaluate(() => {
      const errors = [];
      if (document.documentElement.scrollWidth > innerWidth) errors.push("page too wide");
      for (const el of document.querySelectorAll("td, th, summary, nav a, button, select")) {
        if (!el.offsetWidth) continue;
        if (el.scrollWidth > el.clientWidth + 2) errors.push(el.textContent);
        if (el.tagName === "SELECT") {
          const style = getComputedStyle(el);
          const ctx = document.createElement("canvas").getContext("2d");
          ctx.font = style.font;
          const needed = ctx.measureText(el.value).width + parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
          if (needed > el.clientWidth + 2) errors.push("clipped selection " + el.value);
          const [a, b] = [el, el.nextElementSibling].map((x) => x.getBoundingClientRect());
          if (Math.abs(a.y + a.height / 2 - b.y - b.height / 2) > 1) errors.push("off-center arrow");
        }
      }
      return errors;
    });
    assert.deepEqual(issues, []);
  };
  async function exportTable(sheet) {
    const [download] = await Promise.all([page.waitForEvent("download"), page.locator("#export").click()]);
    const csv = (await readFile(await download.path(), "utf8")).replace(/^\uFEFF/, "");
    const expected =
      [sheet.columns, ...sheet.table]
        .map((row) =>
          row
            .map((cell) => {
              let raw = String(cell);
              if (Array.isArray(cell)) raw = cell.map((r, i) => "Input " + (i + 1) + " " + r.result.replaceAll("-", " ")).join(", ");
              else if (/^\d+\/\d+$/.test(raw)) raw = raw.split("/").join(" of ");
              return '"' + raw.replaceAll('"', '""') + '"';
            })
            .join(","),
        )
        .join("\r\n") + "\r\n";
    assert.equal(csv, expected, download.suggestedFilename());
    await download.delete();
    exportsChecked++;
  }
  for (const [width, height] of [
    [1536, 1024],
    [420, 860],
    [320, 812],
    [990, 900],
  ]) {
    await page.setViewportSize({ width, height });
    for (const [tab, entry] of Object.entries(data)) {
      const link = page.getByRole("link", { name: tab, exact: true });
      await link.click();
      await expect(link).toHaveAttribute("aria-current", "page");
      for (const [section, pages] of Object.entries(entry.sections ?? { "": entry.views })) {
        if (section) await page.locator("#section").selectOption(section);
        for (const [view, sheet] of Object.entries(pages)) {
          if (Object.keys(pages).length > 1) await page.locator("#view").selectOption(view);
          await expect(page.locator("h2")).toHaveText(sheet.title);
          const narrow = width <= 980;
          const column = page.locator("#column");
          if (narrow && sheet.columns.length > 3) await column.selectOption(sheet.columns[(sheet.selected ?? 0) + 2]);
          // Compare every rendered table with the checked source, including
          // which individual seeds failed, not just the overall fraction.
          const cols = sheet.columns.filter((_, i) => !narrow || i < 2 || i === (sheet.selected ?? 0) + 2);
          await expect(page.locator("thead th")).toHaveText(cols);
          const read = await page
            .locator("tbody tr")
            .evaluateAll((rows) =>
              rows.map((row) =>
                Array.from(row.cells, (c) =>
                  c.querySelector(".dots") ? Array.from(c.querySelectorAll(".dots span"), (n) => n.className === "yes") : c.textContent,
                ),
              ),
            );
          const expected = sheet.table.map((row) =>
            cols.map((c) => {
              const v = row[sheet.columns.indexOf(c)];
              return Array.isArray(v) ? v.map((x) => x.pass) : String(v);
            }),
          );
          assert.deepEqual(read, expected);
          await fit();
          const primary = tab === "Files" && view === "Verified runs";
          if (primary) {
            const keys = await page.locator("summary").allTextContents();
            assert.deepEqual(
              keys.map((s) => s.trim()),
              ["What changed in the trial", "Failures and follow-up"],
            );
            assert.equal(await page.locator(".highlight").count(), 1);
          }
          if (captures && (primary || ((width === 1536 || width === 420) && view === Object.keys(pages)[0]))) {
            const id = [tab, section, width].filter(Boolean).join("-").toLowerCase().replaceAll(" ", "-");
            await page.screenshot({ path: join(captures, id + ".png"), fullPage: !primary });
          }
          if (width === 1536 || width === 420) await exportTable(sheet);
          if (width === 420 && sheet.columns.length > 3) {
            for (const x of sheet.columns.slice(2)) {
              await column.selectOption(x);
              await expect(page.locator("thead th").last()).toHaveText(x);
              await fit();
            }
          }
          if (width === 420 || width === 1536) {
            await page.locator("details").evaluateAll((items) => items.forEach((i) => (i.open = true)));
            await fit();
            await page.locator("details").evaluateAll((items) => items.forEach((i) => (i.open = false)));
          }
          tables++;
        }
      }
    }
    await page.goto(origin);
    await page.reload();
    await page.evaluate(() => document.fonts.ready);
  }
  await page.locator("summary").first().focus();
  await page.keyboard.press("Enter");
  await expect(page.locator("details").first()).toHaveAttribute("open", "");
  await page.keyboard.press("Enter");
  assert.deepEqual(problems, []);
  console.log(JSON.stringify({ tables, exportsChecked, errors: problems.length }));
} finally {
  await browser.close();
}
