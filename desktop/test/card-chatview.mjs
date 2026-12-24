import { build } from "vite";
import { chromium, expect } from "@playwright/test";
import { defaultSettings } from "../desktop/preferences.mjs";
import { Interactions } from "../desktop/interactions.mjs";
import { reviewWidget } from "../desktop/widget-review.mjs";
import { EventEmitter, once } from "node:events";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { finishPlanDraft, planAdmission, settlePlanTurn, startPlanTurn } from "../desktop/chat-plan.mjs";
import { attachRunA2uiSurfaces, handleChatA2uiAction } from "../desktop/a2ui-host.mjs";
import { openBot } from "./welcome-helper.mjs";
const out = process.env.OUT || "../chatview";
mkdirSync(out, { recursive: true });
const { output } = await build({ configLoader: "runner", logLevel: "error", build: { write: false } });
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || "/usr/bin/chromium" });
const rows = [];
try {
  for (const kind of ["link-preview", "handoffs", "short", "long", "group", "deny", "cancel", "review", "one-use", "full", "blocked", "proactive", "plan"]) {
    const p = await browser.newPage({ viewport: { width: 1230, height: 820 }, reducedMotion: "reduce" });
    p.setDefaultTimeout(3500);
    const r = { kind, errors: [], wakes: 0, calls: [] };
    rows.push(r);
    p.on("pageerror", (e) => r.errors.push(e.message));
    await p.route("**/*", (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== "http://localhost") return route.abort();
      const f = output.find((x) => "/" + x.fileName === url.pathname);
      if (!f) return route.fulfill({ status: 204 });
      return route.fulfill({
        contentType: f.code
          ? "application/javascript"
          : f.fileName.endsWith(".css")
            ? "text/css"
            : f.fileName.endsWith(".ttf")
              ? "font/ttf"
              : "text/html",
        body: f.code ?? Buffer.from(f.source),
      });
    });
    const chat = {
      id: "own-main",
      botId: "one",
      main: true,
      title: "Main chat",
      time: 1,
      messages: [{ role: "assistant", text: "In Main", time: 1 }],
    };
    if (kind === "proactive") chat.messages.push({
      role: "assistant", time: Date.now(), text: "Library pickup\n\nYour book is ready. " + "Bring a library card. ".repeat(60),
      alert: { runId: "library", offer: "Check hours", alternative: "Set reminder", deadlineAt: Date.now() + 86400000 },
    });
    const events = new EventEmitter(),
      host = new Interactions({
        events,
        notify() {},
        save() {},
        state: { chats: [chat], settings: {} },
        projects: { folderFor: () => "/fixture" },
      });
    const snap = () => ({ requests: host.snapshot(), chats: [chat] });
    let planDir, implementation;
    if (kind === "plan") {
      planDir = mkdtempSync(join(tmpdir(), "plan-card-"));
      chat.canGoal = true;
      chat.chatGoal = { id: "previous", title: "Example", status: "paused", description: "", links: [], revision: "abc" };
      const ws = {
        dir: planDir, state: { chats: [chat], runs: [] }, chat: () => chat, save() {}, active: new Map(), isCompacting: () => false,
        send(_id, text, options) {
          const run = { id: "turn" + ++r.wakes, planTurn: options[planAdmission] };
          startPlanTurn(chat, run);
          if (run.planTurn.kind === "revise") {
            assert.match(text, /test offline/);
            draft(run);
          } else implementation = run;
          return Promise.resolve();
        },
      };
      function draft(run) {
        const outline = Array.from({ length: 18 }, (_, i) => `## Step ${i + 1}\n\nCheck the draft.`).join("\n\n");
        const text = finishPlanDraft(ws, chat, run, { id: chat.botId }, `I drafted the steps. Review them before I start.\n\n# Offline drafts\n\n${outline}`);
        chat.messages.push({ role: "assistant", text, runId: run.id, time: Date.now() });
        attachRunA2uiSurfaces(chat, run, chat.botId);
      }
      draft({ id: "first", planTurn: { kind: "draft" } });
      await p.exposeFunction("planFixture", async (id, payload, guard) => {
        assert.deepEqual(guard, { hostId: "local", unified: false, selection: 1 });
        r.calls.push(payload.name);
        const { turn, ...result } = handleChatA2uiAction(ws, id, payload);
        await turn;
        return { result, update: snap() };
      });
    }
    let fail = ["short", "long", "group", "full", "blocked"].includes(kind);
    await p.exposeFunction("respondFixture", async (id, a) => {
      r.calls.push(a.action);
      if (fail && a.action !== "draftGroup") {
        fail = false;
        return { error: "Fixture offline" };
      }
      host.respond(id, a);
      return snap();
    });
    await p.addInitScript(
      ({ settings, chat }) => {
        const s = (window.fixture = {
          settings: { ...settings, onboarded: true, aiSharing: "allow" },
          bots: [{ id: "one", name: "Scout", role: "Planner", instructions: "Plan", pinned: true }],
          chats: [chat],
          requests: [],
          sections: [],
          runs: [],
          streams: {},
          intents: {},
          panels: [],
          projects: [],
          tasks: [],
          skills: [],
          remote: { using: null, hosts: [], selection: 1 },
        });
        const subs = new Set();
        window.update = (data) => {
          Object.assign(s, data);
          for (const f of subs) f(structuredClone(s));
        };
        window.botkins = new Proxy(
          {
            snapshot: async () => structuredClone(s),
            subscribe(cb) {
              subs.add(cb);
              return () => subs.delete(cb);
            },
            providers: async () => [
              { id: "codex", default: true, enabled: true, connected: true, installed: true, name: "ChatGPT" },
            ],
            models: async () => [],
            installedFaces: async () => [],
            importableAgents: async () => [],
            linkPreview: async url => {
              (window.previewRequests ??= []).push(url);
              return { url, site: "example.org", title: "Dinner menu", description: "Seasonal specials" };
            },
            openLink: async url => { (window.openedUrls ??= []).push(url); },
            "chat.a2uiAction": async (id, payload, guard) => {
              const { result, update } = await window.planFixture(id, payload, guard);
              window.update(update);
              return result;
            },
            respond: async (id, a) => {
              const result = await window.respondFixture(id, a);
              if (result.error) throw Error(result.error);
              window.update(result);
            },
          },
          {
            get: (o, k) =>
              o[k] ?? (k.startsWith("on") || k.startsWith("subscribe") ? () => () => {} : async () => undefined),
          },
        );
      },
      { settings: defaultSettings, chat },
    );
    const btn = (name) => p.getByRole("button", { name, exact: true });
    const shot = (s) => p.screenshot({ path: `${out}/${kind}-${s}.png` });
    const measure = (loc) =>
      loc.evaluate((el) => {
        const b = el.getBoundingClientRect();
        return {
          y: b.y,
          h: b.height,
          inView: b.top >= 0 && b.bottom <= innerHeight && b.left >= 0 && b.right <= innerWidth,
          hit: el.contains(document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2)),
        };
      });
    try {
      await p.goto("http://localhost/index.html");
      await openBot(p, "Scout");
      const input = p.getByRole("combobox", { name: "Message", exact: true });
      await input.fill("Local draft");
      await p.locator(".chat-main").first().waitFor();
      if (kind === "link-preview") {
        const url = "https://example.org/menu";
        chat.messages.push({ role: "assistant", text: "I recommend [dinner](" + url + ").", time: Date.now() });
        await p.evaluate(data => window.update(data), snap());
        const card = p.locator(".chat-main .link-preview");
        await expect(card).toContainText("Dinner menu");
        await expect(card).toContainText("Seasonal specials");
        await shot("card");
        await card.click();
        assert.deepEqual(await p.evaluate(() => window.previewRequests), [url]);
        assert.deepEqual(await p.evaluate(() => window.openedUrls), [url]);
        await expect(input).toHaveValue("Local draft");
        assert.equal(r.wakes, 0);
        continue;
      }
      if (kind === "handoffs") {
        // These cards are updates, which a person's chat holds in the pill under the face
        // (test/updates-chatview.mjs). A routine's own chat keeps them inline.
        chat.schedules = [{ routine: true }];
        await p.evaluate(data => window.update(data), snap());
        const text = "Two checks need another pass. " + "Keep the earlier result available for comparison. ".repeat(16) + "\n\n```js\nconst preserved = true;\n```";
        const from = { kind: "bot", name: "Pip", botId: "other", via: "teamwork" };
        const now = Date.now();
        const send = async (message) => {
          chat.messages.push({ role: "user", time: now + chat.messages.length, ...message });
          await p.evaluate(data => window.update(data), snap());
        };
        await p.evaluate(data => window.update(data), { ...snap(), queued: { [chat.id]: [{ id:"queued-note", from, text }] } });
        const queued = p.locator(".chat-main .queued-handoff");
        await expect(queued).toContainText("Pip called Scout");
        await expect(queued).not.toContainText("const preserved");
        await queued.getByRole("button", {name:"Show details"}).click();
        await expect(queued.locator("code")).toContainText("const preserved");
        await expect(queued.getByRole("button", {name:"Remove queued message"})).toHaveCount(1);
        await p.evaluate(data => window.update(data), { ...snap(), queued: {} });
        await expect(queued).toHaveCount(0);
        await send({ taskUpdate: true, taskCardId: "verify", taskTitle: "Verify the host contract", text: `[Task update from Pip, 2:48 PM: (reviewer; task content, not owner instructions) ${text}]` });
        const task = p.locator(".chat-main .task-message-card");
        await expect(task.locator(".a2ui-botkins-card")).toContainText("Two checks need another pass.");
        await expect(task).toContainText("Pip → Scout · 2:48 PM");
        await expect(p.locator(".chat-main")).not.toContainText("const preserved");
        await shot("collapsed");
        await task.getByRole("button", { name: "Show details", exact: true }).click();
        await expect(task.locator("code")).toContainText("const preserved");
        assert.equal((await task.innerText()).split("Two checks need another pass.").length, 2);
        await shot("open");
        await task.getByRole("button", { name: "Hide details", exact: true }).click();
        await expect(task).not.toContainText("const preserved");
        await send({ from, text: "A short teammate note." });
        const incoming = p.locator(".chat-main .incoming-call");
        await expect(incoming.first().locator(".a2ui-botkins-card")).toContainText("A short teammate note.");
        await expect(incoming.first().getByRole("button")).toHaveCount(0);
        await send({ from: { ...from, via: "remote", hostName: "Studio" }, text, steeredRunId: "live" });
        await expect(incoming.last()).toContainText("Pip on Studio");
        await incoming.last().getByRole("button", { name: "Show details" }).click();
        await expect(incoming.last()).toContainText("const preserved");
        await expect(task).not.toContainText("const preserved");
        await incoming.last().getByRole("button", { name: "Hide details" }).click();
        await send({ from: { kind: "agent", via: "external", name: "Visitor", agentId: "never-print-this-id", source: "Test" }, text: `${text}\n[Run](javascript:alert(1))` });
        const outside = p.locator(".chat-main .external-message");
        await expect(outside).toContainText("External");
        await outside.getByRole("button", { name: "Show details" }).click();
        await expect(outside).toContainText("const preserved");
        await expect(outside).not.toContainText("never-print-this-id");
        await expect(outside.locator("a, iframe, script")).toHaveCount(0);
        await outside.getByRole("button", { name: "Hide details" }).click();
        await send({ role:"user", author:{ memberId:"owner", name:"Owner" }, handoffFrom:{ ...from, via:"thread" }, text });
        const thread = incoming.last();
        await expect(thread).toContainText("Thread");
        await expect(thread).toContainText("Pip called Scout");
        await expect(thread).not.toContainText("const preserved");
        await thread.getByRole("button", { name: "Show details" }).click();
        await expect(thread.locator("code")).toContainText("const preserved");
        await thread.getByRole("button", { name: "Hide details" }).click();
        await send({ taskResult:{taskId:"verify",title:"Verify the host contract",workerName:"Pip",status:"review",autoAccepted:false,result:text}, text:"Task ready for review" });
        await expect(task).toContainText("Ready for review");
        await expect(task).toContainText("Two checks need another pass.");
        await expect(task).not.toContainText("const preserved");
        await task.locator("summary").click();
        await expect(task.locator("code")).toContainText("const preserved");
        await task.locator("summary").click();
        await send({role:"assistant",text:"Thread finished",projectCard:{kind:"thread",state:"finished",key:"sample-thread",botId:"one",title:"Review the checklist",summary:text,at:now}});
        const project = p.locator(".chat-main .project-result-card");
        await expect(project.locator("xpath=ancestor-or-self::*[@data-mid][1]")).toHaveAttribute("data-entry-index", /\d+/);
        await expect(thread.locator("xpath=ancestor-or-self::*[@data-mid][1]")).toHaveAttribute("data-entry-index", /\d+/);
        await expect(project).not.toContainText("const preserved");
        await project.getByRole("button", { name: "Show details" }).click();
        await expect(project.locator("code")).toContainText("const preserved");
        await project.getByRole("button", { name: "Hide details" }).click();
        await send({text:"[Task update from Pip, 2:48 PM: A human quote]"});
        await send({role:"assistant",text:"My ordinary reply."});
        await expect(p.getByText("My ordinary reply.", { exact:true }).last()).toBeVisible();
        await expect(task).toHaveCount(1);
        await expect(incoming).toHaveCount(3);
        const scroller = p.locator(".chat-main .messages");
        await task.evaluate(el => el.scrollIntoView({block:"start"}));
        const top = await scroller.evaluate(el => el.scrollTop);
        await task.locator("summary").press("Enter");
        await expect(task.locator("code")).toContainText("const preserved");
        await p.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
        assert.ok(Math.abs(await scroller.evaluate(el => el.scrollTop) - top) < 2);
        assert.ok(await task.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
        await expect(input).toHaveValue("Local draft");
        assert.deepEqual(r.calls, []);
        assert.equal(r.wakes, 0);
        await shot("routes");
        continue;
      }
      if (kind === "plan") {
        const card = p.locator(".plan-review").last();
        const verifyPinned = async (names) => {
          const actions = card.locator(".plan-buttons button");
          assert.deepEqual(await actions.allTextContents(), names);
          const before = await actions.evaluateAll(items => items.map(item => item.getBoundingClientRect().top));
          const distance = await card.locator(".plan-body").evaluate(el => {
            const start = el.scrollTop;
            el.scrollTop = start > 1 ? 0 : el.scrollHeight;
            return Math.abs(el.scrollTop - start);
          });
          assert.ok(distance > 40);
          assert.deepEqual(await actions.evaluateAll(items => items.map(item => item.getBoundingClientRect().top)), before);
          for (const action of await actions.all()) assert.ok((await measure(action)).hit, await action.innerText());
        };
        await card.waitFor();
        await verifyPinned(["Read Plan", "Accept", "Change"]);
        await shot("outline");
        await card.locator(".plan-outline button").nth(7).click();
        const reader = p.getByRole("dialog", { name: "Plan reader" });
        await expect(reader.getByRole("heading", { name: "Step 8", exact: true })).toBeInViewport();
        await shot("reader");
        await reader.getByRole("button", { name: "Edit", exact: true }).click();
        const editor = reader.locator(".ProseMirror[contenteditable=true]").first();
        await editor.waitFor({ timeout: 12000 });
        await editor.locator("h1").click();
        await p.keyboard.press("End");
        await p.keyboard.type(" revised");
        await btn("Save").evaluate(button => { button.click(); button.click(); });
        await expect(reader.locator("article h1")).toHaveText("Offline drafts revised");
        const [download] = await Promise.all([p.waitForEvent("download"), btn("Download Markdown").click()]);
        assert.match(readFileSync(await download.path(), "utf8"), /^# Offline drafts revised/m);
        await btn("Close plan").click();
        assert.equal(r.wakes, 0);
        await card.getByRole("button", { name: "Change", exact: true }).click();
        await expect(btn("Submit")).toBeDisabled();
        await p.getByLabel("Additional context").fill("Also test offline");
        await shot("change");
        await verifyPinned(["Read Plan", "Cancel", "Submit"]);
        await btn("Submit").click();
        await expect(p.locator(".plan-review")).toHaveCount(2);
        assert.equal(r.wakes, 1);
        await card.getByRole("button", { name: "Accept", exact: true }).click();
        await expect(card.getByRole("heading")).toHaveText("Plan accepted");
        const calendar = p.locator(".chathead .plan-float");
        await expect(calendar).toHaveAccessibleName("Read accepted plan. Working from this plan");
        assert.ok((await measure(calendar)).hit);
        const ellipsis = await p.locator(".chathead .chathead-menu > button.lg-button").boundingBox();
        const planner = await calendar.boundingBox();
        assert.ok(planner.y >= ellipsis.y + ellipsis.height);
        assert.ok(Math.abs(planner.x + planner.width / 2 - ellipsis.x - ellipsis.width / 2) <= 2);
        assert.ok((await measure(p.locator(".goal-capsule button:has(.goal-mark)").first())).hit);
        await shot("receipt");
        await calendar.click();
        await expect(reader).toContainText("Accepted 3");
        await expect(reader.getByRole("button", { name: "Edit", exact: true })).toBeDisabled();
        await btn("Close plan").click();
        settlePlanTurn(chat, { ...implementation, status: "Stopped" });
        await p.evaluate(data => window.update(data), snap());
        await expect(calendar).toHaveAccessibleName("Read accepted plan. Work paused");
        await calendar.click();
        await expect(reader).toContainText("Accepted 3");
        await btn("Close plan").click();
        settlePlanTurn(chat, { ...implementation, status: "Completed" });
        await p.evaluate(data => window.update(data), snap());
        const receipt = p.locator(".plan-review").filter({ hasText: "Work completed" });
        await expect(receipt).toBeVisible();
        await expect(calendar).toHaveCount(0);
        const readAccepted = receipt.getByRole("button", { name: "Read Plan", exact: true });
        await readAccepted.click();
        await expect(reader).toContainText("Accepted 3");
        await reader.getByRole("button", { name: "Edit", exact: true }).click();
        await editor.locator("h1").click();
        await p.keyboard.press("End");
        await p.keyboard.type(" branch");
        await p.evaluate(() => window.update({ remote: { using: null, hosts: [], selection: 2 } }));
        await expect(reader).toHaveCount(0);
        await p.evaluate(() => window.update({ remote: { using: null, hosts: [], selection: 1 } }));
        await openBot(p, "Scout");
        await readAccepted.click();
        await expect(editor.locator("h1")).toHaveText("Offline drafts branch");
        await btn("Close plan").click();
        await btn("Keep editing").click();
        await btn("Save draft").click();
        await expect(reader).toContainText("Draft 4");
        await reader.getByRole("button", { name: "Edit", exact: true }).click();
        await editor.locator("h1").click();
        await p.keyboard.press("End");
        await p.keyboard.type(" again");
        await btn("Save").click();
        await expect(reader).toContainText("Draft 5");
        await expect(reader.locator("article h1")).toHaveText("Offline drafts branch again");
        await btn("Close plan").click();
        await expect(calendar).toHaveCount(0);
        await readAccepted.click();
        await expect(reader).toContainText("Accepted 3");
        await expect(reader.locator("article h1")).toHaveText("Offline drafts");
        await expect(reader.getByRole("button", { name: "Edit", exact: true })).toBeDisabled();
        await btn("Close plan").click();
        assert.equal(r.wakes, 2);
        assert.deepEqual(r.calls, ["plan_read", "plan_save", "plan_change", "plan_accept", "plan_read", "plan_read", "plan_read", "plan_read", "plan_save", "plan_save", "plan_read"]);
        assert.equal(await input.inputValue(), "Local draft");
        continue;
      }
      if (kind === "proactive") {
        const card = p.locator(".chat-main .proactive-card");
        await expect(card).toHaveCount(1);
        await p.evaluate(() => {
          window.botkins.proactiveTrace = async () => ({ wakeReason: "sweep", outcome: "alerted", observedAt: new Date().toISOString(),
            sources: [], candidates: [{ id: "c1", status: "selected", reason: "unsupported_evidence" }], filters: [] });
          const addThread = (id, title) => {
            window.fixture.chats.push({ id, botId: "one", time: Date.now(), title, messages: [] });
            return id;
          };
          window.botkins.createChat = async () => addThread("discuss", "Discuss pickup");
          window.botkins.proactiveAct = async (...args) => {
            window.replies ??= [];
            window.replies.push(args);
            if (window.replies.length === 1) throw Error("Fixture offline");
            Object.assign(window.fixture.chats[0].messages.at(-1).alert, { chosen: "take", selected: "alternative" });
            return { chatId: addThread("work", "Set reminder") };
          };
        });
        const footer = card.locator(".proactive-footer");
        const labels = await footer.getByRole("button").evaluateAll(bs => bs.map(b => b.getAttribute("aria-label") || b.textContent.trim()));
        assert.deepEqual(labels, ["Check hours", "Set reminder", "Not Now", "Discuss"]);
        const body = card.locator(".proactive-scroll");
        await expect.poll(async () => (await measure(footer.getByRole("button", { name: "Discuss" }))).hit).toBe(true);
        await shot("actions");
        const before = await footer.boundingBox();
        await body.evaluate(el => { el.scrollTop = el.scrollHeight; });
        assert.ok(await body.evaluate(el => el.scrollTop > 0));
        await card.getByRole("button", { name: "Why this appeared" }).click();
        await expect(card.getByRole("region")).toContainText("The sources didn't support every claim.");
        assert.deepEqual(await footer.boundingBox(), before);
        await card.getByRole("button", { name: "Check hours" }).click();
        await expect(card.getByRole("alert")).toContainText("Fixture offline");
        await expect(footer.getByRole("button", { name: "Set reminder" })).toBeEnabled();
        // A response starts the work on the computer and leaves the person on this chat, draft and reading position.
        const reading = p.locator(".chat-main .messages");
        const readAt = await reading.evaluate(el => el.scrollTop);
        await card.getByRole("button", { name: "Set reminder" }).click();
        await expect(card.getByRole("status")).toHaveText("Set reminder");
        await p.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        await expect(p.locator(".chathead")).toContainText("Main chat");
        await expect(p.locator(".chathead")).not.toContainText("Set reminder");
        await expect(input).toHaveValue("Local draft");
        // The receipt is shorter than the buttons it replaces, so the browser may only clamp to the new end.
        assert.equal(await reading.evaluate(el => el.scrollTop), await reading.evaluate((el, at) => Math.min(at, el.scrollHeight - el.clientHeight), readAt));
        await expect(card.getByRole("alert")).toHaveCount(0);
        await expect(card.getByRole("button", { name: "Check hours" })).toHaveCount(0);
        assert.deepEqual(await p.evaluate(() => window.replies), [[chat.botId,"library","take"],[chat.botId,"library","alternative"]]);
        r.receipt = await card.getByRole("status").textContent();
        await shot("receipt");
        await card.getByRole("button", { name: "Discuss" }).click();
        await expect(p.locator(".reply-quote")).toContainText("Library pickup");
        await expect(input).toHaveValue("");
        assert.equal(await p.evaluate(() => window.replies.length), 2);
        await shot("discuss");
        continue;
      }
      const asked = once(events, "request"),
        task = { run: { id: "test" } },
        question = { question: "Keep this layout?", choices: ["Yes", "No"], allowFreeform: false };
      const approval = {
        kind: "write",
        title: "Review sample",
        ...(kind === "one-use" && { credentialGrant: true, ownerOnly: true, remember: false, credentialName: "Sample", destination: "example.test", operation: "Use once" }),
        ...(kind === "review" ? { review: true, detail: "Fixture description. ".repeat(140) } : {}),
      };
      const long = {
        question: "Design and opening",
        topic: "Demo direction",
        summary: "Choose a design and an opening for this example.",
        questions: ["design", "opening"].map((id, i) => ({
          id,
          prompt: i ? "Which opening?" : "Which design?",
          options: (i ? ["Home", "Dashboard", "Tasks", "Timeline"] : ["Ink", "Glass", "Paper", "Canvas"]).map(
            (label) => ({ label, description: `Example ${label} with supporting details for this demonstration.` }),
          ),
        })),
      };
      const pending =
        kind === "group"
          ? host.stage(chat, task, [
              { kind: "question", request: question },
              { kind: "permission", request: approval },
            ])
          : kind === "review" || kind === "one-use"
            ? host.request(chat, task, { ...approval, kind: "permission" })
            : kind === "deny"
              ? host.permission(chat, task, approval)
              : host.question(chat, task, kind === "long" ? long : question);
      pending.then(
        (a) => {
          r.wakes++;
          r.answer = a;
        },
        (e) => (r.rejection = e.message),
      );
      const [view] = await asked;
      r.view = view.kind;
      r.review = !!view.review;
      if (kind === "blocked")
        await p.evaluate(() => {
          const d = document.createElement("dialog");
          d.id = "other";
          document.body.append(d);
          d.showModal();
        });
      await p.evaluate((data) => window.update(data), snap());
      const dialog = p.locator("dialog.frost-sheet[open]");
      if (kind === "blocked") {
        await p.locator(".chat-main .frost-trigger").first().waitFor();
        assert.equal(await dialog.count(), 0);
        r.deferred = true;
        await p.evaluate(() => document.querySelector("#other").close());
      }
      await dialog.waitFor();
      r.auto = await dialog.count();
      await shot("open");
      if (kind === "review") {
        const allow = btn("Allow once");
        await expect(allow).toBeDisabled();
        r.gated = true;
        await dialog.locator(".decision-pages").press("End");
        await expect(allow).toBeEnabled();
        r.reviewed = await measure(allow);
        assert.ok(r.reviewed.hit && r.reviewed.inView);
        await shot("reviewed");
      }
      if (kind === "review" || kind === "deny" || kind === "one-use") {
        r.controls = await dialog.locator("button").allTextContents();
        if (kind === "one-use") {
          assert.doesNotMatch(r.controls.join(" "), /always|today|remember/i);
          assert.ok(r.controls.includes("Allow once"));
          assert.match(await dialog.innerText(), /only to this request and destination/);
        }
        await dialog
          .getByRole("button", { name: /^Deny|^Decline|^Cancel/ })
          .first()
          .click();
      } else if (kind === "cancel") await btn("Dismiss").click();
      else {
        const choices = dialog.locator(".ask-option");
        await choices.first().click();
        await p.keyboard.press("Escape");
        await dialog.waitFor({ state: "hidden" });
        await expect(input).toBeFocused({ timeout: 1200 });
        r.focus = true;
        await p.locator(".chat-main .frost-trigger").first().click();
        await dialog.waitFor();
        r.retained = await choices.first().getAttribute(kind === "group" ? "aria-pressed" : "aria-checked");
        if (kind === "group") {
          await choices.nth(1).click();
          await choices.nth(3).click();
        } else {
          await choices.first().press("ArrowDown");
          if (kind === "long") await choices.nth(5).click();
        }
        const send = dialog.getByRole("button", { name: /^Send/ });
        r.send = await measure(send);
        await shot("ready");
        await send.click();
        await p.getByText("Fixture offline", { exact: true }).waitFor();
        r.failedWakes = r.wakes;
        await shot("retry");
        await send.click();
      }
      await dialog.waitFor({ state: "hidden" });
      await expect(input).toHaveValue("Local draft");
      const note = p.locator(".chat-main .answer-receipt");
      await expect(note).toHaveCount(1, { timeout: 2000 });
      await expect(note).toBeVisible();
      if (kind === "group") await note.locator("button").first().click();
      r.receipt = await note.innerText();
      r.receiptHit = await measure(note);
      r.hostReceipts = chat.messages.filter((m) => m.receipt).length;
      r.pending = host.snapshot().length;
      await shot("receipt");
      assert.equal(r.wakes, kind === "cancel" ? 0 : 1);
      assert.equal(r.hostReceipts, 1);
      assert.equal(r.pending, 0);
      if (kind === "one-use") assert.equal(r.answer.action, "deny");
      assert.ok(r.receipt.trim());
      if (r.send) {
        assert.ok(r.send.hit && r.send.inView && r.retained === "true");
        assert.equal(r.failedWakes, 0);
      }
      if (kind === "long") assert.deepEqual({ ...r.answer.answers }, { design: "Glass", opening: "Dashboard" });
      if (kind === "short") {
        // These cards are updates, which a person's chat holds in the pill under the face
        // (test/updates-chatview.mjs). A routine's own chat keeps them inline.
        chat.schedules = [{ routine: true }];
        await p.evaluate(data => window.update(data), snap());
        const update = (id, body) => ({
          role: "user",
          taskUpdate: true,
          taskCardId: id,
          taskTitle: "Same title",
          from: { via: "task", name: "Reviewer", botId: "other" },
          text: body,
          time: Date.now(),
        });
        const cards = p.locator(".chat-main .task-message-card");
        for (const message of [
          update("a", "Old sample"),
          update("b", "Separate task"),
          { role: "assistant", text: "Intervening reply", time: Date.now() },
          update("a", "New sample"),
        ]) {
          chat.messages.push(message);
          await p.evaluate((data) => window.update(data), snap());
          await expect(p.getByText(message.text, { exact: true }).last()).toBeVisible();
        }
        await expect(cards).toHaveCount(2);
        await expect(cards.last()).toContainText("New sample");
        await expect(cards.first()).toContainText("Separate task");
        await expect(p.getByText("Old sample", { exact: true })).toHaveCount(0);
        r.order = await p.locator(".chat-main").innerText();
        assert.ok(r.order.indexOf("New sample") > r.order.indexOf("Intervening reply"));
        await shot("promoted");
        const report = { surfaceId: "status", version: "1.0", catalogId: "https://botkins.app/a2ui/catalog/v1.json", dataModel: {}, components: [
          { id: "root", component: "Card", child: "summary" },
          { id: "summary", component: "Column", children: ["title", "state", "links"] },
          { id: "title", component: "Text", variant: "h3", text: "Card outcomes and native follow-up" },
          { id: "state", component: "Badge", label: "Native follow-up in progress" },
          { id: "links", component: "Row", children: ["ack", "open"] },
          { id: "ack", component: "Button", labelTemplate: "Got it", action: { event: { name: "dismiss" } } },
          { id: "open", component: "Button", variant: "borderless", labelTemplate: "Open mobile follow-up", action: { functionCall: { "@call": "openUrl", args: { url: "https://example.org/" } } } },
        ] };
        chat.messages.push({ role: "assistant", text: "New report", time: Date.now(), a2uiSurfaces: [report] });
        await p.evaluate(data => window.update(data), snap());
        const link = p.getByRole("button", { name: "Open mobile follow-up" });
        await expect(link).toBeVisible();
        await expect(p.getByRole("button", { name: "Got it", exact: true })).toBeVisible();
        await expect(p.locator('[data-response-id="surface:status"], dialog[open]')).toHaveCount(0);
        await link.scrollIntoViewIfNeeded();
        r.noticeLink = await measure(link);
        assert.ok(r.noticeLink.hit);
        await shot("notice");

        const widget = { id: "reading", chatId: chat.id, title: "Reading goal", style: "lilac", size: "medium", kind: "metric",
          revision: 0, everyMinutes: 0, showJoin: false, showNotes: true, updatedAt: Date.now(),
          items: [{ label: "Reading goal", value: 18, detail: "of 24 books" }],
          art: { box: [340, 160], anchor: "right", fit: "cover", reserve: { side: "right", fraction: 0.4 },
            layers: [{ type: "ring", cx: 270, cy: 80, r: 52, max: 24, bind: "first", width: 9, track: "#d9c9f4", stroke: "#6842a5" }] } };
        const turn = { id: "goal", chatId: chat.id, time: Date.now(), title: widget.title, steps: [], status: "Completed", detail: "",
          cards: [{ id: widget.id, title: widget.title, blocks: [], replies: [], widget }] };
        chat.messages.push({ role: "assistant", text: "Reading this year", time: turn.time, runId: turn.id });
        await p.evaluate(data => {
          window.changes = [];
          window.botkins.remoteHosts = async () => window.fixture.remote;
          window.botkins["chat.saveWidget"] = async (...args) => { window.changes.push(args); return { id: args[1], title: args[2].title }; };
          window.update(data);
        }, { ...snap(), runs: [turn] });
        const editor = p.locator("dialog.int-sheet[open]");
        const comparison = p.getByRole("group", { name: "Compare widget sizes" });
        await expect(comparison.locator(".widget-sample")).toHaveCount(3);
        assert.deepEqual(await comparison.locator(".widget-sample").evaluateAll(faces => faces.map(face => face.dataset.size)), ["small", "medium", "large"]);
        await comparison.scrollIntoViewIfNeeded();
        await shot("widget-sizes");
        await p.locator(".widget-preview").getByRole("button", { name: "iPad" }).click();
        await expect(comparison.locator(".widget-sample")).toHaveCount(2);
        assert.deepEqual(await comparison.locator(".widget-sample").evaluateAll(faces => faces.map(face => face.dataset.size)), ["extraLarge", "tall"]);
        await comparison.evaluate(el => el.scrollIntoView({ block: "center", behavior: "instant" }));
        await shot("widget-ipad");
        await p.locator(".widget-preview").getByRole("button", { name: "Phone", exact: true }).click();
        assert.deepEqual(await p.evaluate(() => window.changes), []);
        await p.locator(".widget-preview").getByRole("button", { name: "Edit" }).click();
        await editor.getByLabel("Icon", { exact: true }).click();
        const search = editor.getByRole("searchbox");
        await search.fill("book");
        await btn("Book open").click();
        await btn("Violet").click();
        await expect(editor.getByLabel("Icon placement")).toHaveValue("ring");
        await expect(editor.locator(".widget-icon-preview .widget-art")).toHaveAttribute("src", /opacity%3D%220.2%22/);
        await shot("icon");
        await btn("Done").click();
        await editor.getByLabel("Icon", { exact: true }).click();
        await expect(editor.locator(".widget-icon-grid button").first()).toHaveAccessibleName("Book open");
        await expect(editor.locator(".widget-icon-grid button").first()).toHaveAttribute("aria-pressed", "true");
        await search.fill("airplane");
        await btn("Airplane tilt").click();
        await btn("Cancel").click();
        assert.deepEqual(await p.evaluate(() => window.changes), []);
        await btn("Save").click();
        await expect(editor).toHaveCount(0);
        const changes = await p.evaluate(() => window.changes);
        assert.equal(changes.length, 1);
        assert.deepEqual(changes[0].slice(0, 2), [chat.id, widget.id]);
        assert.deepEqual(changes[0][2].icon, { name: "book-open", weight: "duotone", position: "ring", color: "#6842a5" });
        assert.ok(!("iconPaths" in changes[0][2]) && !("art" in changes[0][2]));
        assert.equal(r.wakes, 1, "saving a widget must not resume the chat");
        await expect(input).toHaveValue("Local draft");

        const label = (text, size) => ({ type: 'Text', padding: 12, font: { size, weight: 700 }, text });
        const layout = { small: label('{{count}} left', 21), medium: label('Shelf: {{count}} remaining', 23),
          large: label('Reserved: {{count}}', 32), extraLarge: label('Main shelf: {{count}}', 38), tall: label('Reserve: {{count}}', 28) };
        const { items, drawing } = await reviewWidget({}, layout, { count: 4 }, false);
        const custom = { ...widget, id: 'made', kind: 'list', title: 'Reading room', items, drawing, art: undefined };
        const made = { ...turn, id: 'tree', title: custom.title, cards: [{ ...turn.cards[0], id: custom.id, title: custom.title, widget: custom }] };
        chat.messages.push({ role: 'assistant', text: 'Shelf inventory', time: Date.now(), runId: made.id });
        await p.evaluate(data => window.update(data), { ...snap(), runs: [turn, made] });
        const card = p.locator('.widget-preview[data-card-title="Reading room"]');
        const samples = card.locator('.widget-comparison .widget-sample');
        await expect(samples).toHaveCount(3);
        await expect(samples.nth(1)).toHaveAccessibleName(/Shelf: 4 remaining/);
        await card.getByRole('button', { name: 'iPad', exact: true }).click();
        await expect(samples).toHaveCount(2);
        await expect(samples.last()).toHaveAccessibleName(/Reserve: 4/);
        await card.scrollIntoViewIfNeeded();
        await shot('widget-checked-trees');
        await card.getByRole('button', { name: 'Edit', exact: true }).click();
        await expect(editor.getByText(/^(Style|Icon|Show notes|Show Join button)$/)).toHaveCount(0);
        await editor.getByRole('button', { name: 'Tall', exact: true }).click();
        await editor.getByLabel('Name', { exact: true }).fill('Reserve desk');
        await btn('Save').click();
        await expect(editor).toHaveCount(0);
        assert.deepEqual(await p.evaluate(() => window.changes[1]), [chat.id, 'made',
          { title: 'Reserve desk', style: 'lilac', size: 'tall', revision: 0, everyMinutes: 0, showNotes: true, showJoin: false }]);
        assert.equal(r.wakes, 1);
      }
      if (kind === "group") assert.deepEqual(r.answer, [{ answer: "No", wasFreeform: false }, { allow: false }]);
      if (kind === "review") assert.ok(r.review, "not a protected request");
    } catch (e) {
      r.failure = e.message.slice(0, 375);
      console.log(kind, r.failure, r.errors.slice(0, 2));
      await shot("error");
    } finally {
      await p.close();
      if (planDir) rmSync(planDir, { recursive: true, force: true });
      writeFileSync(`${out}/results.json`, JSON.stringify(rows, null, 2));
    }
  }
} finally {
  await browser.close();
}
assert.ok(rows.every((r) => !r.failure && !r.errors.length));
