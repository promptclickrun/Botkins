import { build } from "vite";
import { chromium } from "@playwright/test";
import { mkdirSync, writeFileSync, readFileSync, readdirSync, globSync } from "node:fs";
import { applyA2uiMessages } from "../desktop/link/a2ui.mjs";
import { expandRecipeToA2uiMessages } from "../desktop/link/a2ui-recipe.mjs";
import { withInboxActions } from "../desktop/inbox-actions.mjs";
import { overflowCases, LONG, WORD, NUM, LINK, META } from "./fixtures/a2ui-overflow-cases.mjs";
import assert from "node:assert/strict";
const out = process.env.OUT || "../../delta-output";
mkdirSync(out, { recursive: true });
const cases = overflowCases().map(([name, components, dataModel]) => [
  name,
  { surfaceId: "fixture", catalogId: "https://botkins.app/a2ui/catalog/v1.json", components, dataModel },
]);
for (const f of readdirSync("test/fixtures/a2ui-recipes")
  .filter((x) => x.endsWith(".json"))
  .sort()) {
  const obj = JSON.parse(readFileSync("test/fixtures/a2ui-recipes/" + f));
  for (const s of applyA2uiMessages([], obj.messages, { now: 1 }).surfaces.values()) cases.push([f, s]);
}
for (const path of globSync(["../recipes/**/*.recipe.json", "desktop/a2ui-recipes/*.recipe.json"])) {
  const recipe = JSON.parse(readFileSync(path));
  const ex = expandRecipeToA2uiMessages(recipe, recipe.sampleData, { surfaceId: "market" });
  for (const s of applyA2uiMessages([], ex.messages, { now: 1 }).surfaces.values())
    cases.push([(path.startsWith("desktop") ? "builtin-" : "market-") + recipe.id, s]);
}
const { output } = await build({
  configLoader: "runner",
  logLevel: "error",
  plugins: [
    {
      name: "browser-kit",
      enforce: "pre",
      transform(code, id) {
        if (id.includes("virtual:botkins-kit")) return code.replaceAll("typeof module", "typeof undefined");
      },
    },
  ],
  build: { write: false, rollupOptions: { input: "test/card-proof.jsx", output: { inlineDynamicImports: true } } },
});
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || "/usr/bin/chromium" });
const p = await browser.newPage({ reducedMotion: "reduce" });
p.setDefaultTimeout(5000);
await p.route("**/*", (r) =>
  r.request().url() === "http://localhost/"
    ? r.fulfill({ contentType: "text/html", body: '<!doctype html><div id="root"></div>' })
    : r.abort(),
);
await p.goto("http://localhost/");
const errors = [];
p.on("pageerror", (e) => errors.push(e.message));
await p.evaluate(() => {
  window.botkins = {
    openUrl: async (url) => window.opened.push(url),
    openExternal: async (url) => window.opened.push(url),
  };
  window.open = (url) => window.opened.push(url);
});
for (const file of output.filter((f) => f.fileName.endsWith(".css"))) await p.addStyleTag({ content: file.source });
await p.addScriptTag({ type: "module", content: output.find((f) => f.isEntry).code });
const ready = () => p.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
const snap = () =>
  p.evaluate(() => {
    const root = document.querySelector("dialog[open]") || document.querySelector("main");
    return {
      text: root.innerText.replace(/\s+/g, " "),
      buttons: [...root.querySelectorAll("button,input,textarea,[role=radio],[role=tab]")].map((b) => [
        b.className?.baseVal || b.className,
        b.innerText?.slice(0, 32),
        b.ariaLabel,
        b.getAttribute("role"),
        b.disabled,
        b.ariaChecked,
        b.ariaSelected,
        b.ariaPressed,
        b.value,
        b.ariaExpanded,
        b.checked,
      ]),
      events: window.events,
      patches: window.patches,
      opened: window.opened,
    };
  });
await p.evaluate(() => (window.botkins.openLink = async (url) => window.opened.push(url)));
const report = [];
// Fixture expectations are independent of the renderer and host classifier. In particular,
// purchase-complete and package-tracker have optional switches, not an outstanding form.
const reviews = new Set([
  "QuestionCard", "ActionRow", "ApprovalCard", "01-daily-brief-desktop.json", "02-daily-brief-mobile-deck.json",
  "03-pr-release-control.json", "08-budget-subscriptions.json", "09-bot-team-orchestrator.json",
  "market-botkins/question-card", "market-botkins/subscription-review", "market-botkins/purchase-confirmation",
  "market-botkins/approval-request",
]);
async function verify(r, s) {
  const { name: n, before: b } = r;
  const m = s.dataModel;
  const q = (sel) => p.locator(sel);
  const txt = (...vals) => {
    for (const v of vals) {
      assert.ok(v && b.text.includes(v), `not displayed: ${v}`);
      r.actions.push(["text", v]);
    }
  };
  const click = async (sel, i = 0) => {
    const el = typeof sel === "string" ? q(sel).nth(i) : sel;
    const label = await el.evaluate((e) => [e.className, e.innerText.slice(0, 38), e.getAttribute("aria-label")]);
    await el.click();
    r.actions.push(["click", ...label]);
    await ready();
  };
  const hit = async (re) => click(p.getByRole("button", { name: re }).last());
  const choose = async (sel, i) => {
    await click(sel, i);
    assert.equal(await q(sel).nth(i).getAttribute("aria-checked"), "true");
  };
  const event = async (name, fields = {}) => {
    const dialog = q("[role=alertdialog]");
    if (await dialog.count()) {
      assert.equal((await snap()).events.length, 0);
      await click(dialog.locator("button").last());
    }
    const { events } = await snap();
    assert.deepEqual(
      events.map((e) => e.name),
      [name],
    );
    const ctx = events[0].context;
    for (const [k, v] of Object.entries(fields)) assert.deepEqual(ctx[k], v);
    r.actions.push(["event", name, fields]);
    return ctx;
  };
  const silent = async () => assert.deepEqual((await snap()).events, []);
  const toggle = async (sel, i = 0) => {
    const el = q(sel).nth(i);
    const old = await el.getAttribute("aria-checked");
    await click(el);
    assert.equal(await el.getAttribute("aria-checked"), old === "true" ? "false" : "true");
  };
  const fold = async () => {
    const sel = ".a2ui-collapsible-trigger",
      old = await q(sel).first().getAttribute("aria-expanded");
    await click(sel);
    assert.equal(await q(sel).first().getAttribute("aria-expanded"), old === "true" ? "false" : "true");
    assert.notEqual((await snap()).text, b.text);
    await click(sel);
    assert.equal((await snap()).text, b.text);
  };
  const option = ".a2ui-option-row",
    slot = ".a2ui-slot-chip",
    btn = ".a2ui-btn",
    switcher = ".a2ui-switch",
    check = ".a2ui-checklist-toggle";
  if (n.startsWith("HeroArtifact/")) {
    txt(META, LONG, "No alerts at all today", "Kansas City");
    assert.ok(await q(`[class*="${n.split("/")[1]}"]`).count());
    return silent();
  }
  switch (n) {
    case "Metric row":
      txt(LONG, NUM);
      assert.equal(b.text.split(NUM).length - 1, 3);
      break;
    case "Metric":
      txt(LONG, LINK, WORD);
      break;
    case "Badge":
    case "StatusBadge":
      txt(LONG, WORD);
      break;
    case "Progress":
      txt(NUM, WORD);
      assert.equal(await q("[role=progressbar]").first().getAttribute("aria-valuenow"), "3");
      break;
    case "Table":
      txt("When", LINK, NUM, WORD);
      break;
    case "Chart bar":
      txt(LONG, WORD, "7");
      break;
    case "Chart line":
      txt(LONG, WORD);
      assert.ok(await q(".a2ui-line-svg polyline,.a2ui-line-svg path").count());
      break;
    case "ScheduleStrip":
      txt("11:30 PM", LONG);
      assert.equal(await q(".a2ui-schedule-tile").count(), 4);
      assert.ok(
        await q(".a2ui-schedule-tile")
          .nth(1)
          .evaluate((e) => e.className.includes("active")),
      );
      break;
    case "Checklist":
      txt("0", "3");
      await toggle(check, 1);
      await silent();
      await click(".a2ui-pill-btn", 1);
      return event("go");
    case "ActionRow":
      txt(LINK, WORD);
      await click(btn, 1);
      return event("go");
    case "PipelineStepper h":
      txt("40%", LINK);
      assert.equal(b.text.split("40%").length - 1, 5);
      break;
    case "PipelineStepper v":
      txt(LONG, WORD);
      assert.equal(b.text.split(WORD).length - 1, 2);
      break;
    case "TriageList":
      txt(WORD);
      await click(".a2ui-pill-btn");
      await q("textarea").first().fill("Local reply");
      assert.equal(await q("textarea").first().inputValue(), "Local reply");
      await hit(/^Send$/);
      assert.match((await snap()).text,/Replied/);
      break;
    case "ControlGrid":
      await toggle(switcher);
      await q(".a2ui-tile-slider").press("ArrowRight");
      assert.equal(await q(".a2ui-tile-slider").inputValue(), "41");
      await click(".a2ui-stepper-btn", 1);
      assert.ok((await snap()).text.includes("73"));
      await click(".a2ui-pill-btn");
      assert.match((await snap()).text.replaceAll(",", ""), /1234568/);
      break;
    case "ControlGrid 1col":
    case "ControlGrid 3col":
      assert.equal(await q(switcher).count(), 3);
      await toggle(switcher, 2);
      break;
    case "CompareCards":
      txt(NUM);
      await choose(".a2ui-compare-card", 2);
      break;
    case "SlotGrid":
      assert.ok(await q(slot).last().isDisabled());
      await choose(slot, 2);
      break;
    case "OptionList inline":
      await click(option, 1);
      return event("go");
    case "OptionList sheet":
      await click(".a2ui-option-trigger-row");
      await choose(option, 1);
      await click(".a2ui-option-sheet-cta");
      await click(".a2ui-option-trigger-row");
      assert.equal(await q(option).nth(1).getAttribute("aria-checked"), "true");
      break;
    case "TaskCard":
      txt(LINK);
      await click(btn);
      return event("go");
    case "ApprovalCard":
      txt("Approval", LINK);
      await click(".decision-actions button", 0);
      return event("go");
    case "NutritionFacts":
      txt("1234%", NUM, LINK);
      break;
    case "Banner":
      txt("53.6°F and falling", NUM, "99%");
      break;
    case "BotAvatar":
      txt("Glory the Extremely Verbose Coding Partner", LONG);
      break;
    case "Collapsible":
    case "Collapsible row":
      await fold();
      break;
    case "CardDeck":
      txt("0 of 2 complete", LONG, LINK);
      assert.equal(await q(".a2ui-deck-entry").count(), 2);
      assert.ok((await q(".a2ui-deck-entry").last().innerText()).includes(WORD));
      break;
    case "QuestionCard":
    case "market-botkins/question-card": {
      const market = n.startsWith("market");
      const input = q(".a2ui-qc-radio-input");
      await click(input.nth(1).locator(".."));
      if (market) await click(input.nth(3).locator(".."));
      await hit(/^Send$/);
      const ctx = await event("question_card.submit");
      assert.equal(ctx.answers[market ? "release-channel" : "q"].optionId, market ? "beta" : "b");
      if (market) assert.equal(ctx.answers["notify-mode"].optionId, "summary-card");
      return;
    }
    case "Row of Text":
      txt(META, LINK, WORD);
      break;
    case "Row of Buttons":
      assert.equal(await q(btn).count(), 3);
      await click(btn, 2);
      return event("go");
    case "Button":
      await click(btn);
      return event("go");
    case "Card > Row":
      txt(WORD, LONG);
      break;
    case "Tabs":
      await click(".a2ui-tab", 2);
      assert.equal(await q(".a2ui-tab").last().getAttribute("aria-selected"), "true");
      break;
    case "Form": {
      const tf = q(".a2ui-input").first();
      assert.equal(await tf.inputValue(), LINK);
      await tf.fill("Local sample");
      await q(".a2ui-checkbox-input").press("Space");
      await click(".a2ui-chip", 1);
      await q(".a2ui-slider").press("ArrowRight");
      const dt = q("input[type=datetime-local]");
      await dt.fill("2026-12-08T10:35");
      assert.equal(await dt.inputValue(), "2026-12-08T10:35");
      assert.equal(await tf.inputValue(), "Local sample");
      assert.equal(await q(".a2ui-slider").inputValue(), "41");
      assert.ok(!(await q(".a2ui-checkbox-input").isChecked()));
      assert.equal(await q(".a2ui-chip").nth(1).getAttribute("aria-pressed"), "true");
      break;
    }
    case "01-daily-brief-desktop.json":
      txt(m.urgentMail, "68°F");
      await click(".a2ui-schedule-tile", 1);
      return event("open_event", { itemId: m.schedule[1].id, title: m.schedule[1].title });
    case "02-daily-brief-mobile-deck.json":
      txt("0 of 3 complete", "12:00 PM");
      await click(".a2ui-deck-skip-btn");
      assert.ok((await snap()).text.includes("1 of 3"));
      break;
    case "03-pr-release-control.json":
      txt(m.prBadge);
      await choose(option, 1);
      await hit(/Rerun CI/);
      return event("rerun_ci");
    case "04-inbox-triage.json":
      txt(m.remainingBadge);
      await hit(/^Archive$/);
      assert.equal((await snap()).events[0].dataModel.threads[0].status, "archived");
      return event("archive_thread", { threadId: m.threads[0].id });
    case "05-smart-home-control.json":
      txt(m.sceneTitle);
      await hit(/^Movie$/);
      return event("activate_scene", { scene: "movie" });
    case "06-option-purchase-picker.json":
      txt(m.orderBadge);
      await choose(".a2ui-compare-card", 1);
      await hit(/^Checkout Vari/);
      return event("start_checkout", { model: "vari", shipping: "standard" });
    case "07-meeting-slot-picker.json":
      txt(m.bookingBadge);
      assert.ok(await q(slot).nth(1).isDisabled());
      await choose(slot, 0);
      await hit(/^Book /);
      return event("book_meeting_slot", { slot: "thu-1030" });
    case "08-budget-subscriptions.json":
      txt(m.monthlySubs);
      await hit(/^Cancel Plan/);
      assert.equal((await snap()).events.length, 0);
      return event("cancel_subscription");
    case "09-bot-team-orchestrator.json":
      txt(m.sprintStatus);
      await hit(/^Hold$/);
      return event("hold_style_sync");
    case "10-daily-habit-care-log.json":
      txt(m.completedGoalsLabel);
      await hit(/\+1 cup/);
      assert.deepEqual((await snap()).patches, [
        { version: "1.0", surfaceId: s.surfaceId, path: "/habitCounters/0/value", value: 6 },
      ]);
      break;
    case "builtin-botkins/contact-card":
    case "builtin-botkins/flight-status":
    case "builtin-botkins/track-list":
    case "builtin-botkins/trip-day":
    case "builtin-botkins/recipe-card": {
      txt(m.eyebrow, m.fullName || m.routeHeadline || m.headline || m.title);
      await fold();
      if (n.endsWith("recipe-card")) {
        await click(".a2ui-tab", 1);
        assert.ok(!(await snap()).text.includes("4 skin-on"));
      }
      await click(q(btn).last());
      const links = (await snap()).opened;
      assert.equal(links.length, 1);
      assert.ok(JSON.stringify(m).includes(links[0]));
      break;
    }
    case "builtin-botkins/daily-brief":
      txt(m.headline);
      await hit(/Prep next meeting/);
      return event("prep_day");
    case "market-coltcoan/calendar-brief":
      txt("Thursday · Oct 15");
      await fold();
      await hit(/Prep next/);
      return event("prep_next_meeting");
    case "market-botkins/table-reservation":
      txt(m.restaurantName);
      await click(".a2ui-stepper-btn", 1);
      await hit(/^Book /);
      return event("book_table_reservation", { restaurant: m.restaurantName, partySize: 3, slot: m.selectedSlot });
    case "market-botkins/subscription-review":
      txt(m.renewalWindow);
      await click(q(btn).filter({ hasText: "Keep" }).first());
      return event("keep_subscription");
    case "market-botkins/split-the-bill":
      txt(m.venue);
      await choose(option, 1);
      await hit(/^Request /);
      return event("send_split_requests", { venue: m.venue, splitChoice: m.splitOptions[1].value });
    case "market-botkins/schedule-conflict":
      txt(m.headline);
      await choose(option, 1);
      await hit(/^Apply:/);
      return event("resolve_schedule_conflict", { option: m.options[1].value });
    case "market-botkins/purchase-confirmation":
      txt(m.merchant, m.total);
      await hit(/^Deny$/);
      return event("deny_purchase");
    case "market-botkins/purchase-complete":
      txt(m.orderNumber);
      await hit(/^Track shipment/);
      return event("track_purchase", { orderNumber: m.orderNumber });
    case "market-botkins/package-tracker":
      txt(m.trackingNumber);
      await choose(option, 1);
      await hit(/^Leave at /);
      return event("update_dropoff", { spot: m.dropoffOptions[1].value, trackingNumber: m.trackingNumber });
    case "market-botkins/morning-brief":
      txt(m.greeting, m.weather.temperature);
      await hit(/^Plan my day/);
      return event("plan_day");
    case "market-botkins/home-scene":
      txt(m.modeSummary);
      await click(".a2ui-scene-pill", 0);
      await hit(/Apply scene/);
      return event("apply_home_scene", { activeScene: m.scenes[0].id });
    case "market-botkins/focus-session":
      txt(m.clockDisplay);
      await choose(option, 1);
      await hit(/^Pause/);
      return event("toggle_focus_session", { duration: "50" });
    case "market-botkins/flight-check-in":
      txt(m.route, m.flightNumber);
      assert.ok(await q(slot).first().isDisabled());
      await choose(slot, 2);
      await hit(/^Check in/);
      return event("flight_check_in", { seat: m.seatRows[0].slots[2].value, flight: m.flightNumber });
    case "market-botkins/daily-brief":
      txt(m.greeting, m.temperature);
      await toggle(check, 1);
      assert.deepEqual((await snap()).patches, [
        { version: "1.0", surfaceId: s.surfaceId, path: "/priorities/1/done", value: true },
      ]);
      break;
    case "market-botkins/approval-request":
      txt(m.title);
      await hit(/^Deny/);
      return event("deny_request");
    default:
      assert.fail("Uncovered fixture " + n);
  }
  return silent();
}
try {
  for (const w of [520, 320]) {
    await p.setViewportSize({ width: w, height: w === 520 ? 740 : 568 });
    for (const [name, surface] of cases) {
      await p.evaluate(
        ({ w, surface }) => {
          window.opened = [];
          window.theme(w === 520 ? "light" : "dark");
          document.documentElement.style.setProperty("--text-scale", w === 520 ? "1" : "1.35");
          window.start({ surface, inChat: true });
        },
        { w, surface },
      );
      await ready();
      await p.locator("main input").first().focus();
      await p.evaluate(() => window.arrive());
      await ready();
      const r = { name, w, before: await snap(), actions: [] };
      report.push(r);
      try {
        const [thread] = withInboxActions([{ id: "c", messages: [] }], [{ chatId: "c", status: "Working", a2uiSurfaces: [surface] }]);
        r.review = await p.locator("dialog[open]").count();
        r.inbox = (thread.inboxActions ?? []).map(item => item.kind);
        assert.equal(r.review, Number(reviews.has(name)), `unexpected live presentation: ${name}`);
        assert.equal(r.inbox.length > 0, reviews.has(name), `unexpected Inbox decision: ${name}`);
        if (!reviews.has(name)) assert.equal(await p.locator("[data-response-id]").count(), 0);
        await verify(r, surface);
        r.pass = true;
      } catch (e) {
        r.failure = e.message.slice(0, 340);
        console.log(w, name, r.failure.slice(0, 115));
        await p.screenshot({ path: out + "/" + name.replace(/\W/g, "_") + "-" + w + "-failure.png" });
      }
      r.after = await snap();
    }
  }
} finally {
  writeFileSync(out + "/results.json", JSON.stringify({ errors, report }, null, 2));
  await browser.close();
}
assert.deepEqual(errors, []);
assert.ok(cases.length>=77);
assert.equal(report.length,cases.length*2);
assert.equal(report.filter((r) => !r.pass).length, 0);
