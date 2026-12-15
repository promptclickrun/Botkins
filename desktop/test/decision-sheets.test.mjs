import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { chromium } from "playwright-core";
import { findChromiumExecutable } from "../desktop/browser/chromium.mjs";
import { buildPaymentApprovalA2uiMessages } from "../desktop/payment-review.mjs";

test("desktop decision sheets", async (t) => {
  const executablePath = findChromiumExecutable();
  if (!executablePath) return t.skip("Chromium not installed");
  const browser = await chromium.launch({ executablePath });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 480, height: 680 } });
  page.setDefaultTimeout(2500);
  const { outputFiles } = await build({
    stdin: { resolveDir: `${import.meta.dirname}/../src`, loader: "tsx", contents: `
      import { createRoot } from 'react-dom/client';
      import './style.css'; import './tokens.css'; import './integrations.css';
      import RequestPanel from './RequestPanel';
      import A2uiQuestionCard from './A2uiQuestionCard';
      import A2uiSurface from './A2uiSurface';
      import {WalletPanel} from './WalletPanel';
      import {useState} from 'react';
      function Quiz() {
        const [answers, change] = useState({});
        const options = Array.from({length:9}, (_,i) => ({id:String(i), label:'Album '+i}));
        return <A2uiQuestionCard id="quiz" questions={[{id:'q',prompt:'Which album?',options}]} activeIndex={0}
          answers={answers} onAnswersChange={change} onSubmit={value => window.answer=value} />;
      }
      const root = createRoot(document.querySelector('main'));
      window.quiz = () => root.render(<Quiz />);
      window.wallet = view => root.render(<WalletPanel view={view} decide={card => window.choice = card} />);
      window.pay = surface => root.render(<A2uiSurface surface={surface} chatId="demo" />);
      window.show = req => root.render(<RequestPanel key={req.id} req={req} count={1} bot="Alfie" />);
    ` },
    bundle: true, jsx: "automatic", write: false, outdir: "out", loader: { ".ttf": "empty", ".woff2": "empty" },
    plugins: [{ name: "isolate-request", setup(b) {
      b.onLoad({ filter: /\/(Avatar|RemoteHosts)\.tsx$/ }, () => ({ contents: "export const BotAvatar = () => null, HostChip = () => null;" }));
    } }],
  });
  await page.setContent('<main class="composewrap"></main>');
  await page.evaluate(() => { window.botkins = { respond: (_, answer) => { window.answer = answer; } }; });
  for (const file of outputFiles) {
    if (file.path.endsWith(".css")) await page.addStyleTag({ content: file.text });
    if (file.path.endsWith(".js")) await page.addScriptTag({ content: file.text });
  }
  const button = name => page.getByRole("button", { name, exact: true });
  await t.test("a short question fits with its custom answer; A2UI shortcuts cross page boundaries", async () => {
    await page.evaluate(() => window.show({
      id: "ask", kind: "question", title: "How should we send the photos?", summary: "The album is too big for one email.", freeform: true,
      options: [{ label: "Share a private link", recommended: true, description: "Original quality" }, { label: "Resize the photos", description: "Fits in one email" }, { label: "Split into two emails" }],
    }));
    await page.getByRole("radio").first().click();
    assert.equal(await page.getByLabel("Write another answer").isVisible(), true);
    if (process.env.BOTKINS_QA_DIR) await page.screenshot({ path: `${process.env.BOTKINS_QA_DIR}/sheetA-question.png` });
    assert.equal(await page.locator(".request-scroll").evaluate(el => el.scrollHeight > el.clientHeight), false);
    await page.evaluate(() => window.quiz());
    await page.getByRole("radio").first().focus();
    await page.keyboard.press("9");
    assert.equal(await page.getByRole("radio", { checked: true }).inputValue(), "8");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    assert.deepEqual(await page.evaluate(() => window.answer), { q: { optionId: "0" } });
  });
  await t.test("invalid fields return to view without losing drafts", async () => {
    await page.evaluate(() => window.show({ id: "form", kind: "form", title: "Details", schema: {
      properties: Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`Field ${i}`, { type: "string" }])), required: ["Field 0"],
    } }));
    await page.getByLabel("Field 1", { exact: true }).fill("draft");
    await button("Next page").click();
    assert.equal(await page.getByLabel("Field 1", { exact: true }).isVisible(), false);
    await button("Send answer").click();
    await page.getByLabel("Field 0").fill("required");
    await button("Send answer").click();
    assert.deepEqual(await page.evaluate(() => window.answer.content), { "Field 0": "required", "Field 1": "draft" });
  });
  await t.test("every line is presented before mandatory approval", async () => {
    const detail = Array.from({ length: 81 }, (_, i) => `line ${i}`).join("\n");
    await page.evaluate(detail => window.show({ id: "review", kind: "permission", title: "Review script", review: true, detail }), detail);
    await button("Allow once").waitFor();
    let shown = "";
    for (let i = 0; i < 81; i++) {
      shown += (await page.locator("pre span:visible").allTextContents()).join("");
      if (!await button("Next page").isVisible()) break;
      assert.equal(await button("Allow once").isDisabled(), true);
      await button("Next page").click();
    }
    assert.equal(shown, detail);
    await button("Allow once").click();
    assert.deepEqual(await page.evaluate(() => window.answer), { action: "approve", reviewed: true });
  });
  await t.test("paged orders keep both Link review and cancellation confirmations", async () => {
    const [creation, update] = buildPaymentApprovalA2uiMessages({
      surfaceId: "payment_approval_demo", merchant: "Field Press", amount: 4820, currency: "usd", intent: "purchase",
      canReview: true, canCancel: true, order: { lineItems: Array.from({ length: 12 }, (_, i) => ({ name: `Print ${i}`, quantity: 1, unitAmount: 400 })) },
    });
    await page.evaluate(surface => window.pay(surface), { ...creation.createSurface, ...update.updateComponents, dataModel: {} });
    await button("Review in Link").waitFor();
    await button("Next page").click();
    await button("Review in Link").click();
    await page.getByRole("alertdialog", { name: /Place this order for \$48.20/ }).waitFor();
    await button("Back").click();
    await button("Cancel").click();
    await page.getByRole("alertdialog", { name: "Cancel this payment request?" }).waitFor();
  });
  await t.test("an oversized single line still requires reaching its end", async () => {
    await page.setViewportSize({ width: 380, height: 540 });
    await page.evaluate(() => window.show({ id: "long", kind: "permission", title: "Review", review: true, detail: "x".repeat(2000) }));
    await button("Next page").click();
    await page.getByText("Scroll to review the rest").waitFor();
    assert.equal(await button("Allow once").isDisabled(), true);
    await page.locator(".request-scroll").evaluate(el => { el.scrollTop = el.scrollHeight; });
    await button("Allow once").click();
    assert.deepEqual(await page.evaluate(() => window.answer), { action: "approve", reviewed: true });
  });
  await t.test("Wallet requires a card and explicit payment after review", async () => {
    await page.evaluate(() => window.wallet({
      merchant: "Field Press", origin: "fieldpress.example", total: "$48.20", agent: "Alfie", delivery: "Pickup",
      cards: [{ key: "first", brand: "visa", last4: "4242" }, { key: "second", brand: "visa", last4: "2222" }],
      items: [{ label: "Trail print", detail: "Oak", amount: "$48.20" }], costs: [],
      disclosures: ["**Final sale** ![Logo](https://example.invalid/logo.png)", "*Pickup only*"],
    }));
    const pay = button("Pay $48.20");
    await pay.waitFor();
    assert.equal(await page.locator(".wallet-review strong").filter({ hasText: "Final sale" }).count(), 1);
    assert.equal(await page.locator(".wallet-review em").textContent(), "Pickup only");
    assert.equal(await page.locator(".wallet-review img").count(), 0);
    assert.ok(await pay.isDisabled());
    const card = page.getByRole("radio", { name: /4242/ });
    if (!await card.isVisible()) await button("Next page").click();
    await card.check();
    assert.equal(await page.locator(".wallet-review .decision-pages").evaluate(el => el.scrollHeight > el.clientHeight), false);
    assert.equal(await button("Deny").evaluate(el => el.scrollWidth > el.clientWidth || el.clientHeight > 50), false);
    if (process.env.BOTKINS_QA_DIR) await page.screenshot({ path: `${process.env.BOTKINS_QA_DIR}/sheetA-wallet.png` });
    assert.equal(await page.evaluate(() => window.choice), undefined);
    if (await button("Next page").isVisible()) await button("Next page").click();
    await pay.click();
    assert.equal(await page.evaluate(() => window.choice), "first");
  });
});
