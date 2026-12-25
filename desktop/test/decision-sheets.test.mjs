import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { chromium } from "playwright-core";
import { contrastRatio, parseColor } from "../scripts/gates/color.mjs";
import { findChromiumExecutable } from "../desktop/browser/chromium.mjs";
import { buildPaymentApprovalA2uiMessages } from "../desktop/payment-review.mjs";

test("desktop decision sheets", async (t) => {
  const executablePath = findChromiumExecutable();
  if (!executablePath) return t.skip("Chromium not installed");
  const browser = await chromium.launch({ executablePath });
  const viewport = { width: 480, height: 680 };
  const dir = process.env.BOTKINS_QA_DIR;
  const page = await browser.newPage({ viewport, ...(dir && { recordVideo: { dir, size: viewport } }) });
  t.after(async () => {
    try {
      if (dir) {
        const video = page.video();
        await page.close();
        await video.saveAs(`${dir}/desktop-transitions.webm`);
        await video.delete();
      }
    } finally { await browser.close(); }
  });
  page.setDefaultTimeout(2500);
  const { outputFiles } = await build({
    stdin: { resolveDir: `${import.meta.dirname}/../src`, loader: "tsx", contents: `
      import { createRoot } from 'react-dom/client';
      import { flushSync } from 'react-dom';
      import './style.css'; import './tokens.css'; import './integrations.css';
      import RequestPanel from './RequestPanel';
      import A2uiQuestionCard from './A2uiQuestionCard';
      import A2uiSurface from './A2uiSurface';
      import {CardPerson} from './CardDismiss';
      import './apps.css';
      import {TaskMessageCard} from './TaskMessageCard';
      import WorkflowActionCard from './WorkflowActionCard';
      import {TaskReviewCard} from './TaskReview';
      import './chat.css';
      import {WalletPanel} from './WalletPanel';
      import {useState, useRef} from 'react';
      import {useLiveResponses} from './FrostSheet';
      import { THEMES, themeVars } from './themes';
      window.palettes = THEMES.flatMap(theme => ['light', 'dark'].map(mode => ({ id: theme.id, mode, vars: themeVars(theme[mode]) })));
      import {groupReceipt} from './shared/interactionGroup';
      import {panelSurface, panelText} from './shared/legacyCard';
      import './sidepane.css'; import './desk/workpane.css';
      window.panels = rows => root.render(<div style={{width:340}}>
        <button type="button"><A2uiSurface readOnly chatId="" panel="label" surface={panelText("Prints", "h3")} /></button>
        <A2uiSurface readOnly chatId="" panel="markdown" surface={panelSurface({ type: "markdown", text: "**Lake** and trees" })} />
        <div className="pane-table" style={{height:185}} tabIndex={0} aria-label="Sizes">
          <A2uiSurface readOnly chatId="" panel="table" surface={panelSurface({type:"table", columns:["Name", "", "Price", "Size", "Paper", "Qty"], rows})} />
        </div>
      </div>);
      function Chat({req, surface, online}) {
        const main = useRef(null);
        useLiveResponses(main, 'chat', online, [...(req ? ['request:'+req.id] : []), ...(surface ? ['surface:'+surface.surfaceId] : [])]);
        return <div className="chat-main" ref={main}><input aria-label="Composer" />
          {req && <RequestPanel key={req.id} req={req} count={1} bot="Alfie" />}
          {surface && <A2uiSurface inChat chatId="demo" surface={surface} />}
        </div>;
      }
      function Quiz() {
        const [answers, change] = useState({});
        const options = Array.from({length:10}, (_,i) => ({id:String(i), label:'Album '+i}));
        return <A2uiQuestionCard id="quiz" questions={[{id:'q',prompt:'Which album?',options}]} activeIndex={0}
          answers={answers} onAnswersChange={change} onSubmit={value => window.answer=value} />;
      }
      const root = createRoot(document.querySelector('main'));
      window.workflow = state => root.render(<WorkflowActionCard chatId="demo" card={{ id:"photos", title:"Prepare prints", blocks:[], needsYou:true, state, dispatch:{ label:"Send to Scout", prompt:"Print the album" } }} />);
      window.receipt = text => root.render(<A2uiSurface chatId="demo" surface={groupReceipt("mixed", text)} />);
      window.live = (req, surface, online = true) => root.render(<Chat req={req} surface={surface} online={online} />);
      window.closable = (surface, person) => flushSync(() => root.render(surface && <CardPerson.Provider value={person}><A2uiSurface key={surface.surfaceId} inChat chatId="demo" surface={surface} /></CardPerson.Provider>));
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
  await page.route("https://app.test/", route => route.fulfill({ contentType: "text/html", body: '<main class="composewrap"></main>' }));
  await page.goto("https://app.test/");
  page.on("pageerror", error => t.diagnostic(error.message));
  await page.evaluate(() => { window.botkins = { respond: (_, answer) => { window.answer = answer; } }; });
  for (const file of outputFiles) {
    if (file.path.endsWith(".css")) await page.addStyleTag({ content: file.text });
    if (file.path.endsWith(".js")) await page.addScriptTag({ content: file.text });
  }
  const button = name => page.getByRole("button", { name, exact: true });
  await t.test("chat requests are amber lines in both appearances, with a non-color cue and one response target", async t => {
    t.after(async () => {
      await page.evaluate(() => { delete document.documentElement.dataset.mode; document.documentElement.removeAttribute('style'); window.live(); });
    });
    const row = page.locator('.chat-main [data-response-id="request:pending"]');
    const colors = new Set();
    for (const { mode, vars } of await page.evaluate(() => window.palettes.filter(p => p.id === "ink"))) {
      await page.evaluate(({mode, vars}) => {
        document.documentElement.dataset.mode = mode;
        for (const [key,value] of Object.entries(vars)) document.documentElement.style.setProperty(key,value);
      }, { mode, vars });
      for (const kind of ["permission", "question", "form", "secure"]) {
        await page.evaluate(kind => window.live({ id: "pending", chatId: "demo", kind, title: kind === "secure" ? "Private title" : "Check file access", schema: { properties: {} } }, undefined, false), kind);
        await row.waitFor();
        await row.getByText(kind === "secure" ? "Secure input" : "Check file access", { exact: false }).waitFor();
        const probe = await row.evaluate(node => {
          const style = getComputedStyle(node);
          if (!node.parentElement.matches('.frost-launcher.inline-response') || getComputedStyle(node.parentElement).backdropFilter !== 'none')
            throw Error('The response needs the host launcher slot without a second glass surface');
          return { warning: style.getPropertyValue("--warning").trim(), text: style.color, height: node.offsetHeight,
            icon: !!node.querySelector('svg[aria-hidden=true]'), title: node.textContent, label: node.getAttribute('aria-label') };
        });
        assert.ok(probe.icon && probe.height >= 44, "one full-size response line including the icon");
        assert.equal(probe.label, "Respond");
        assert.ok(probe.title.includes(kind === "secure" ? "Secure input" : "Check file access"));
        assert.ok(!probe.title.includes("Private title"));
        const [r,g,b] = probe.warning.match(/[a-f0-9]{2}/gi).map(hex => parseInt(hex, 16));
        assert.equal(probe.text, `rgb(${r}, ${g}, ${b})`);
        colors.add(probe.text);
      }
    }
    assert.equal(colors.size, 2);
    for (const { id, mode, vars } of await page.evaluate(() => window.palettes)) {
      for (const background of ['--canvas', '--surface', '--raised']) {
        assert.ok(contrastRatio(parseColor(vars['--warning']), parseColor(vars[background])) >= 4.5, `${id} ${mode} ${background}`);
        assert.notEqual(vars['--warning'], vars['--ink']);
      }
    }
    await page.evaluate(() => window.live());
    await row.waitFor({ state: "detached" });
  });
  await t.test("board prose and Studio retain inline headings, blank columns and keyboard scrolling", async () => {
    await page.evaluate(() => window.panels(Array.from({ length: 40 }, (_, n) => ["Lake " + n, "", "$4", "Large", "Matte", "3"])));
    await button("Prints").waitFor();
    assert.equal(await page.locator(".panel-prose strong").textContent(), "Lake");
    assert.equal(await page.locator("th[scope=col]").count(), 6);
    assert.equal(await page.locator("tbody tr").count(), 40);
    const pane = page.locator(".pane-table");
    assert.equal(await pane.evaluate(el => el.scrollWidth > el.clientWidth && el.scrollHeight > el.clientHeight), true);
    await pane.focus();
    await page.keyboard.press("PageDown");
    await page.waitForFunction(() => document.querySelector(".pane-table").scrollTop > 0);
    assert.ok(await pane.evaluate(el => Math.abs(el.querySelector("th").getBoundingClientRect().top - el.getBoundingClientRect().top) < 2));
    if (dir) await page.screenshot({ path: `${dir}/studio-board.png` });
    await page.evaluate(() => window.panels([]));
    await page.getByText("No rows yet.").waitFor();
    assert.equal(await page.locator("th").count(), 6);
  });
  await t.test("compact keyboard review restores the interrupted selection and drops a queued remote completion", async t => {
    await page.setViewportSize({ width: 360, height: 568 });
    await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce", contrast: "more" });
    await page.evaluate(() => {
      delete document.documentElement.dataset.mode;
      document.documentElement.style.setProperty("--text-scale", "1.45");
      window.live();
    });
    t.after(async () => {
      await page.evaluate(() => {
        delete document.documentElement.dataset.mode;
        document.documentElement.style.removeProperty("--text-scale");
        window.live();
      });
      await page.emulateMedia({ colorScheme: null, reducedMotion: null, contrast: null });
      await page.setViewportSize(viewport);
    });
    const editor = page.getByLabel("Composer");
    await editor.fill("Leave this draft alone");
    await editor.evaluate(input => input.setSelectionRange(6, 10));
    const req = { id: "interrupt", kind: "question", chatId: "demo", title: "Which print?", choices: ["Lake", "Trees"], freeform: true };
    await page.evaluate(req => window.live(req), req);
    const dialog = page.getByRole("dialog", { name: /Which print/ });
    await dialog.waitFor();
    assert.equal(await dialog.evaluate(node => getComputedStyle(node).color), "rgb(255, 255, 255)");
    assert.equal(await page.locator(":focus").getAttribute("aria-label"), "Close review");
    const [creation, update] = buildPaymentApprovalA2uiMessages({ surfaceId: "payment_approval_interrupted", merchant: "Prints", amount: 1500, currency: "usd", canReview: true, status: "created" });
    await page.evaluate(([req, surface]) => window.live(req, surface), [req, { ...creation.createSurface, ...update.updateComponents, dataModel: {} }]);
    await page.locator('[data-response-id="surface:payment_approval_interrupted"]').waitFor({ state: "attached" });
    assert.equal(await page.locator("dialog[open]").count(), 1);
    await page.evaluate(req => window.live(req), req);
    await page.locator('[data-response-id="surface:payment_approval_interrupted"]').waitFor({ state: "detached" });
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.deepEqual(await editor.evaluate(input => [input === document.activeElement, input.value, input.selectionStart, input.selectionEnd]), [true, "Leave this draft alone", 6, 10]);
    assert.equal(await page.locator("dialog[open]").count(), 0);
    const trigger = button("Respond");
    const box = await trigger.boundingBox();
    assert.ok(box.height >= 44 && box.x >= 0 && box.x + box.width <= 360);
    await page.keyboard.press("Tab");
    assert.equal(await trigger.evaluate(node => node === document.activeElement), true);
    await page.keyboard.press("Enter");
    await dialog.waitFor();
    assert.equal(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth + 1), true);
    if (dir) await page.screenshot({ path: `${dir}/desktop-compact.png` });
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
  });
  await t.test("an active chat presents a mixed group once, holds Send at four and queues checkout without authorizing", async t => {
    t.after(() => page.evaluate(() => { window.botkins.respond = (_, answer) => { window.answer = answer; }; }));
    const [creation, update] = buildPaymentApprovalA2uiMessages({ surfaceId: "payment_approval_live", merchant: "Field Press", amount: 4820, currency: "usd", status: "created", canReview: true, canCancel: true, order: { lineItems: [{ name: "Lake print", quantity: 1, unitAmount: 4820 }] } });
    const purchase = { ...creation.createSurface, ...update.updateComponents, dataModel: {} };
    const req = { id: "mixed", chatId: "demo", kind: "permission", title: "Five requests", group: { groupId: "mixed", revision: 1, draft: {}, items: [
      ...["Calendar", "Files", "Notes"].map(id => ({ id, title: `Update ${id}?`, kind: "permission" })),
      { id: "style", title: "Print size?", kind: "question", choices: ["Small", "Large"], freeform: false },
      { id: "text", title: "Caption?", kind: "question", choices: [], freeform: true },
    ] } };
    await page.evaluate(req => {
      window.live();
      window.pending = req;
      window.sent = [];
      window.botkins["chat.a2uiAction"] = async (_, payload) => window.sent.push(payload);
      window.botkins.respond = async (_, change) => {
        if (change.action !== "draftGroup") { window.sent.push(change); return; }
        const group = window.pending.group;
        const key = JSON.stringify([change.requestId, change.stepId]);
        window.pending = { ...window.pending, group: { ...group, revision: group.revision + 1, draft: { ...group.draft, [key]: change } } };
        window.live(window.pending);
      };
    }, req);
    await page.getByLabel("Composer").fill("Unsent draft");
    await page.evaluate(() => window.live(window.pending));
    const dialog = page.locator("dialog:modal");
    await dialog.waitFor();
    assert.equal(await dialog.locator(":focus").getAttribute("aria-label"), "Close review");
    await button("Allow once").first().click();
    await button("Decline").nth(1).click();
    await button("Allow once").last().click();
    await button("Small").click();
    await button("Large").click();
    await page.getByText("4 of 5 answered").waitFor();
    assert.ok(await button("Send").isDisabled());
    if (process.env.BOTKINS_QA_DIR) await page.screenshot({ path: `${process.env.BOTKINS_QA_DIR}/incomplete.png` });
    await page.getByLabel("Your answer").fill("Summer");
    assert.deepEqual(await page.evaluate(() => window.sent), []);
    if (process.env.BOTKINS_QA_DIR) await page.screenshot({ path: `${process.env.BOTKINS_QA_DIR}/group.png` });
    await page.evaluate(purchase => window.live(window.pending, purchase), purchase);
    await page.keyboard.press("Escape");
    await dialog.getByText(/Lake print/).first().waitFor();
    assert.deepEqual(await page.evaluate(() => window.sent), []);
    if (process.env.BOTKINS_QA_DIR) await page.screenshot({ path: `${process.env.BOTKINS_QA_DIR}/checkout-live.png` });
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    await page.evaluate(purchase => window.live(window.pending, purchase), purchase);
    if (process.env.BOTKINS_QA_DIR) await page.screenshot({ path: `${process.env.BOTKINS_QA_DIR}/respond.png` });
    assert.equal(await page.getByLabel("Composer").inputValue(), "Unsent draft");
    await button("Respond").first().click();
    assert.equal(await page.getByLabel("Your answer").inputValue(), "Summer");
    await button("Send").click();
    const sent = await page.evaluate(() => window.sent);
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0].responses.map(item => item.value ?? item.action), ["approve", "deny", "approve", "Large", "Summer"]);
    await page.evaluate(() => { window.live(undefined, undefined, false); window.botkins.respond = (_, answer) => { window.answer = answer; }; });
    await dialog.waitFor({ state: "hidden" });
    await page.evaluate(purchase => window.live(undefined, purchase), purchase);
    await button("Respond").waitFor();
    assert.equal(await dialog.count(), 0);
    await page.evaluate(() => window.receipt("Accepted 5 responses\nCalendar: Approved\nFiles: Declined\nNotes: Approved\nPrint size: Answered\nCaption: Answered"));
    await page.getByText("Accepted 5 responses").click();
    await page.getByText(/Files: Declined/).waitFor();
    if (dir) await page.screenshot({ path: `${dir}/receipt.png` });
  });
  await t.test("task feedback survives minimizing; approval closes even while another reviewer is pending", async () => {
    await page.evaluate(() => {
      window.botkins.reviewTask = async (...args) => { window.reviewed = args; };
      window.review();
    });
    const trigger = page.locator(".frost-trigger");
    // React draws after evaluate returns; waitFor also refuses more than one match.
    await page.locator('.frost-launcher .response-line svg').waitFor();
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
  await t.test("an update with a link and dismissal stays inline through live arrival, history and fallback", async () => {
    const notice = { surfaceId: "outcomes", catalogId: "https://botkins.app/a2ui/catalog/v1.json", dataModel: {}, components: [
      { id: "root", component: "Card", child: "body" },
      { id: "body", component: "Column", children: ["title", "state", "actions"] },
      { id: "title", component: "Text", variant: "h3", text: "Card outcomes" },
      { id: "state", component: "Badge", label: "Native retest remains" },
      { id: "actions", component: "Row", children: ["ack", "more"] },
      { id: "ack", component: "Button", labelTemplate: "Got it", action: { event: { name: "dismiss" } } },
      { id: "more", component: "Button", variant: "borderless", labelTemplate: "Open mobile follow-up", action: { functionCall: { "@call": "openUrl", args: { url: "https://example.org/" } } } },
    ] };
    await page.evaluate(() => { window.live(); window.sent = []; window.botkins["chat.a2uiAction"] = async (_, data) => window.sent.push(data.name); });
    await page.getByLabel("Composer").fill("Unsent note");
    await page.evaluate(card => window.live(undefined, card), notice);
    await page.getByText("Card outcomes", { exact: true }).first().waitFor();
    assert.equal(await page.locator(".frost-trigger, dialog[open]").count(), 0);
    assert.equal(await page.getByLabel("Composer").inputValue(), "Unsent note");
    assert.ok(await button("Open mobile follow-up").isVisible());
    await button("Got it").click();
    await page.waitForFunction(() => window.sent.length === 1);
    assert.deepEqual(await page.evaluate(() => window.sent), ["dismiss"]);
    await page.evaluate(card => window.pay({ ...card, components: [...card.components, { id: "future", component: "Unrecognized" }] }), notice);
    await page.locator(".a2ui-fallback").waitFor();
    assert.ok(await button("Open mobile follow-up").isVisible());
    assert.equal(await button("Respond").count(), 0);
  });
  await t.test("a standalone picker opens directly and escapes back to chat", async () => {
    await page.evaluate(() => window.pay({ surfaceId: "picker", catalogId: "https://botkins.app/a2ui/catalog/v1.json", dataModel: {}, components: [
      { id: "root", component: "OptionList", title: "Delivery", triggerLabel: "Choose time", presentation: "sheet", options: [{ id: "a", title: "Morning" }, { id: "b", title: "Evening" }] },
    ] }));
    await button("Choose time").click();
    await page.getByRole("radio", { name: /Evening/ }).waitFor();
    await page.keyboard.press("Escape");
    await button("Choose time").waitFor();
    assert.equal(await button("Respond").count(), 0);
    await page.locator("dialog:modal").waitFor({ state: "detached" });
  });
  await t.test("workflow output stays inline and a local Keep persists without sending a bot action", async () => {
    const notice = { surfaceId: "output", catalogId: "https://botkins.app/a2ui/catalog/v1.json", dataModel: {},
      workflow: { workflowId: "daily", runId: "report" }, components: [
        { id: "root", component: "QuestionCard", questions: [{ id: "q", prompt: "Report finished", options: [{ id: "ok", label: "Got it" }] }] },
      ] };
    await page.evaluate(s => window.pay(s), notice);
    await page.getByText("Report finished").waitFor();
    assert.equal(await page.locator(".frost-trigger, dialog[open]").count(), 0);
    const trigger = { ...notice, workflow: { ...notice.workflow, onAction: "trigger" }, components: [
      { id: "root", component: "Button", labelTemplate: "Run report", action: { event: { name: "generate" } } },
    ] };
    await page.evaluate(s => window.pay(s), trigger);
    await button("Respond").click();
    await button("Run report").waitFor();
    await page.keyboard.press("Escape");
    const row = { surfaceId: "plan", catalogId: notice.catalogId, dataModel: {}, components: [
      { id: "root", component: "ActionRow", title: "Plan", actions: [
        { id: "change", label: "Change", action: { event: { name: "change" } } },
        { id: "keep", label: "Keep", nextStatus: "dismissed" },
      ] },
    ] };
    await page.evaluate(s => {
      window.sent = [];
      window.patches = [];
      window.botkins["chat.a2uiAction"] = async (_, a) => window.sent.push(a.name);
      window.botkins["chat.a2uiPatchData"] = async (_, a) => window.patches.push(a);
      window.pay(s);
    }, row);
    await page.getByText("Plan", { exact: true }).first().waitFor();
    await button("Respond").click();
    await button("Keep").click();
    await page.locator("dialog:modal").waitFor({ state: "detached" });
    assert.equal(await button("Respond").count(), 0);
    const { sent, patches } = await page.evaluate(() => ({ sent: window.sent, patches: window.patches }));
    assert.deepEqual(sent, []);
    assert.equal(patches.length, 1);
    assert.equal(patches[0].value, "dismissed");
    assert.match(patches[0].path, /^\/_botkinsAnswers\/.+\/status$/);
    await page.evaluate(() => { delete window.botkins["chat.a2uiPatchData"]; });
  });
  await t.test("a reference leaves the choice live, and approving a row leaves its sibling live", async () => {
    const card = { surfaceId: "batch", catalogId: "https://botkins.app/a2ui/catalog/v1.json", dataModel: { jobs: [{}, {}] }, components: [
      { id: "root", component: "Column", children: ["controls", "jobs"] },
      { id: "controls", component: "ActionRow", title: "Confirm plan", actions: [
        { id: "help", label: "Open report", action: { functionCall: { "@call": "openUrl", args: { url: "https://example.org/" } } } },
        { id: "accept", label: "Accept plan", action: { event: { name: "accept" } } },
      ] },
      { id: "jobs", component: "List", children: { componentId: "vote", path: "/jobs" } },
      { id: "vote", component: "ApprovalCard", title: "Publish?", approveAction: { event: { name: "publish" } } },
    ] };
    await page.evaluate(s => {
      window.sent = [];
      window.botkins.openUrl = window.botkins.openLink = window.open = () => window.sent.push("link");
      window.botkins["chat.a2uiAction"] = async (_, data) => window.sent.push(data.actionId);
      window.pay(s);
    }, card);
    await button("Respond").click();
    await button("Open report").click();
    await page.waitForFunction(() => window.sent.length === 1);
    await button("Accept plan").click();
    await button("Approve").first().click();
    await page.waitForFunction(() => window.sent.length === 3);
    assert.equal(await button("Approve").count(), 1);
    await button("Approve").click();
    await page.locator("dialog:modal").waitFor({ state: "detached" });
    assert.deepEqual(await page.evaluate(() => window.sent), ["link", "batch:controls:accept:accept:0", "batch:vote:approve:publish:0", "batch:vote:approve:publish:1"]);
  });
  await t.test("a one-option acknowledgment reads as text; an actual question on the same surface gets its sheet", async () => {
    const card = { surfaceId: "progress", catalogId: "https://botkins.app/a2ui/catalog/v1.json", dataModel: {}, components: [
      { id: "root", component: "QuestionCard", questions: [{ id: "q", prompt: "Upload finished", description: "All files are available", options: [{ id: "ok", label: "OK" }] }] },
    ] };
    await page.evaluate(s => window.pay(s), card);
    await page.getByText("All files are available").waitFor();
    assert.equal(await page.locator("main button, dialog[open]").count(), 0);
    card.components[0].questions[0].options.push({ id: "edit", label: "Make changes" });
    await page.evaluate(s => window.pay(s), card);
    await button("Respond").click();
    await page.getByRole("radio", { name: /Make changes/ }).waitFor();
    await page.keyboard.press("Escape");
    await page.evaluate(s => window.pay({ ...s, acted: { "progress:root:question_card.submit:0": {} } }), card);
    await page.getByText("Answers sent").waitFor();
    assert.equal(await page.locator(".frost-trigger, dialog[open]").count(), 0);
  });
  await t.test("task feedback stays inline with the previous result available on demand", async t => {
    // GitHub's Mac runners turn on Reduce transparency, so set it here instead of taking the system's.
    const media = await page.context().newCDPSession(page);
    const transparency = value => media.send("Emulation.setEmulatedMedia", { features: value ? [{ name: "prefers-reduced-transparency", value }] : [] });
    t.after(async () => { await transparency(); await media.detach(); });
    await transparency("no-preference");
    await page.evaluate(() => window.notice());
    await page.getByText("Add the cover photo.").waitFor();
    assert.equal(await page.getByRole("dialog").count(), 0);
    const card = page.locator(".task-message-card");
    await card.locator(".a2ui-botkins-card").getByText("Sent back").waitFor();
    await card.getByText("Scout → Alfie").waitFor();
    const background = () => card.evaluate(el => getComputedStyle(el).backgroundColor);
    assert.match(await background(), /[ /]0\.52\)/);
    await transparency("reduce");
    assert.match(await background(), /^rgb\(/, "Reduce transparency makes the card opaque");
    await transparency("no-preference");
    await card.locator("summary").click();
    await card.getByText("Album with 12 photos").waitFor();
    if (process.env.BOTKINS_QA_DIR) await page.screenshot({ path: `${process.env.BOTKINS_QA_DIR}/task-return.png` });
  });
  await t.test("workflow approval dispatches through the original card and dismissed history stays inert", async () => {
    await page.evaluate(() => {
      window.cardCalls = [];
      window.botkins["chat.cardAction"] = (...args) => window.cardCalls.push(args);
      window.workflow("open");
    });
    await page.locator(".a2ui-approval-card").getByRole("button", { name: "Send to Scout" }).click();
    await page.evaluate(() => window.workflow("dismissed"));
    await page.getByRole("button", { name: "Show", exact: true }).click();
    assert.equal(await page.locator(".closed-card").getByText("Prepare prints", { exact: true }).count(), 2);
    assert.equal(await page.getByRole("button", { name: "Send to Scout" }).count(), 0);
    assert.deepEqual(await page.evaluate(() => window.cardCalls), [["demo", "photos", "dispatch"]]);
  });
  await t.test("one control closes every card that waits, and a closed card is one quiet line", async () => {
    const event = name => ({ event: { name } });
    const send = [{ id: "send", component: "Button", child: "word", variant: "primary", action: event("submit_details") }, { id: "word", component: "Text", text: "Send" }];
    const cards = {
      question: ["Not now", "Which color?", [{ id: "root", component: "QuestionCard", questions: [{ id: "q", prompt: "Which color?", options: [{ id: "r", label: "Red" }, { id: "b", label: "Blue" }] }] }]],
      form: ["Not now", "Your details", [{ id: "root", component: "Column", children: ["title", "name", "send"] }, { id: "title", component: "Text", variant: "h3", text: "Your details" },
        { id: "name", component: "TextField", label: "Name", value: { "@path": "/name" } }, ...send]],
      approval: ["Decline", "Send the invoice", [{ id: "root", component: "ApprovalCard", title: "Send the invoice", approveAction: event("approve") }]],
      choice: ["Not now", "Move the call?", [{ id: "root", component: "ActionRow", title: "Move the call?", actions: [{ id: "move", label: "Move it", action: event("move_call") }] }]],
      slots: ["Not now", "Pick a time", [{ id: "root", component: "SlotGrid", title: "Pick a time", days: [{ label: "Mon", slots: [{ id: "s", label: "9:00" }] }], action: event("book_slot") }]],
      newer: ["Not now", "Your details", [{ id: "root", component: "Column", children: ["title", "deck", "send"] }, { id: "title", component: "Text", text: "Your details" }, { id: "deck", component: "HoloDeck" }, ...send]],
      rejectable: [null, "", [{ id: "root", component: "ApprovalCard", title: "Send the invoice", approveAction: event("approve"), rejectAction: event("reject") }]],
      shown: [null, "", [{ id: "root", component: "Metric", label: "Tests", value: "12" }]],
    };
    const exit = page.locator(".card-dismiss button");
    for (const [id, [say, title, components]] of Object.entries(cards)) {
      const surface = { surfaceId: id, version: "1.0", catalogId: "https://botkins.app/a2ui/catalog/v1.json", sendDataModel: true, dataModel: { name: "typed" }, components };
      const draw = async (more, person = { member: false }) => page.evaluate(([surface, person]) => window.closable(surface, person), [{ ...surface, ...more }, person]);
      const count = async (more, person) => { await draw(more, person); return exit.count(); };
      await page.evaluate(() => {
        window.actions = [];
        window.botkins["chat.a2uiAction"] = async (...args) => { window.actions.push(args); if (window.actions.length === 1) throw new Error("Reconnect to the computer."); };
        window.closable();
      });
      await draw();
      const respond = page.locator(".frost-trigger");
      if (await respond.count()) await respond.click();
      assert.deepEqual(await exit.allTextContents(), say ? [say] : [], id);
      if (!say) { await page.keyboard.press("Escape"); continue; }
      // A failure is said beside the control, and it can be pressed again. What was typed isn't sent.
      await exit.click();
      await page.locator(".card-dismiss").getByRole("alert").getByText("Reconnect to the computer.").waitFor();
      await exit.click();
      const action = ["demo", { version: "1.0", surfaceId: id, sourceComponentId: "botkins:dismiss", name: "dismiss" }];
      assert.deepEqual(await page.evaluate(() => window.actions), [action, action], id);
      // A member has it only on a card members may answer, and a computer before "card-dismiss-v1" never.
      assert.deepEqual([await count({}, { member: true }), await count({ allowMembers: true }, { member: true }), await count({}, null)], [0, 1, 0], id);
      // Closed here or on another device.
      await draw({ state: "dismissed", ...(say === "Decline" && { declined: true }) });
      await page.locator("dialog[open]").waitFor({ state: "detached" });
      assert.equal(await page.locator(".card-closed [role=status]").textContent(), `${title} ${say === "Decline" ? "Declined." : "Dismissed."}`);
      await button("Show").click();
      assert.equal(await page.locator(".closed-card .a2ui-surface button:enabled").count(), 0, `${id}: nothing in it can be answered`);
      await button("Hide").click();
      assert.equal(await page.locator(".closed-card .a2ui-surface").count(), 0);
    }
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
  await t.test("the checkout sheet opens pending Link review once and still confirms cancellation", async () => {
    const [creation, update] = buildPaymentApprovalA2uiMessages({
      surfaceId: "payment_approval_demo", merchant: "Field Press", amount: 4820, currency: "usd", intent: "purchase",
      status: "pending_approval", canReview: true, canCancel: true, order: { lineItems: Array.from({ length: 12 }, (_, i) => ({ name: `Print ${i}`, quantity: 1, unitAmount: 400 })) },
    });
    await page.evaluate(surface => {
      window.reviewCalls = [];
      window.botkins["chat.a2uiAction"] = async (_, {name, context}) => {
        window.reviewCalls.push([name, context]);
        return { route: "payment", reviewUrl: "https://app.link.com/approve/example" };
      };
      window.botkins.openLink = url => window.reviewCalls.push(url);
      window.pay(surface);
    }, { ...creation.createSurface, ...update.updateComponents, dataModel: {} });
    await page.locator(".frost-trigger").click();
    await page.getByRole("dialog").getByText(/Print 11/).first().scrollIntoViewIfNeeded();
    await button("Review in Link").click();
    await page.waitForFunction(() => window.reviewCalls.length === 2);
    assert.deepEqual(await page.evaluate(() => window.reviewCalls), [
      ["payment_review", {openOnDevice:true}], "https://app.link.com/approve/example",
    ]);
    await button("Cancel").click();
    await page.getByRole("alertdialog", { name: "Cancel this payment request?" }).waitFor();
  });
  await t.test("an already approved Link request still confirms before continuing", async () => {
    const [creation, update] = buildPaymentApprovalA2uiMessages({
      surfaceId: "payment_approval_authorized", merchant: "Field Press", amount: 4820, currency: "usd", intent: "purchase",
      status: "approved", canReview: true, canCancel: true,
    });
    await page.evaluate(surface => window.pay(surface), { ...creation.createSurface, ...update.updateComponents, dataModel: {} });
    await page.locator(".frost-trigger").click();
    await button("Review in Link").click();
    await page.getByRole("alertdialog", { name: /Place this order for \$48.20/ }).waitFor();
    await button("Back").click();
    assert.equal(await page.evaluate(() => window.reviewCalls.length), 2);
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
