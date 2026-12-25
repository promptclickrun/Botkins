// Run from desktop with TMPDIR pointing at task scratch, CHROME_PATH set to local Chromium.
import { build } from "vite";
import { chromium } from "@playwright/test";
import { writeFileSync as save, readdirSync, readFileSync, mkdirSync } from "node:fs";
import { applyA2uiMessages } from "../desktop/link/a2ui.mjs";
import { overflowCases } from "./fixtures/a2ui-overflow-cases.mjs";
const dir = process.env.OUT || "../proof";
mkdirSync(dir, { recursive: true });
import { expandRecipeToA2uiMessages } from "../desktop/link/a2ui-recipe.mjs";
import { globSync } from "node:fs";
import { Interactions } from "../desktop/interactions.mjs";
import { EventEmitter, once } from "node:events";
import assert from "node:assert/strict";
await build({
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
  configLoader: "runner",
  build: {
    outDir: dir + "/bundle",
    copyPublicDir: false,
    emptyOutDir: false,
    rollupOptions: {
      input: "test/card-proof.jsx",
      output: { inlineDynamicImports: true, entryFileNames: "test.js", assetFileNames: "[name][extname]" },
    },
  },
});
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || "/usr/bin/chromium" });
const p = await browser.newPage();
p.setDefaultTimeout(5000);
await p.route("**/*", (r) =>
  r.request().url() === "http://localhost/"
    ? r.fulfill({ contentType: "text/html", body: "<!doctype html>" })
    : r.abort(),
);
await p.goto("http://localhost/");
const pageErrors=[];
p.on("pageerror", (e) => pageErrors.push(e.message));
await p.setContent('<!doctype html><div id="root"></div>');
await p.evaluate(() => (window.botkins = {}));
for (const f of readdirSync(dir + "/bundle").filter((f) => f.endsWith(".css")))
  await p.addStyleTag({ path: dir + "/bundle/" + f });
await p.addScriptTag({ path: dir + "/bundle/test.js", type: "module" });
const ready = () => p.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
const mount = async (spec) => {
  await p.evaluate((s) => window.start(s), spec);
  await ready();
  await p.locator("main input").first().focus();
  await p.evaluate(() => window.arrive());
  await ready();
};
const hit = (el) => {
  const b = el.getBoundingClientRect(),
    { x, y, width: w, height: h } = b;
  return {
    x,
    y,
    w,
    h,
    center: el.contains(document.elementFromPoint(x + w / 2, y + h / 2)),
    corners: [4, w - 4].every((i) =>
      [h * 0.3, h * 0.7].every((j) => el.contains(document.elementFromPoint(x + i, y + j))),
    ),
    inView: x >= 0 && y >= 0 && b.bottom <= innerHeight && b.right <= innerWidth,
  };
};
const base = {
  id: "direct",
  chatId: "sample",
  kind: "question",
  title: "Keep this layout?",
  choices: ["Yes", "No"],
  freeform: false,
};
const long = {
  ...base,
  title: "Design and opening",
  choices: [],
  summary:
    "Choose the visual treatment and first screen for the next demo. Each selection can be changed before sending.",
  questions: ["design", "opening"].map((id, i) => ({
    id,
    prompt: i ? "What should the demo open with?" : "Which design should we use?",
    allowCustom: true,
    options: (i ? ["Home", "Dashboard", "Tasks", "Timeline"] : ["Ink", "Glass", "Paper", "Canvas"]).map((label) => ({
      label,
      description: "Show a " + label + " example with supporting details and a caption.",
    })),
  })),
};
const group = {
  ...base,
  id: "group",
  group: {
    groupId: "batch",
    revision: 1,
    items: [base, { kind: "permission", id: "perm", title: "Preview fixture?" }],
  },
};
const results = [];
const btn = (name) => p.getByRole("button", { name, exact: true });
let host;
await p.exposeFunction("reply", (id, a) => {
  host.respond(id, a);
  return host.snapshot()[0] || null;
});
await p.route(/^http:\/\/localhost\/[^/]+\.(ttf|woff2)$/, (r) => {
  const f = new URL(r.request().url()).pathname.slice(1);
  return readdirSync(dir + "/bundle").includes(f) ? r.fulfill({ path: dir + "/bundle/" + f }) : r.abort();
});
const config = async (w, h, mode, scale) => {
  await p.setViewportSize({ width: w, height: h });
  await p.evaluate(
    ([m, s]) => {
      window.theme(m);
      document.documentElement.style.setProperty("--text-scale", s);
      return document.fonts.ready.then(() => true);
    },
    [mode, scale],
  );
};
for (const [w, h, m, s] of [
  [900, 760, "light", 1],
  [360, 568, "dark", 1.35],
]) {
  await config(w, h, m, s);
  for (const [name, spec] of Object.entries({
    short: base,
    long,
    group,
    cancel: base,
    approval: { ...base, kind: "permission", title: "Preview sample?" },
  })) {
    const row = { name, w, h, m, s };
    results.push(row);
    try {
      const events = new EventEmitter(),
        chat = { id: "sample", botId: "demo", messages: [] },
        task = { run: { id: "sample-run" } };
      host = new Interactions({
        events,
        notify() {},
        save() {},
        state: { chats: [chat], settings: {} },
        projects: { folderFor: () => "/fixture" },
      });
      const asked = once(events, "request");
      const request = { question: base.title, choices: base.choices, allowFreeform: false };
      const perm = { kind: "write", title: "Preview sample?" };
      const pending =
        name === "group"
          ? host.stage(chat, task, [
              { kind: "question", request },
              { kind: "permission", request: perm },
            ])
          : name === "approval"
            ? host.permission(chat, task, perm)
            : host.question(
                chat,
                task,
                name === "long"
                  ? {
                      question: long.title,
                      topic: "Demo direction",
                      summary: long.summary,
                      questions: long.questions.map(({ allowCustom, ...q }) => q),
                    }
                  : request,
              );
      row.wakes = 0;
      pending.then(
        (answer) => {
          row.wakes++;
          row.answer = answer;
        },
        (err) => (row.rejected = err.message),
      );
      row.messages = chat.messages;
      const [view] = await asked;
      row.input = view;
      await mount(view);
      row.auto = await p.locator("dialog[open]").count();
      const opts = p.locator(".ask-option");
      if (name === "cancel") {
        await btn("Dismiss").click();
        continue;
      }
      if (name === "approval") {
        await btn("Deny").click();
        continue;
      }
      await opts.first().click();
      await p.keyboard.press("Escape");
      await ready();
      row.focus = await p.evaluate(() => document.activeElement.getAttribute("aria-label"));
      await btn("Respond").click();
      row.draft = await opts.first().getAttribute(name === "group" ? "aria-pressed" : "aria-checked");
      if (name === "group") {
        await opts.nth(1).click();
        await opts.nth(3).click();
      } else {
        await opts.first().press("ArrowDown");
        if (name === "long") await opts.nth(5).click();
      }
      const send = btn(name === "group" ? "Send" : "Send to Demo");
      await ready();
      row.hit = await send.evaluate(hit);
      await p.screenshot({ path: dir + "/" + name + w + ".png" });
      await p.evaluate(() => (window.fail = true));
      await send.click();
      await p.getByText("Fixture offline", { exact: true }).waitFor();
      row.retryHit = await send.evaluate(hit);
      await send.click();
      await ready();
      row.receipt = await p.getByText("Sent", { exact: true }).count();
    } catch (e) {
      row.error = e.message.slice(0, 240);
      console.log(
        name,
        w,
        row.error,
        await p
          .locator("body")
          .innerText()
          .then((t) => t.slice(-180)),
      );
      await p.screenshot({ path: dir + "/" + name + w + "-error.png" });
    } finally {
      await ready();
      row.pending = host.snapshot().length;
      Object.assign(row, await p.evaluate(() => ({ events: window.events, accepted: window.accepted })));
      save(dir + "/flows.json", JSON.stringify(results, null, 2));
    }
  }
}
for (const row of results) {
  assert.equal(row.wakes, row.name === "cancel" ? 0 : 1, JSON.stringify(row));
  if (row.name === "cancel") assert.match(row.rejected, /dismissed/);
  assert.equal(row.pending, 0);
  if (["short", "long", "group"].includes(row.name)) assert.equal(row.messages.filter((m) => m.receipt).length, 1);
  if (row.name === "long") assert.deepEqual({ ...row.answer.answers }, { design: "Glass", opening: "Dashboard" });
  if (row.name === "short") assert.equal(row.answer.answer, "No");
}
for (const offer of ["Read notice", undefined]) {
  await mount({ recommendation: {
    id: "feed-note", botId: "demo", status: "open", kind: "feed", title: "Book ready", body: "Try the desk. ".repeat(70),
    createdAt: Date.now(), read: true, alert: { runId: "run", offer, alternative: offer && "Move pickup" },
    provenance: { rationale: "The citation check couldn't finish. Your hold expires soon." },
  } });
  await p.locator(".board-row").click();
  const card = p.locator(".board-detail .proactive-card");
  await card.waitFor();
  assert.equal(await btn("Discuss").count(), 1);
  if (offer) {
    await p.evaluate(() => {
      const original = window.botkins.proactiveAct;
      window.botkins.proactiveAct = async () => {
        window.botkins.proactiveAct = original;
        throw Error("Failed to open the work chat");
      };
    });
    await btn(offer).click();
    await card.getByText("Failed to open the work chat").waitFor();
  }
  await btn("Discuss").click();
  assert.deepEqual(await p.evaluate(() => [window.events, window.accepted]), [[["demo", false, "feed-note"]], []]);
  assert.equal(await card.getByRole("alert").count(), 0, "Discuss clears an earlier failed reply");
  await btn("Why this appeared").click();
  await card.getByText("The citation check couldn't finish. Your hold expires soon.").waitFor();
  assert.ok(await card.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  await p.screenshot({ path: dir + `/proactive-feed-${offer ? 'two' : 'none'}.png` });
  await btn(offer || "Not Now").click();
  await card.locator(".proactive-receipt").waitFor();
  assert.match(await card.locator(".proactive-receipt").innerText(), offer ? /Read notice/ : /Back in a day/);
  assert.deepEqual(await p.evaluate(() => window.accepted), [["demo", "run", offer ? "take" : "later"]]);
  assert.deepEqual(await p.evaluate(() => window.events.slice(1)), [], "a response opens no chat");
  assert.equal(await p.locator(".board-detail .proactive-card").count(), 1, "the Feed card stays open on its receipt");
}
await mount({ goal: true });
await p.locator(".goal-inline-form input").first().waitFor();
assert.ok(await p.locator(".board-panel").evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
await p.screenshot({ path: dir + "/compact-goal.png" });
await mount({
  studio: true,
  surface: {
    surfaceId: "studio",
    version: "1.0",
    components: [
      { id: "root", component: "Modal", trigger: "go", content: "note" },
      { id: "go", component: "Button", child: "label", action: { event: { name: "open" } } },
      { id: "label", component: "Text", text: "Nested preview" },
      { id: "note", component: "Text", text: "Dialog content" },
    ],
    dataModel: {},
  },
});
await btn("Nested preview").click();
await ready();
assert.ok((await btn("Close dialog").evaluate(hit)).center);
await btn("Close dialog").click();
assert.equal(await p.locator("dialog[open]").count(), 1);
const hist = [];
await p.evaluate(() => (window.jumps = []));
for (const state of ["dismissed", "dispatched", "active", "readOnly"]) {
  const surface = {
    surfaceId: "history",
    version: "1.0",
    catalogId: "https://example.invalid/catalog",
    state,
    dispatchedChatId: "destination",
    dataModel: {},
    components: [
      { id: "root", component: "Column", children: ["u", "b"] },
      { id: "u", component: "FutureCard", title: "Sample" },
      { id: "b", component: "Button", child: "t", action: { event: { name: "continue" } } },
      { id: "t", component: "Text", text: "Continue" },
    ],
  };
  await mount({ surface, inChat: true, readOnly: state === "readOnly" });
  const r = {
    state,
    auto: await p.locator("dialog[open]").count(),
    show: await btn("Show").count(),
    link: await btn("Open chat").count(),
  };
  if (r.show) await btn("Show").click();
  if (r.link) await btn("Open chat").click();
  if (state === "active") {
    assert.equal(r.auto, 0, "a standalone shortcut should be available inline");
    await btn("Continue").click();
  }
  r.actions = await p.evaluate(() => window.events.length);
  r.disabled = (await btn("Continue").count()) ? await btn("Continue").isDisabled() : null;
  r.jumps = await p.evaluate(() => window.jumps.slice());
  hist.push(r);
  await p.screenshot({ path: dir + "/history-" + state + ".png" });
}
save(dir + "/history.json", JSON.stringify(hist, null, 2));
for (const state of ["dismissed", "dispatched"])
  for (const fallback of [false, true]) {
    const event = state === "dismissed" ? "dispatch" : "dismiss";
    const components = [
      { id: "root", component: "Column", children: [...(fallback ? ["u"] : []), "b", "next"] },
      ...(fallback ? [{ id: "u", component: "FutureCard", title: "Sample" }] : []),
      { id: "b", component: "Button", child: "t", action: { event: { name: event } } },
      { id: "t", component: "Text", text: "Conflict" },
      { id: "next", component: "Button", child: "ok", action: { event: { name: "continue" } } },
      { id: "ok", component: "Text", text: "Continue" },
    ];
    await mount({
      inChat: true,
      surface: {
        state,
        surfaceId: "history",
        version: "1.0",
        catalogId: "https://botkins.app/a2ui/catalog/v1.json",
        components,
        dataModel: {},
      },
    });
    if (state === "dismissed") await btn("Show").click();
    assert.ok(await btn("Conflict").isDisabled());
    await btn("Conflict").evaluate((b) => b.click());
    assert.equal(await p.evaluate(() => window.events.length), 0);
    // A closed card is only read again. A dispatched one still takes its other answers.
    if (state === "dismissed") assert.ok(await btn("Continue").isDisabled());
    else await btn("Continue").click();
    const accepted = await p.evaluate(() => window.events.map((a) => a.name));
    assert.deepEqual(accepted, state === "dismissed" ? [] : ["continue"]);
    hist.push({ state, fallback, blocked: event, accepted: accepted[0] });
  }
save(dir + "/history.json", JSON.stringify(hist, null, 2));

// Observe actual browser requests as well as the native open-link bridge.
// A blocked poster must not trigger a speculative request, even briefly.
const requests = [];
const observe = request => { if (request.url().includes(".invalid/")) requests.push(request.url()); };
p.on("request", observe);
await p.evaluate(() => {
  window.blocks = [];
  window.opens = [];
  window.start({
    onUrlBlocked: issue => window.blocks.push(issue),
    onOpenLink: url => window.opens.push(url),
    urlPolicy: { sanitize: (url, context) => context === "navigation" && url.startsWith("https://allow.invalid/") ? url : null },
    surface: { surfaceId: "links", version: "1.0", dataModel: { url: "https://deny.invalid/file?SECRET" }, components: [
      { id: "root", component: "Column", children: ["img", "clip", "bad", "good"] },
      { id: "img", component: "Image", url: { "@path": "/url" } },
      { id: "clip", component: "Video", url: "https://deny.invalid/video", posterUrl: "https://deny.invalid/poster" },
      { id: "bad", component: "Button", labelTemplate: "Blocked destination", action: { functionCall: { "@call": "openUrl", args: { url: { "@path": "/url" } } } } },
      { id: "good", component: "Button", labelTemplate: "Allowed destination", action: { functionCall: { "@call": "openUrl", args: { url: "https://allow.invalid/docs" } } } },
    ] },
  });
});
await ready();
await p.evaluate(() => window.arrive());
await btn("Blocked destination").click();
await p.locator(".a2ui-error").waitFor();
await btn("Allowed destination").click();
await ready();
p.off("request", observe);
const outcome = await p.evaluate(() => ({ opens: window.opens, blocks: window.blocks, events: window.events }));
assert.deepEqual(requests, []);
assert.deepEqual(outcome.opens, ["https://allow.invalid/docs"]);
assert.deepEqual(outcome.events, []);
assert.deepEqual(outcome.blocks.map(i => [i.code, i.context]), ["media", "media", "media", "navigation"].map(c => ["URL_BLOCKED", c]));
assert.doesNotMatch(JSON.stringify(outcome.blocks), /SECRET|\/file|\/video|\/poster/);
save(dir + "/url-policy.json", JSON.stringify({ requests, ...outcome }, null, 2));

const cases = overflowCases().map(([name, components, dataModel]) => [
  name,
  { surfaceId: "fixture", catalogId: "https://botkins.app/a2ui/catalog/v1.json", components, dataModel },
]);
const folder = "test/fixtures/a2ui-recipes/";
for (const file of readdirSync(folder).filter((x) => x.endsWith(".json"))) {
  const recipe = JSON.parse(readFileSync(folder + file));
  for (const surface of applyA2uiMessages([], recipe.messages, { now: 1 }).surfaces.values())
    cases.push([file, surface]);
}
for (const path of globSync(["../recipes/**/*.recipe.json", "desktop/a2ui-recipes/*.recipe.json"])) {
  const recipe = JSON.parse(readFileSync(path));
  const ex = expandRecipeToA2uiMessages(recipe, recipe.sampleData, { surfaceId: "market" });
  if (!ex.messages) {
    throw Error(path + JSON.stringify(ex.error));
  }
  for (const surface of applyA2uiMessages([], ex.messages, { now: 1 }).surfaces.values())
    cases.push([(path.startsWith("desktop") ? "builtin-" : "market-") + recipe.id, surface]);
}
const actions = [];
for (const [name, surface] of cases.filter(([n]) => ["ApprovalCard", "Button", "CompareCards"].includes(n))) {
  await config(320, 568, "dark", 1.35);
  await mount({ surface, inChat: true });
  const row = { name };
  actions.push(row);
  const target = p
    .locator(
      name === "ApprovalCard"
        ? ".decision-actions button:first-child"
        : name === "CompareCards"
          ? ".a2ui-compare-card:first-child"
          : "main .a2ui-btn",
    )
    .first();
  if (name === "ApprovalCard")
    row.overlap = await p.evaluate(
      () =>
        document.querySelector(".decision-actions").getBoundingClientRect().top <
        document.querySelector(".decision-pages").getBoundingClientRect().bottom - 1,
    );
  await target.scrollIntoViewIfNeeded();
  await ready();
  row.hit = await target.evaluate(hit);
  await p.screenshot({ path: dir + "/" + name + "-target.png" });
  await target.click();
  await ready();
  Object.assign(
    row,
    await p.evaluate(() => ({
      events: window.events,
      patches: window.patches,
      selection: document.querySelector(".a2ui-compare-card")?.getAttribute("aria-checked"),
      body: document.body.innerText.slice(-85),
    })),
  );
  save(dir + "/actions.json", JSON.stringify(actions, null, 2));
}
const rows = [];
for (const [w, h, m, s] of [
  [520, 740, "light", 1],
  [320, 568, "dark", 1.35],
]) {
  await config(w, h, m, s);
  for (const [name, surface] of cases) {
    if (process.env.ONLY && !name.includes(process.env.ONLY)) continue;
    await mount({ surface, inChat: true });
    const dialog = await p.locator("dialog[open]").count();
    const area = p.locator(dialog ? "dialog[open]" : "main");
    const stats = await area.evaluate((el) => ({
      text: el.innerText.length,
      overflow: el.scrollWidth - el.clientWidth,
      buttons: [...el.querySelectorAll("button")].map((b) => [
        b.innerText.slice(0, 16),
        b.disabled,
        b.offsetWidth,
        b.offsetHeight,
      ]),
      tags: [...el.querySelectorAll(".a2ui-compare-card-top .a2ui-badge")].map((b) => {
        const r = b.getBoundingClientRect(),
          c = b.closest("button").getBoundingClientRect();
        return r.left >= c.left && r.right <= c.right && b.scrollWidth <= b.clientWidth + 1;
      }),
    }));
    rows.push({ name, w, dialog, components: surface.components.map((c) => c.component), ...stats });
    await p.screenshot({ path: dir + "/" + name.replace(/\W/g, "_") + "-" + w + ".png" });
  }
}
save(dir + "/catalog.json", JSON.stringify(rows, null, 2));
await browser.close();
assert.deepEqual(pageErrors,[]);
for (const r of results) {
  if (r.error || r.auto !== 1 || r.accepted.length !== 1) throw Error(JSON.stringify(r));
  if (
    r.hit &&
    (![r.hit, r.retryHit].every((t) => t.inView && t.center && t.corners && t.h >= 44) ||
      r.draft !== "true" ||
      r.focus !== "Composer")
  )
    throw Error(JSON.stringify(r));
  if (["short", "long"].includes(r.name) && r.receipt !== 1) throw Error("Missing Sent");
  if (r.name === "group" && r.events.at(-1).submissionId !== r.events.at(-2).submissionId)
    throw Error("Retry identity changed");
}
for (const r of rows) if (r.overflow > 1 || r.tags.includes(false) || !r.text) throw Error(JSON.stringify(r));
assert.ok(hist[0].show && !hist[0].actions && !hist[0].auto);
assert.deepEqual(hist[1].jumps, ["destination"]);
assert.equal(hist[2].actions, 1);
assert.equal(hist[3].disabled, true);
for (const a of actions) {
  assert.ok(!a.overlap && a.hit.center);
  if (a.name === "CompareCards") assert.equal(a.selection, "true");
  else assert.equal(a.events.length, 1);
}
