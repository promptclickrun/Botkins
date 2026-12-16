// Run after npm run build. Exercises the actual packaged, network-free viewer, not a PDF mock.
import { chromium } from "@playwright/test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

function sample() {
  // One AcroForm text field, followed by a rotated page with no form fields.
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [5 0 R] /DR << /Font << /Helv 4 0 R >> >> /DA (/Helv 14 Tf 0 g) >> >>",
    "<< /Type /Pages /Count 2 /Kids [3 0 R 6 0 R] >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << >> /Annots [5 0 R] >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
    "<< /Type /Annot /Subtype /Widget /FT /Tx /F 4 /P 3 0 R /T (Name) /V () /Rect [52 595 440 635] /DA (/Helv 16 Tf 0 g) >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 792 612] /Rotate 90 /Resources << >> >>",
  ];
  let pdf = "%PDF-1.7\n";
  let xref = "0000000000 65535 f \n";
  for (const [i, object] of objects.entries()) {
    xref += String(pdf.length).padStart(10, "0") + " 00000 n \n";
    pdf += `${i + 1} 0 obj\n${object}\nendobj\n`;
  }
  return Buffer.from(`${pdf}xref\n0 7\n${xref}trailer\n<< /Size 7 /Root 1 0 R >>\nstartxref\n${pdf.length}\n%%EOF\n`);
}

const html = readFileSync(new URL("../dist/pdf-editor.html", import.meta.url));
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined });
const page = await browser.newPage({ viewport: { width: 540, height: 870 } });
page.setDefaultTimeout(12000);
const failures = [];
page.on("pageerror", e => failures.push(e.message));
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
try {
  await load(sample());
  const frame = page.frameLocator("iframe");
  const field = frame.getByRole("textbox", { name: "Name", exact: true });
  await field.fill("Avery");
  await wait("dirty");
  const first = await snapshot();
  await field.fill("Avery Moss");
  await send({ type: "saved" });
  await page.waitForFunction(() => events.at(-1)?.type === "dirty");
  assert.equal(await page.evaluate(() => events.at(-1).dirty), true, "a late save cannot clear newer edits");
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
  console.log("PDF: active field, late save, rotated page signature, identical save/share, offline reopen passed.");
} finally {
  await browser.close();
}
