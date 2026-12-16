// Run after npm run build. Exercises the actual packaged, network-free viewer, not a PDF mock.
import { chromium } from "@playwright/test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pdfForm } from "./pdf-form.mjs";

const html = readFileSync(new URL("../dist/pdf-editor.html", import.meta.url));
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || process.env.CHROMIUM || undefined });
const page = await browser.newPage({ viewport: { width: 540, height: 870 } });
page.setDefaultTimeout(12000);
const failures = [];
page.on("pageerror", e => failures.push(e.message));
// Hold one real PDFium reply while the person continues typing in the form.
await page.addInitScript(() => {
  window.Worker = class extends Worker {
    constructor(...args) {
      super(...args);
      this.addEventListener("message", event => {
        if (!window.pauseSave || event.data?.result?.tag !== "document.saveBuffer") return;
        window.pauseSave = false;
        event.stopImmediatePropagation();
        window.resumeSave = () => this.dispatchEvent(new MessageEvent("message", { data: event.data }));
      });
    }
  };
});
await page.route("**/*", route => {
  const url = route.request().url();
  if (url === "https://editor.test/page") return route.fulfill({ contentType: "text/html", body: html });
  if (url === "https://editor.test/") return route.fulfill({ contentType: "text/html", body: `
    <script>window.events = []; onmessage = e => events.push(e.data);</script>
    <iframe sandbox="allow-scripts" src="/page" style="position:absolute;inset:0;width:100%;height:100%;border:0"></iframe>` });
  failures.push(url);
  return route.abort();
});
const send = message => page.evaluate(msg => document.querySelector("iframe").contentWindow.postMessage(msg, "*"), message);
async function wait(type) {
  await page.waitForFunction(type => events.some(e => e.type === type || e.type === "error"), type);
  assert.equal(await page.evaluate(() => events.find(e => e.type === "error")?.message), undefined);
}
async function load(bytes) {
  await page.goto("https://editor.test/");
  await wait("ready");
  await send({ type: "open", size: bytes.length, dark: false, mobile: false });
  for (const part of [bytes.subarray(0, 37), bytes.subarray(37)]) await send({ type: "chunk", data: part.toString("base64") });
  await send({ type: "end" });
  await wait("loaded");
}
async function snapshot() {
  await page.evaluate(() => { window.events = []; });
  await send({ type: "export" });
  await wait("end");
  const messages = await page.evaluate(() => events);
  const bytes = Buffer.concat(messages.filter(m => m.type === "chunk").map(m => Buffer.from(m.data, "base64")));
  assert.equal(bytes.length, messages.find(m => m.type === "start").size);
  return bytes;
}
async function acknowledge() {
  await page.evaluate(() => { window.events = []; });
  await send({ type: "saved" });
  await wait("dirty");
  return page.evaluate(() => events.at(-1).dirty);
}
try {
  await load(pdfForm());
  const frame = page.frameLocator("iframe");
  const field = frame.getByRole("textbox", { name: "Name", exact: true });
  const editor = page.frame({ url: "https://editor.test/page" });
  await editor.evaluate(() => { window.pauseSave = true; });
  await field.fill("Avery");
  await wait("dirty");
  const downloading = snapshot();
  await editor.waitForFunction(() => !!window.resumeSave);
  await field.fill("Avery M");
  await editor.evaluate(() => window.resumeSave());
  const first = await downloading;
  assert.equal(await acknowledge(), true, "typing during serialization must keep the newer revision dirty");
  const current = await snapshot();
  assert.equal(await acknowledge(), false, "saving the current revision clears the draft");
  await load(first);
  assert.equal(await field.inputValue(), "Avery");
  await load(current);
  assert.equal(await field.inputValue(), "Avery M");
  await field.fill("Avery Mo");
  await snapshot();
  await field.fill("Avery Moss");
  assert.equal(await acknowledge(), true, "a late save cannot clear newer edits");
  const second = await snapshot();
  assert.notDeepEqual(second, first);
  await frame.locator("#next").click();
  assert.equal(await frame.locator("#page").inputValue(), "2");
  await frame.locator("#in").click();
  await frame.locator("#sign").click();
  const box = await frame.locator("#place").evaluate(() => {
    const { x, y, width, height } = document.querySelector("dialog canvas").getBoundingClientRect();
    return { x, y, width, height };
  });
  const trace = (x, y) => page.mouse.move(box.x + box.width * x, box.y + box.height * y, { steps: 4 });
  await trace(0.1, 0.7);
  await page.mouse.down();
  await trace(0.4, 0.22);
  await trace(0.6, 0.7);
  await trace(0.8, 0.44);
  await page.mouse.up();
  await frame.locator("#place").click();
  await frame.locator('#sign[aria-pressed="true"]').waitFor();
  await page.mouse.click(255, 360);
  await frame.locator('#sign[aria-pressed="false"]').waitFor();
  const signed = await snapshot();
  assert.deepEqual(await snapshot(), signed, "sharing the same revision uses the saved copy");
  if (process.env.OUT) writeFileSync(join(process.env.OUT, "rotated.pdf"), signed);
  await load(signed);
  assert.equal(await field.inputValue(), "Avery Moss");
  const count = await frame.locator("embedpdf-viewer").evaluate(el => el.viewer.get("annotation").list({ pages: [1], subtype: "stamp" }).length);
  assert.equal(count, 1, "handwritten signature reopened on the rotated second page");
  assert.deepEqual(failures, []);
  console.log("PDF: typing during export, late save, rotated page signature, identical save/share, offline reopen passed.");
} finally {
  await browser.close();
}
