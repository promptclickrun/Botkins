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
      import {TaskMessageCard} from './TaskMessageCard';
      import {TaskReviewCard} from './TaskReview';
      import './chat.css';
      import {WalletPanel} from './WalletPanel';
      import {useState} from 'react';
      function Quiz() {
        const [answers, change] = useState({});
        const options = Array.from({length:10}, (_,i) => ({id:String(i), label:'Album '+i}));
        return <A2uiQuestionCard id="quiz" questions={[{id:'q',prompt:'Which album?',options}]} activeIndex={0}
          answers={answers} onAnswersChange={change} onSubmit={value => window.answer=value} />;
      }
      const root = createRoot(document.querySelector('main'));
      window.quiz = () => root.render(<Quiz />);
      window.review = () => root.render(<TaskReviewCard task={{ id:'photos', title:'Prints', status:'review', reviewRule:'all', reviewers:[{kind:'person',id:'owner'},{kind:'bot',id:'scout'}] }} fail={e => {throw e}} />);
      window.wallet = view => root.render(<WalletPanel view={view} decide={card => window.choice = card} />);
      window.pay = surface => root.render(<A2uiSurface inChat surface={surface} chatId="demo" />);
      window.notice = () => root.render(<TaskMessageCard card={{ label:"Sent back", warning:true, title:"Photo album", sender:"Scout", body:"Add the cover photo.", sections:[{title:"Previous result",text:"Album with 12 photos"}] }} recipient="Alfie" onToggle={() => {}} />);
      window.show = req => root.render(<RequestPanel autoOpen key={req.id} req={req} count={1} bot="Alfie" />);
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
  await t.test("task feedback survives minimizing; approval closes even while another reviewer is pending", async () => {
    await page.evaluate(() => {
      window.botkins.reviewTask = async (...args) => { window.reviewed = args; };
      window.review();
    });
    const trigger = page.locator(".frost-trigger");
    await trigger.click();
    await button("Request changes").click();
    await page.getByRole("textbox").fill("Include the cover");
    await page.keyboard.press("Escape");
    await trigger.click();
    assert.equal(await page.getByRole("textbox").inputValue(), "Include the cover");
    await button("Cancel").click();
    await button("Approve").click();
    await page.locator("dialog:modal").waitFor({ state: "hidden" });
    assert.deepEqual(await page.evaluate(() => window.reviewed), ["photos", "approved"]);
    await trigger.click();
    assert.ok(await button("Request changes").isEnabled());
  });
  await t.test("closing a nested picker returns to its parent review", async () => {
    await page.evaluate(() => window.pay({ surfaceId: "picker", catalogId: "https://botkins.app/a2ui/catalog/v1.json", dataModel: {}, components: [
      { id: "root", component: "OptionList", title: "Delivery", triggerLabel: "Choose time", presentation: "sheet", options: [{ id: "a", title: "Morning" }, { id: "b", title: "Evening" }] },
    ] }));
    await page.locator(".frost-trigger").click();
    await button("Choose time").click();
    await page.getByRole("radio", { name: /Evening/ }).waitFor();
    await page.keyboard.press("Escape");
    await button("Choose time").waitFor();
    assert.equal(await page.locator("dialog:modal").count(), 1);
    await page.keyboard.press("Escape");
    await page.locator("dialog:modal").waitFor({ state: "detached" });
  });
  await t.test("task feedback stays inline with the previous result available on demand", async () => {
    await page.evaluate(() => window.notice());
    await page.getByText("Add the cover photo.").waitFor();
    assert.equal(await page.getByRole("dialog").count(), 0);
    const card = page.locator(".task-message-card");
    assert.match(await card.evaluate(el => getComputedStyle(el).backgroundColor), /[ /]0\.52\)/);
    await card.locator("summary").click();
    await card.getByText("Album with 12 photos").waitFor();
    if (process.env.BOTKINS_QA_DIR) await page.screenshot({ path: `${process.env.BOTKINS_QA_DIR}/task-return.png` });
  });
  await t.test("a short question fits with its custom answer; A2UI shortcuts reach all options", async () => {
    await page.evaluate(() => window.show({
      id: "ask", kind: "question", title: "How should we send the photos?", summary: "The album is too big for one email.", freeform: true,
      options: [{ label: "Share a private link", recommended: true, description: "Original quality" }, { label: "Resize the photos", description: "Fits in one email" }, { label: "Split into two emails" }],
    }));
    await page.getByRole("radio").first().click();
    assert.equal(await page.getByLabel("Write another answer").isVisible(), true);
    if (process.env.BOTKINS_QA_DIR) await page.screenshot({ path: `${process.env.BOTKINS_QA_DIR}/sheetA-question.png` });
    assert.equal(await page.locator(".request-scroll").evaluate(el => el.scrollHeight > el.clientHeight), false);
    await page.evaluate(() => window.quiz());
    // The preceding sheet also has radios until React commits the quiz.
    await page.getByRole("radio", { name: "Album 0", exact: true }).focus();
    await page.keyboard.press("9");
    assert.equal(await page.locator(".a2ui-qc-key").filter({ hasText: /^10$/ }).count(), 0);
    assert.equal(await page.getByRole("radio", { checked: true }).inputValue(), "8");
    await page.keyboard.press("ArrowDown");
    assert.equal(await page.getByRole("radio", { checked: true }).inputValue(), "9");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    assert.deepEqual(await page.evaluate(() => window.answer), { q: { optionId: "0" } });
  });
  await t.test("invalid fields return to view without losing drafts", async () => {
    await page.evaluate(() => window.show({ id: "form", kind: "form", title: "Details", schema: {
      properties: Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`Field ${i}`, { type: "string" }])), required: ["Field 0"],
    } }));
    await page.getByLabel("Field 1", { exact: true }).fill("draft");
    await page.keyboard.press("Escape");
    await page.locator(".frost-trigger").click();
    await page.getByLabel("Field 11", { exact: true }).focus();
    assert.ok(await page.locator(".request-scroll").evaluate(el => el.scrollTop > 0));
    await button("Send answer").click();
    await page.getByLabel("Field 0").fill("required");
    await button("Send answer").click();
    assert.deepEqual(await page.evaluate(() => window.answer.content), { "Field 0": "required", "Field 1": "draft" });
  });
  await t.test("every line is presented before mandatory approval", async () => {
    const detail = Array.from({ length: 81 }, (_, i) => `line ${i}`).join("\n");
    await page.evaluate(detail => window.show({ id: "review", kind: "permission", title: "Review script", review: true, detail }), detail);
    await button("Allow once").waitFor();
    assert.equal(await page.locator("pre").textContent(), detail);
    assert.equal(await button("Allow once").isDisabled(), true);
    await page.locator(".request-scroll").evaluate(el => { el.scrollTop = el.scrollHeight; });
    await button("Allow once").click();
    assert.deepEqual(await page.evaluate(() => window.answer), { action: "approve", reviewed: true });
  });
  await t.test("the checkout sheet keeps both Link review and cancellation confirmations", async () => {
    const [creation, update] = buildPaymentApprovalA2uiMessages({
      surfaceId: "payment_approval_demo", merchant: "Field Press", amount: 4820, currency: "usd", intent: "purchase",
      canReview: true, canCancel: true, order: { lineItems: Array.from({ length: 12 }, (_, i) => ({ name: `Print ${i}`, quantity: 1, unitAmount: 400 })) },
    });
    await page.evaluate(surface => window.pay(surface), { ...creation.createSurface, ...update.updateComponents, dataModel: {} });
    await page.locator(".frost-trigger").click();
    await page.getByRole("dialog").getByText(/Print 11/).first().scrollIntoViewIfNeeded();
    await button("Review in Link").click();
    await page.getByRole("alertdialog", { name: /Place this order for \$48.20/ }).waitFor();
    await button("Back").click();
    await button("Cancel").click();
    await page.getByRole("alertdialog", { name: "Cancel this payment request?" }).waitFor();
  });
  await t.test("a delayed Wallet review remains actionable after minimizing checkout", async () => {
    const [creation, update] = buildPaymentApprovalA2uiMessages({ surfaceId: "payment_approval_delay", merchant: "Field Press", amount: 4820, currency: "usd", localCard: true, status: "created", canCancel: true });
    await page.evaluate(surface => {
      window.botkins.remoteHosts = async () => ({});
      window.botkins["chat.a2uiAction"] = async (_, {context}) => {
        if (!context.openWallet) { window.payment = context; return; }
        await new Promise(resolve => { window.ready = resolve; });
        return {route:"payment", walletReview:{review:"demo", merchant:"Field Press", agent:"Alfie", total:"$48.20", cards:[{key:"sample",brand:"visa",last4:"4242"}], items:[], costs:[]}};
      };
      window.pay(surface);
    }, { ...creation.createSurface, ...update.updateComponents, dataModel: {} });
    await page.locator(".frost-trigger").click();
    await button("Yes, review in Wallet").click();
    await page.waitForFunction(() => !!window.ready);
    await page.keyboard.press("Escape");
    await page.locator("dialog:modal").waitFor({state:"hidden"});
    await page.evaluate(() => window.ready());
    await button("Deny").click();
    await page.waitForFunction(() => window.payment?.decision === "deny");
    await page.locator(".frost-trigger").click();
    assert.ok(await button("Yes, review in Wallet").isEnabled());
  });
  await t.test("an oversized single line still requires reaching its end", async () => {
    await page.setViewportSize({ width: 380, height: 540 });
    await page.evaluate(() => window.show({ id: "long", kind: "permission", title: "Review", review: true, detail: "x".repeat(2000) }));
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
    await card.check();
    await page.locator(".wallet-review .decision-pages").evaluate(el => { el.scrollTop = el.scrollHeight; });
    assert.equal(await button("Deny").evaluate(el => el.scrollWidth > el.clientWidth || el.clientHeight > 50), false);
    if (process.env.BOTKINS_QA_DIR) await page.screenshot({ path: `${process.env.BOTKINS_QA_DIR}/sheetA-wallet.png` });
    assert.equal(await page.evaluate(() => window.choice), undefined);
    await pay.click();
    assert.equal(await page.evaluate(() => window.choice), "first");
  });
});
