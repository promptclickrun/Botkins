import { build } from "vite";
import { chromium, expect } from "@playwright/test";
import { defaultSettings } from "../desktop/preferences.mjs";
import { Interactions } from "../desktop/interactions.mjs";
import { withInboxActions } from "../desktop/inbox-actions.mjs";
import { EventEmitter, once } from "node:events";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const out = process.env.OUT || fileURLToPath(new URL("../alt-proof", import.meta.url));
mkdirSync(out, { recursive: true });

const browserKitPlugin = {
  name: "browser-kit",
  enforce: "pre",
  transform(code, id) {
    if (id.includes("virtual:botkins-kit")) return code.replaceAll("typeof module", "typeof undefined");
  },
};

const { output: appOutput } = await build({
  configLoader: "runner",
  logLevel: "error",
  build: { write: false },
});

const { output: harnessOutput } = await build({
  configLoader: "runner",
  logLevel: "error",
  plugins: [browserKitPlugin],
  build: {
    write: false,
    rollupOptions: {
      input: "test/alt-launchers.jsx",
      output: { inlineDynamicImports: true },
    },
  },
});

const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || process.env.CHROME_PATH || "/usr/bin/chromium",
});

const rows = [];
const saveResults = () => writeFileSync(`${out}/results.json`, JSON.stringify(rows, null, 2));

const measure = (loc) =>
  loc.evaluate((el) => {
    const b = el.getBoundingClientRect();
    const cx = b.x + b.width / 2;
    const cy = b.y + b.height / 2;
    const top = document.elementFromPoint(cx, cy);
    return {
      x: Math.round(b.x),
      y: Math.round(b.y),
      w: Math.round(b.width),
      h: Math.round(b.height),
      overflow: Math.round(el.scrollWidth - el.clientWidth),
      inView: b.top >= -1 && b.bottom <= innerHeight + 1 && b.left >= -1 && b.right <= innerWidth + 1,
      hit: !!top && (el === top || el.contains(top)),
    };
  });

const checkDialog = async (p, r) => {
  const d = p.locator("dialog.frost-sheet[open]");
  await d.waitFor();
  const box = await measure(d);
  const closeBtn = await measure(d.locator("button.frost-close"));
  const closeOverlap = await d.evaluate((el) => {
    const close = el.querySelector("button.frost-close");
    if (!close) return null;
    const cb = close.getBoundingClientRect();
    const hits = [];
    for (const h of el.querySelectorAll("h1, h2, h3, .a2ui-text.h3")) {
      const hb = h.getBoundingClientRect();
      if (hb.width === 0 || hb.height === 0) continue;
      const overlapX = Math.min(hb.right, cb.right) - Math.max(hb.left, cb.left);
      const overlapY = Math.min(hb.bottom, cb.bottom) - Math.max(hb.top, cb.top);
      if (overlapX > 0 && overlapY > 0) {
        hits.push({ tag: h.tagName, text: h.textContent?.slice(0, 60), overlapX: Math.round(overlapX), overlapY: Math.round(overlapY) });
      }
    }
    return hits.length ? hits : null;
  });
  if (r && closeOverlap) {
    r.closeOverlap = closeOverlap;
    r.defects = r.defects ?? [];
    r.defects.push(`${r.host}: heading overlaps button.frost-close inside dialog.frost-sheet (${JSON.stringify(closeOverlap)})`);
  }
  return { dialog: box, closeBtn, closeOverlap };
};

const contentTypeFor = (f) =>
  f.code
    ? "application/javascript"
    : f.fileName.endsWith(".css")
      ? "text/css"
      : f.fileName.endsWith(".ttf")
        ? "font/ttf"
        : f.fileName.endsWith(".woff2")
          ? "font/woff2"
          : f.fileName.endsWith(".svg")
            ? "image/svg+xml"
            : "text/html";

function makeBaseChat(id = "own-main", extra = {}) {
  return {
    id,
    botId: "one",
    main: id === "own-main",
    title: id === "own-main" ? "Main chat" : "Thread chat",
    time: Date.now(),
    messages: [{ role: "assistant", text: "Ready to help.", time: Date.now() }],
    ...extra,
  };
}

function makeBot(id = "one", name = "Scout") {
  return { id, name, role: "Planner", instructions: "Plan", pinned: true };
}

function makeQuestionSpec() {
  return { question: "Keep this layout?", choices: ["Yes", "No"], allowFreeform: false };
}

function makeReviewApprovalSpec() {
  return {
    kind: "write",
    title: "Review full script",
    review: true,
    detail: "Fixture line for protected approval review. ".repeat(140),
  };
}

function makePermissionSpec(title = "Preview fixture?") {
  return { kind: "write", title };
}

function makeWorkflowFixture(now) {
  const wf = {
    id: "wf-1",
    name: "Release Gate",
    description: "Wait for owner sign-off before shipping.",
    enabled: true,
    updatedAt: now,
    nodes: [
      { id: "n1", kind: "trigger", triggerKind: "manual", label: "Manual trigger", position: { x: 40, y: 80 }, config: {} },
      { id: "n2", kind: "approval", label: "Approve release push", position: { x: 260, y: 80 }, config: { message: "Confirm canary checks passed." } },
    ],
    edges: [{ id: "e1", from: "n1", to: "n2" }],
  };
  const run = {
    id: "wfrun-1",
    workflowId: "wf-1",
    workflowName: "Release Gate",
    status: "waiting_approval",
    startedAt: now - 15000,
    steps: [
      { nodeId: "n1", label: "Manual trigger", kind: "trigger", status: "completed", startedAt: now - 15000, finishedAt: now - 14000 },
      { nodeId: "n2", label: "Approve release push", kind: "approval", status: "waiting_approval", startedAt: now - 14000 },
    ],
    pendingApproval: {
      nodeId: "n2",
      label: "Approve release push",
      message: "Confirm canary checks passed before promoting to production.",
      requestedAt: now - 14000,
    },
  };
  return { wf, run };
}

async function createFullAppSession({
  id,
  hostName,
  startScreen = "inbox",
  mainChatReject = false,
  initialState = {},
  viewport = { width: 1230, height: 820 },
  handlers = {},
}) {
  const now = Date.now();
  const p = await browser.newPage({ viewport, reducedMotion: "reduce" });
  p.setDefaultTimeout(4500);
  const r = { id, host: hostName, mode: "full-app", errors: [], calls: [], wakes: 0, screenshots: [] };
  rows.push(r);
  p.on("pageerror", (e) => r.errors.push(e.message));

  await p.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== "http://localhost") return route.abort();
    const f = appOutput.find((x) => "/" + x.fileName === url.pathname);
    if (!f) return route.fulfill({ status: 204 });
    return route.fulfill({ contentType: contentTypeFor(f), body: f.code ?? Buffer.from(f.source) });
  });

  const chats = initialState.chats ?? [makeBaseChat()];
  const events = new EventEmitter();
  const interactions = new Interactions({
    events,
    notify() {},
    save() {},
    state: { chats, settings: {} },
    projects: { folderFor: () => "/fixture" },
  });

  const state = {
    settings: { ...defaultSettings, onboarded: true, ...(initialState.settings ?? {}) },
    bots: initialState.bots ?? [makeBot()],
    chats,
    requests: initialState.requests ?? [],
    sections: [],
    runs: initialState.runs ?? [],
    streams: {},
    intents: {},
    panels: initialState.panels ?? [],
    projects: initialState.projects ?? [],
    tasks: initialState.tasks ?? [],
    skills: [],
    workflows: initialState.workflows ?? [],
    workflowRuns: initialState.workflowRuns ?? [],
    childWork: initialState.childWork,
    remote: { using: null, hosts: [], selection: 1 },
    ...initialState,
    chats,
    settings: { ...defaultSettings, onboarded: true, ...(initialState.settings ?? {}) },
  };

  const syncRequests = () => {
    const live = interactions.snapshot();
    const extra = state._extraRequests ?? [];
    state.requests = [...live, ...extra];
    return state;
  };

  let failNextRespond = false;
  const setFailNextRespond = (v) => {
    failNextRespond = v;
  };

  await p.exposeFunction("fixtureCall", async (method, args) => {
    r.calls.push({ method, args });
    if (method === "respond") {
      const [reqId, payload] = args;
      if (failNextRespond && payload?.action !== "draftGroup") {
        failNextRespond = false;
        return { error: "Fixture offline" };
      }
      if (handlers.respond) {
        const custom = await handlers.respond(reqId, payload, state, interactions);
        if (custom !== undefined) return custom;
      }
      interactions.respond(reqId, payload);
      return { state: syncRequests() };
    }
    if (handlers[method]) {
      return await handlers[method](args, state, interactions);
    }
    return { result: undefined };
  });

  await p.addInitScript(
    ({ initial, startScreen, mainChatReject }) => {
      if (window !== window.top) return;
      if (startScreen) localStorage.setItem("botkins.startScreen.v1", startScreen);
      const s = (window.fixture = structuredClone(initial));
      const subs = new Set();
      window.update = (data) => {
        Object.assign(s, structuredClone(data));
        for (const f of subs) f(structuredClone(s));
      };
      const invoke = async (method, ...args) => {
        const res = await window.fixtureCall(method, args);
        if (res?.error) throw Error(res.error);
        if (res?.state) window.update(res.state);
        return res?.result;
      };
      window.botkins = new Proxy(
        {
          snapshot: async () => structuredClone(s),
          subscribe(cb) {
            subs.add(cb);
            return () => subs.delete(cb);
          },
          inboxTodos: async () => ({ bots: [], items: [], assignment: "ready", reminders: true }),
          providers: async () => [
            { id: "codex", default: true, enabled: true, connected: true, installed: true, name: "ChatGPT" },
          ],
          models: async () => [],
          installedFaces: async () => [],
          importableAgents: async () => [],
          externalAgentsOverview: async () => ({ principals: [] }),
          mainChat: async (botId) => {
            if (mainChatReject) throw Error("stay-on-home");
            return s.chats.find((c) => c.botId === botId && c.main)?.id ?? s.chats[0]?.id;
          },
          respond: (id, a) => invoke("respond", id, a),
          reviewTask: (id, decision, note) => invoke("reviewTask", id, decision, note),
          taskStageGate: (id, decision, note) => invoke("taskStageGate", id, decision, note),
          moveTask: (id, status, opts) => invoke("moveTask", id, status, opts),
          workflowRespondApproval: (runId, nodeId, decision, note) =>
            invoke("workflowRespondApproval", runId, nodeId, decision, note),
          childWorkDetail: (chatId, workerId) => invoke("childWorkDetail", chatId, workerId),
          taskNotes: async () => [],
          "composio.cardOpen": (chatId, cardId) => invoke("composio.cardOpen", chatId, cardId),
          "composio.cardCheck": (chatId, cardId) => invoke("composio.cardCheck", chatId, cardId),
          "composio.cardDismiss": (chatId, cardId) => invoke("composio.cardDismiss", chatId, cardId),
          "chat.cardAction": (chatId, cardId, action) => invoke("chat.cardAction", chatId, cardId, action),
          openLink: (url) => invoke("openLink", url),
        },
        {
          get: (o, k) =>
            o[k] ?? (k.startsWith("on") || k.startsWith("subscribe") ? () => () => {} : async () => undefined),
        },
      );
    },
    { initial: state, startScreen, mainChatReject },
  );

  const shot = async (suffix) => {
    const file = `${id}-${suffix}.png`;
    await p.screenshot({ path: `${out}/${file}` });
    r.screenshots.push(file);
  };

  const pushState = async () => {
    syncRequests();
    await p.evaluate((data) => window.update(data), state);
  };

  const askQuestion = async (chat = chats[0], spec = makeQuestionSpec()) => {
    const asked = once(events, "request");
    const pending = interactions.question(chat, { run: { id: "run-" + Math.random().toString(36).slice(2) } }, spec);
    pending.then(
      (a) => {
        r.wakes++;
        r.answer = a;
      },
      (e) => {
        r.rejection = e.message;
      },
    );
    const [view] = await asked;
    return { view, pending };
  };

  const askPermission = async (chat = chats[0], spec = makePermissionSpec()) => {
    const asked = once(events, "request");
    const pending = interactions.permission(chat, { run: { id: "run-" + Math.random().toString(36).slice(2) } }, spec);
    pending.then(
      (a) => {
        r.wakes++;
        r.answer = a;
      },
      (e) => {
        r.rejection = e.message;
      },
    );
    const [view] = await asked;
    return { view, pending };
  };

  const askReview = async (chat = chats[0], spec = makeReviewApprovalSpec()) => {
    const asked = once(events, "request");
    const pending = interactions.request(chat, { run: { id: "run-" + Math.random().toString(36).slice(2) } }, {
      ...spec,
      kind: "permission",
    });
    pending.then(
      (a) => {
        r.wakes++;
        r.answer = a;
      },
      (e) => {
        r.rejection = e.message;
      },
    );
    const [view] = await asked;
    return { view, pending };
  };

  const askGroup = async (chat = chats[0]) => {
    const asked = once(events, "request");
    const pending = interactions.stage(
      chat,
      { run: { id: "run-" + Math.random().toString(36).slice(2) } },
      [
        { kind: "question", request: makeQuestionSpec() },
        { kind: "permission", request: makePermissionSpec() },
      ],
    );
    pending.then(
      (a) => {
        r.wakes++;
        r.answer = a;
      },
      (e) => {
        r.rejection = e.message;
      },
    );
    const [view] = await asked;
    return { view, pending };
  };

  return {
    p,
    r,
    state,
    chats,
    interactions,
    now,
    shot,
    pushState,
    setFailNextRespond,
    askQuestion,
    askPermission,
    askReview,
    askGroup,
  };
}

const runCase = async (sessionFactory, body) => {
  const s = await sessionFactory();
  try {
    await body(s);
  } catch (e) {
    s.r.failure = (e instanceof Error ? e.message : String(e)).slice(0, 420);
    console.error("FAIL", s.r.id, s.r.failure, s.r.errors.slice(0, 2));
    try {
      await s.shot("error");
    } catch {}
  } finally {
    await s.p.close();
    saveResults();
  }
};

try {
  // 1. WorkBar (WorkNeeds on Projects page) - Question: launcher, Escape focus, draft retention, offline retry, receipt
  await runCase(
    () =>
      createFullAppSession({
        id: "workbar-projects-question",
        hostName: "WorkBar.tsx (WorkNeeds on Projects)",
        initialState: {
          projects: [{ id: "p1", name: "Atlas", description: "Core app", todos: [], color: "blue" }],
        },
      }),
    async ({ p, r, chats, interactions, shot, pushState, setFailNextRespond, askQuestion }) => {
      await askQuestion(chats[0]);
      await p.goto("http://localhost/index.html");
      await pushState();
      await p.getByRole("button", { name: "Projects", exact: true }).click();
      const launcher = p.locator(".work-needs-row > .frost-launcher").first();
      await launcher.waitFor();
      assert.equal(await p.locator("dialog.frost-sheet[open]").count(), 0);
      r.launcher = await measure(launcher);
      assert.ok(r.launcher.hit && r.launcher.inView && r.launcher.overflow <= 1);
      await shot("launcher");

      const trigger = launcher.locator("button.frost-trigger");
      r.trigger = await measure(trigger);
      assert.ok(r.trigger.hit && r.trigger.h >= 44);
      await trigger.click();

      const dInfo = await checkDialog(p, r);
      r.dialog = dInfo.dialog;
      assert.ok(r.dialog.inView && r.dialog.overflow <= 1 && dInfo.closeBtn.hit);
      await shot("open");

      const dialog = p.locator("dialog.frost-sheet[open]");
      const choices = dialog.locator(".ask-option");
      await choices.first().click();
      await p.keyboard.press("Escape");
      await dialog.waitFor({ state: "hidden" });
      await expect(trigger).toBeFocused({ timeout: 1500 });
      r.escapeFocusReturned = true;

      await trigger.click();
      await dialog.waitFor();
      r.retained = await choices.first().getAttribute("aria-checked");
      assert.equal(r.retained, "true");
      await choices.first().press("ArrowDown");

      const send = dialog.getByRole("button", { name: /^Send/ });
      r.action = await measure(send);
      assert.ok(r.action.hit && r.action.inView && r.action.h >= 44);
      setFailNextRespond(true);
      await send.click();
      await p.getByText("Fixture offline", { exact: true }).waitFor();
      assert.equal(r.wakes, 0);
      r.retryFailedWakes = r.wakes;
      await shot("retry");

      await send.click();
      await dialog.waitFor({ state: "hidden" });
      await expect(launcher).toHaveCount(0);
      r.hostReceipts = chats[0].messages.filter((m) => m.receipt).length;
      r.pending = interactions.snapshot().length;
      assert.equal(r.wakes, 1);
      assert.equal(r.answer.answer, "No");
      assert.equal(r.hostReceipts, 1);
      assert.equal(r.pending, 0);
      r.cleared = true;
      await shot("done");
    },
  );

  // 2. WorkBar (WorkNeeds on Projects) - Group request + Scroll-gated Review approval
  await runCase(
    () =>
      createFullAppSession({
        id: "workbar-group-review",
        hostName: "WorkBar.tsx (WorkNeeds group + scroll-gated review)",
        initialState: {
          projects: [{ id: "p1", name: "Atlas", description: "Core app", todos: [], color: "blue" }],
        },
      }),
    async ({ p, r, chats, interactions, shot, pushState, setFailNextRespond, askGroup, askReview }) => {
      await askGroup(chats[0]);
      await p.goto("http://localhost/index.html");
      await pushState();
      await p.getByRole("button", { name: "Projects", exact: true }).click();
      const launcher = p.locator(".work-needs-row > .frost-launcher").first();
      await launcher.waitFor();
      await launcher.locator("button.frost-trigger").click();
      const dialog = p.locator("dialog.frost-sheet[open]");
      await dialog.waitFor();
      await shot("group-open");

      const choices = dialog.locator(".ask-option");
      await choices.first().click();
      await p.keyboard.press("Escape");
      await dialog.waitFor({ state: "hidden" });
      await launcher.locator("button.frost-trigger").click();
      await dialog.waitFor();
      r.groupRetained = await choices.first().getAttribute("aria-pressed");
      assert.equal(r.groupRetained, "true");
      await choices.nth(1).click();
      await choices.nth(3).click();
      const send = dialog.getByRole("button", { name: "Send", exact: true });
      setFailNextRespond(true);
      await send.click();
      await p.getByText("Fixture offline", { exact: true }).waitFor();
      await send.click();
      await dialog.waitFor({ state: "hidden" });
      assert.equal(r.wakes, 1);
      assert.deepEqual(r.answer, [{ answer: "No", wasFreeform: false }, { allow: false }]);

      // Now stage a scroll-gated protected approval in WorkNeeds
      await askReview(chats[0]);
      await pushState();
      await launcher.waitFor();
      await launcher.locator("button.frost-trigger").click();
      await dialog.waitFor();
      const allow = dialog.getByRole("button", { name: "Allow once", exact: true });
      await expect(allow).toBeDisabled();
      r.reviewGated = true;
      await shot("review-gated");

      await dialog.locator(".decision-pages").press("End");
      await expect(allow).toBeEnabled();
      r.reviewAllowHit = await measure(allow);
      assert.ok(r.reviewAllowHit.hit && r.reviewAllowHit.inView);
      await shot("review-unlocked");

      await allow.click();
      await dialog.waitFor({ state: "hidden" });
      await expect(launcher).toHaveCount(0);
      assert.equal(r.wakes, 2);
      assert.equal(interactions.snapshot().length, 0);
      r.cleared = true;
    },
  );

  // 3. WorkBar (WorkNeeds on Routines page) - TaskReviewCard (keepDraft + Request changes + fail/retry)
  await runCase(
    () => {
      const now = Date.now();
      let failReview = true;
      return createFullAppSession({
        id: "workbar-routines-review",
        hostName: "WorkBar.tsx + TaskReview.tsx (WorkNeeds on Routines)",
        initialState: {
          tasks: [
            {
              id: "t-rev-1",
              title: "Ship telemetry cleanup",
              body: "Prune dead counters",
              status: "review",
              priority: "normal",
              botId: "one",
              assignee: { kind: "bot", id: "one" },
              reviewers: [{ kind: "person", id: "owner" }],
              reviewRule: "all",
              result: "Removed 14 obsolete counters and verified unit tests.",
              createdAt: now - 5000,
              updatedAt: now - 1000,
            },
          ],
        },
        handlers: {
          reviewTask: async ([taskId, decision, note], state) => {
            if (failReview) {
              failReview = false;
              return { error: "Fixture offline" };
            }
            const t = state.tasks.find((x) => x.id === taskId);
            if (t) {
              t.status = decision === "approved" ? "done" : "ready";
              t.updatedAt = Date.now();
            }
            return { state, result: { taskId, decision, note } };
          },
        },
      });
    },
    async ({ p, r, shot }) => {
      await p.goto("http://localhost/index.html");
      await p.getByRole("button", { name: "Work", exact: true }).click();
      const launcher = p.locator(".work-needs-row > .frost-launcher").first();
      await launcher.waitFor();
      assert.equal(await p.locator("dialog.frost-sheet[open]").count(), 0);
      r.launcher = await measure(launcher);
      assert.ok(r.launcher.hit && r.launcher.inView && r.launcher.overflow <= 1);
      await shot("launcher");

      const trigger = launcher.locator("button.frost-trigger");
      await trigger.click();
      const dialog = p.locator("dialog.frost-sheet[open]");
      r.dialog = (await checkDialog(p, r)).dialog;
      await dialog.getByRole("button", { name: "Request changes", exact: true }).click();
      const sendBack = dialog.getByRole("button", { name: "Send back", exact: true });
      await expect(sendBack).toBeDisabled();
      const ta = dialog.locator("textarea");
      await ta.fill("Keep the latency histogram metric.");
      await shot("open");

      // Escape closes sheet; TaskReviewCard uses keepDraft so textarea draft must survive!
      await p.keyboard.press("Escape");
      await dialog.waitFor({ state: "hidden" });
      await trigger.click();
      await dialog.waitFor();
      await expect(ta).toHaveValue("Keep the latency histogram metric.");
      r.retained = "true";

      r.action = await measure(sendBack);
      assert.ok(r.action.hit && r.action.inView && r.action.h >= 44);
      await sendBack.click();
      // First call fails and surfaces via app error banner; button recovers so retry works
      await p.getByText(/Fixture offline/).waitFor();
      await expect(sendBack).toBeEnabled();
      await sendBack.click();
      await dialog.waitFor({ state: "hidden" });
      await expect(launcher).toHaveCount(0);
      const reviewCalls = r.calls.filter((c) => c.method === "reviewTask");
      assert.equal(reviewCalls.length, 2);
      assert.deepEqual(reviewCalls[1].args, ["t-rev-1", "changes_requested", "Keep the latency histogram metric."]);
      r.cleared = true;
      await shot("done");
    },
  );

  // 4. Pages.tsx (HomePage "Needs you" RequestPanel + Open chat)
  await runCase(
    () =>
      createFullAppSession({
        id: "pages-home",
        hostName: "Pages.tsx (HomePage Needs you)",
        startScreen: "carousel",
        mainChatReject: true,
      }),
    async ({ p, r, chats, interactions, shot, pushState, setFailNextRespond, askQuestion, askPermission }) => {
      await askQuestion(chats[0]);
      await askPermission(chats[0], makePermissionSpec("Allow local cache check?"));
      await p.goto("http://localhost/index.html");
      await pushState();
      const home = p.locator(".home-page");
      await home.waitFor();
      const rowsLoc = home.locator(".need-row");
      await expect(rowsLoc).toHaveCount(2);
      const launcher = rowsLoc.first().locator("> .frost-launcher");
      r.launcher = await measure(launcher);
      assert.ok(r.launcher.hit && r.launcher.inView && r.launcher.overflow <= 1);
      assert.equal(await p.locator("dialog.frost-sheet[open]").count(), 0);
      await shot("launcher");

      // Answer the question row
      const qRow = rowsLoc.filter({ hasText: "Keep this layout?" });
      const trigger = qRow.locator("button.frost-trigger");
      await trigger.click();
      const dialog = p.locator("dialog.frost-sheet[open]");
      r.dialog = (await checkDialog(p, r)).dialog;
      await shot("open");

      const choices = dialog.locator(".ask-option");
      await choices.first().click();
      await p.keyboard.press("Escape");
      await dialog.waitFor({ state: "hidden" });
      await expect(trigger).toBeFocused({ timeout: 1500 });
      r.escapeFocusReturned = true;

      await trigger.click();
      await dialog.waitFor();
      r.retained = await choices.first().getAttribute("aria-checked");
      assert.equal(r.retained, "true");
      const send = dialog.getByRole("button", { name: /^Send/ });
      r.action = await measure(send);
      assert.ok(r.action.hit && r.action.inView && r.action.h >= 44);

      setFailNextRespond(true);
      await send.click();
      await p.getByText("Fixture offline", { exact: true }).waitFor();
      assert.equal(r.wakes, 0);
      await send.click();
      await dialog.waitFor({ state: "hidden" });
      await expect(rowsLoc).toHaveCount(1);
      assert.equal(r.wakes, 1);

      // Verify Open chat on remaining request navigates into chat
      await rowsLoc.first().getByRole("button", { name: "Open chat", exact: true }).click();
      await p.locator(".chat-main").first().waitFor();
      r.openedChat = true;
      assert.equal(interactions.snapshot().length, 1);
      await shot("done");
    },
  );

  // 5. WorkerChat.tsx (a worker as a chat of its own)
  await runCase(
    () => {
      const now = Date.now();
      const chat = makeBaseChat("thread-1", { main: false, title: "Refactor queue" });
      return createFullAppSession({
        id: "childwork-thread",
        hostName: "WorkerChat.tsx",
        initialState: {
          chats: [chat],
          childWork: [],
        },
        handlers: {
          childWorkDetail: async ([chatId, workerId], state) => {
            const row = (state.childWork ?? []).find((w) => w.chatId === chatId && w.id === workerId);
            return {
              result: row
                ? {
                    ...row,
                    prompt: "Audit secondary launchers and report findings.",
                    log: [
                      {
                        id: "step-1",
                        name: "read",
                        label: "Read FrostSheet.tsx",
                        status: "Done",
                        started: now - 9000,
                        finished: now - 7000,
                      },
                    ],
                  }
                : null,
            };
          },
        },
      });
    },
    async ({ p, r, state, chats, interactions, now, shot, pushState, setFailNextRespond, askQuestion }) => {
      const { view } = await askQuestion(chats[0]);
      state.childWork = [
        {
          id: "cw-1",
          kind: "subagent",
          label: "Audit subagent",
          chatId: chats[0].id,
          runId: "run-parent",
          botId: "one",
          model: "openai/gpt-5.3-codex",
          reasoningEffort: "high",
          status: "waiting",
          started: now - 12000,
          steps: 1,
          stoppable: true,
          requests: [view.id],
        },
      ];
      await p.goto("http://localhost/index.html");
      await pushState();
      await p.getByRole("button", { name: "Threads", exact: true }).click();
      const kid = p.locator("button.cw-kid").first();
      await kid.waitFor();
      await kid.click();

      const thread = p.locator(".worker-chat");
      await thread.waitFor();
      const launcher = thread.locator(".worker-request .frost-launcher").first();
      await launcher.waitFor();
      assert.equal(await p.locator("dialog.frost-sheet[open]").count(), 0);
      r.launcher = await measure(launcher);
      assert.ok(r.launcher.hit && r.launcher.inView && r.launcher.overflow <= 1);
      await shot("launcher");

      const trigger = launcher.locator("button.frost-trigger");
      await trigger.click();
      const dialog = p.locator("dialog.frost-sheet[open]");
      r.dialog = (await checkDialog(p, r)).dialog;
      await shot("open");

      const choices = dialog.locator(".ask-option");
      await choices.first().click();
      await p.keyboard.press("Escape");
      await dialog.waitFor({ state: "hidden" });
      await expect(trigger).toBeFocused({ timeout: 1500 });
      r.escapeFocusReturned = true;

      await trigger.click();
      await dialog.waitFor();
      r.retained = await choices.first().getAttribute("aria-checked");
      assert.equal(r.retained, "true");
      await choices.first().press("ArrowDown");

      const send = dialog.getByRole("button", { name: /^Send/ });
      r.action = await measure(send);
      assert.ok(r.action.hit && r.action.inView && r.action.h >= 44);
      setFailNextRespond(true);
      await send.click();
      await p.getByText("Fixture offline", { exact: true }).waitFor();
      assert.equal(r.wakes, 0);
      await send.click();
      await dialog.waitFor({ state: "hidden" });
      await expect(launcher).toHaveCount(0);
      assert.equal(r.wakes, 1);
      assert.equal(r.answer.answer, "No");
      assert.equal(chats[0].messages.filter((m) => m.receipt).length, 1);
      assert.equal(interactions.snapshot().length, 0);
      r.cleared = true;
      await shot("done");
    },
  );

  // 5b. WorkerChat.tsx with its message box: a long chat keeps a waiting request clear of the box,
  // and a request that arrives while the person reads the chat opens there.
  await runCase(
    () => {
      const now = Date.now();
      const chat = makeBaseChat("thread-1", { main: false, title: "Refactor queue" });
      return createFullAppSession({
        id: "childwork-writable",
        hostName: "WorkerChat.tsx (message box, long chat)",
        initialState: { chats: [chat], childWork: [] },
        handlers: {
          childWorkDetail: async ([chatId, workerId], state) => {
            const row = (state.childWork ?? []).find((w) => w.chatId === chatId && w.id === workerId);
            return {
              result: row
                ? {
                    ...row,
                    prompt: "Audit secondary launchers and report findings.",
                    log: [],
                    messages: Array.from({ length: 15 }, (_, i) => ({
                      role: i % 2 ? "user" : "assistant",
                      text: "Message " + (i + 1) + " of a long worker chat, long enough to fill the pane and scroll.",
                      time: now - 9000 + i * 100,
                    })),
                  }
                : null,
            };
          },
        },
      });
    },
    async ({ p, r, state, chats, now, shot, pushState, askQuestion, askPermission }) => {
      const { view } = await askQuestion(chats[0]);
      const worker = { id: "cw-1", kind: "subagent", label: "Audit subagent", chatId: chats[0].id, runId: "run-parent", botId: "one", status: "waiting", started: now - 12000, steps: 0, stoppable: true, messageable: true, requests: [view.id] };
      state.childWork = [worker];
      await p.goto("http://localhost/index.html");
      await pushState();
      await p.getByRole("button", { name: "Threads", exact: true }).click();
      await p.locator("button.cw-kid").first().click();
      const thread = p.locator(".worker-chat");
      await thread.locator(".composer-glass").waitFor();
      await thread.locator("article.user", { hasText: "Message 14" }).waitFor();
      // A request that was already waiting stays a launcher. At the end of the chat it rests above the message box.
      const launcher = thread.locator(".worker-request .frost-launcher").first();
      await launcher.waitFor();
      assert.equal(await p.locator("dialog.frost-sheet[open]").count(), 0);
      await expect.poll(async () => (await measure(launcher.locator("button.frost-trigger"))).hit).toBe(true);
      const box = await thread.locator(".composewrap .composer-glass").boundingBox();
      const button = await launcher.locator("button.frost-trigger").boundingBox();
      assert.ok(button.y + button.height <= box.y + 1, "the request sits above the message box, not behind it");
      r.launcher = await measure(launcher);
      await shot("launcher");
      // One that arrives while the person reads this chat opens here.
      const fresh = await askPermission(chats[0]);
      state.childWork = [{ ...worker, requests: [view.id, fresh.view.id] }];
      await pushState();
      await p.locator("dialog.frost-sheet[open]").waitFor();
      r.dialog = (await checkDialog(p, r)).dialog;
      r.freshOpened = true;
      await shot("open");
    },
  );

  // 6. ChildWork.tsx (WorkerInspectorPanel compact inside SidePane)
  await runCase(
    () => {
      const now = Date.now();
      const chat = makeBaseChat("thread-2", { main: false, title: "Inspector host" });
      return createFullAppSession({
        id: "childwork-inspector",
        hostName: "ChildWork.tsx (WorkerInspectorPanel in SidePane)",
        initialState: {
          chats: [chat],
          childWork: [],
        },
        handlers: {
          childWorkDetail: async ([chatId, workerId], state) => {
            const row = (state.childWork ?? []).find((w) => w.chatId === chatId && w.id === workerId);
            return { result: row ? { ...row, prompt: "Inspect worker approval.", log: [] } : null };
          },
        },
      });
    },
    async ({ p, r, state, chats, interactions, now, shot, pushState, askPermission }) => {
      const { view } = await askPermission(chats[0], makePermissionSpec("Run diagnostic script?"));
      state.childWork = [
        {
          id: "cw-2",
          kind: "subagent",
          label: "Diagnostic worker",
          chatId: chats[0].id,
          runId: "run-insp",
          botId: "one",
          model: "openai/gpt-5.3-codex",
          status: "waiting",
          started: now - 8000,
          steps: 2,
          stoppable: true,
          requests: [view.id],
        },
      ];
      await p.goto("http://localhost/index.html");
      await pushState();
      await p.getByRole("button", { name: "Threads", exact: true }).click();
      await p.getByRole("button", { name: /Inspector host/ }).first().click();
      await p.locator(".chat-main").first().waitFor();
      // Request was already known when switching to this chat, so no auto-open!
      assert.equal(await p.locator("dialog.frost-sheet[open]").count(), 0);
      await p.locator('.chathead-tools').getByRole("button", {name: "Chat options"}).click();
      await p.getByRole("menuitem", {name: "Agents", exact: true}).click();
      const workerBtn = p.locator(".side-pane button").filter({ hasText: "Diagnostic worker" }).first();
      await workerBtn.waitFor();
      await workerBtn.click();

      const compact = p.locator("section.cw-thread.compact");
      await compact.waitFor();
      const launcher = compact.locator("li.cw-ev.request .frost-launcher").first();
      await launcher.waitFor();
      r.launcher = await measure(launcher);
      assert.ok(r.launcher.hit && r.launcher.inView && r.launcher.overflow <= 1);
      await shot("launcher");

      await launcher.locator("button.frost-trigger").click();
      const dialog = p.locator("dialog.frost-sheet[open]");
      r.dialog = (await checkDialog(p, r)).dialog;
      await shot("open");

      const deny = dialog.getByRole("button", { name: /^Deny/ }).first();
      r.action = await measure(deny);
      assert.ok(r.action.hit && r.action.inView && r.action.h >= 44);
      await deny.click();
      await dialog.waitFor({ state: "hidden" });
      await expect(launcher).toHaveCount(0);
      assert.equal(r.wakes, 1);
      assert.equal(r.answer.allow, false);
      assert.equal(interactions.snapshot().length, 0);
      r.cleared = true;
    },
  );

  // 7. TaskPipeline.tsx + TaskDrawer.tsx (Stage gate FrostCard: Send back + Escape keeps drawer open + fail/retry + Bring in approves & closes drawer)
  await runCase(
    () => {
      const now = Date.now();
      let failGate = true;
      return createFullAppSession({
        id: "task-pipeline-drawer",
        hostName: "TaskPipeline.tsx + TaskDrawer.tsx (Stage gate FrostCard)",
        initialState: {
          projects: [{ id: "p1", name: "Atlas", description: "Core", todos: [], defaultPipelineId: "builtin:software" }],
          tasks: [
            {
              id: "t-pipe-spec",
              title: "Add offline launcher proofs",
              body: "Verify all secondary hosts.",
              status: "review",
              priority: "high",
              projectId: "p1",
              botId: "one",
              assignee: { kind: "bot", id: "one" },
              pipelineId: "builtin:software",
              stageId: "spec",
              gate: { stageId: "spec", kind: "person_approval", waitingOn: [{ kind: "person", id: "owner" }], since: now - 4000 },
              stageHistory: [{ stageId: "spec", name: "Spec", enteredAt: now - 10000 }],
              createdAt: now - 10000,
              updatedAt: now - 4000,
            },
            {
              id: "t-pipe-ship",
              title: "Merge verified launcher tests",
              body: "Ready to bring in.",
              status: "review",
              priority: "normal",
              projectId: "p1",
              botId: "one",
              assignee: { kind: "bot", id: "one" },
              pipelineId: "builtin:software",
              stageId: "ship",
              branch: "botkins/alt-launchers",
              gate: { stageId: "ship", kind: "merged", reason: "bring_in", waitingOn: [{ kind: "person", id: "owner" }], since: now - 2000 },
              stageHistory: [
                { stageId: "spec", name: "Spec", enteredAt: now - 30000, exitedAt: now - 25000, outcome: "passed" },
                { stageId: "ship", name: "Ship", enteredAt: now - 5000 },
              ],
              createdAt: now - 30000,
              updatedAt: now - 2000,
            },
          ],
        },
        handlers: {
          taskStageGate: async ([taskId, decision, note], state) => {
            if (failGate) {
              failGate = false;
              return { error: "Fixture offline" };
            }
            const t = state.tasks.find((x) => x.id === taskId);
            if (t) {
              delete t.gate;
              if (decision === "approve") {
                t.status = t.stageId === "ship" ? "done" : "working";
                if (t.stageId === "spec") t.stageId = "build";
              } else {
                t.status = "working";
              }
              t.updatedAt = Date.now();
            }
            return { state, result: { taskId, decision, note } };
          },
        },
      });
    },
    async ({ p, r, shot }) => {
      await p.goto("http://localhost/index.html");
      await p.getByRole("button", { name: "Tasks", exact: true }).click();
      await p.getByRole("button", { name: /Add offline launcher proofs/ }).first().click();

      const drawer = p.locator("aside.task-drawer");
      await drawer.waitFor();
      const launcher = drawer.locator(".task-pipeline-panel .frost-launcher").first();
      await launcher.waitFor();
      assert.equal(await p.locator("dialog.frost-sheet[open]").count(), 0);
      r.launcher = await measure(launcher);
      assert.ok(r.launcher.hit && r.launcher.inView && r.launcher.overflow <= 1);
      await shot("launcher");

      const trigger = launcher.locator("button.frost-trigger");
      await trigger.click();
      const dialog = p.locator("dialog.frost-sheet[open]");
      r.dialog = (await checkDialog(p, r)).dialog;

      // Test Send back flow + Escape must close ONLY FrostSheet, NOT TaskDrawer!
      await dialog.getByRole("button", { name: "Send back", exact: true }).click();
      const submitBack = dialog.getByRole("button", { name: "Send back", exact: true });
      await expect(submitBack).toBeDisabled();
      const ta = dialog.locator("textarea");
      await ta.fill("Include narrow dark viewport checks too.");
      r.changeBoxLayout = await dialog.locator(".task-change-box").evaluate((el) => {
        const lbl = el.querySelector("label");
        const area = el.querySelector("textarea");
        const db = el.closest("dialog")?.getBoundingClientRect();
        const ab = area?.getBoundingClientRect();
        return {
          labelDisplay: lbl ? getComputedStyle(lbl).display : null,
          textareaWidth: ab ? Math.round(ab.width) : 0,
          dialogWidth: db ? Math.round(db.width) : 0,
        };
      });
      if (r.changeBoxLayout.textareaWidth < r.changeBoxLayout.dialogWidth * 0.6) {
        r.defects = r.defects ?? [];
        r.defects.push(
          `TaskPipeline.tsx:141 .task-change-box textarea squeezed to ${r.changeBoxLayout.textareaWidth}px/${r.changeBoxLayout.dialogWidth}px inside portaled dialog.frost-sheet (loses .task-drawer-body label flex-column styling)`,
        );
      }
      await shot("sendback");

      await p.keyboard.press("Escape");
      await dialog.waitFor({ state: "hidden" });
      await expect(drawer).toBeVisible();
      r.drawerKeptOpenOnEscape = true;

      // Reopen: note state lives in TaskPipelinePanel so it is preserved
      await trigger.click();
      await dialog.waitFor();
      await expect(ta).toHaveValue("Include narrow dark viewport checks too.");
      r.retained = "true";

      r.action = await measure(submitBack);
      assert.ok(r.action.hit && r.action.inView && r.action.h >= 44);
      await submitBack.click();
      await p.getByText(/Fixture offline/).waitFor();
      await expect(submitBack).toBeEnabled();
      await submitBack.click();
      await dialog.waitFor({ state: "hidden" });
      await expect(launcher).toHaveCount(0);

      // Now close drawer with Escape and open Bring-in gate task
      await p.keyboard.press("Escape");
      await drawer.waitFor({ state: "hidden" });
      r.secondEscapeClosedDrawer = true;

      await p.getByRole("button", { name: /Merge verified launcher tests/ }).first().click();
      await drawer.waitFor();
      await drawer.locator(".task-pipeline-panel .frost-launcher button.frost-trigger").click();
      await dialog.waitFor();
      const bringIn = dialog.getByRole("button", { name: "Bring in", exact: true });
      r.bringInHit = await measure(bringIn);
      assert.ok(r.bringInHit.hit && r.bringInHit.inView && r.bringInHit.h >= 44);
      await shot("bringin");
      await bringIn.click();
      await dialog.waitFor({ state: "hidden" });
      await drawer.waitFor({ state: "hidden" });
      r.approvedClosedDrawer = true;

      const gateCalls = r.calls.filter((c) => c.method === "taskStageGate");
      assert.equal(gateCalls.length, 3);
      assert.deepEqual(gateCalls[1].args, ["t-pipe-spec", "send_back", "Include narrow dark viewport checks too."]);
      assert.deepEqual(gateCalls[2].args, ["t-pipe-ship", "approve", ""]);
      r.cleared = true;
    },
  );

  // 8. TaskDrawer.tsx (Plain review FrostCard: Escape keeps drawer open, draft kept, fail/retry Request changes, plus Approve)
  await runCase(
    () => {
      const now = Date.now();
      let failReview = true;
      return createFullAppSession({
        id: "task-drawer-review",
        hostName: "TaskDrawer.tsx (Plain review FrostCard)",
        initialState: {
          tasks: [
            {
              id: "t-plain-1",
              title: "Polish keyboard traps",
              body: "Ensure dialogs release focus cleanly.",
              status: "review",
              priority: "normal",
              botId: "one",
              assignee: { kind: "bot", id: "one" },
              reviewers: [{ kind: "person", id: "owner" }],
              reviewRule: "all",
              result: "Updated focus restore after dialog cancel.",
              createdAt: now - 9000,
              updatedAt: now - 2000,
            },
            {
              id: "t-plain-2",
              title: "Verify dark contrast",
              body: "Check frost tint in dark mode.",
              status: "review",
              priority: "normal",
              botId: "one",
              assignee: { kind: "bot", id: "one" },
              reviewers: [{ kind: "person", id: "owner" }],
              reviewRule: "all",
              result: "Contrast passes AA across all cards.",
              createdAt: now - 8000,
              updatedAt: now - 1000,
            },
          ],
        },
        handlers: {
          reviewTask: async ([taskId, decision, note], state) => {
            if (failReview) {
              failReview = false;
              return { error: "Fixture offline" };
            }
            const t = state.tasks.find((x) => x.id === taskId);
            if (t) {
              t.status = decision === "approved" ? "done" : "ready";
              t.updatedAt = Date.now();
            }
            return { state, result: { taskId, decision, note } };
          },
        },
      });
    },
    async ({ p, r, shot }) => {
      await p.goto("http://localhost/index.html");
      await p.getByRole("button", { name: "Tasks", exact: true }).click();
      await p.getByRole("button", { name: /Polish keyboard traps/ }).first().click();

      const drawer = p.locator("aside.task-drawer");
      await drawer.waitFor();
      const launcher = drawer.locator(".frost-launcher").first();
      await launcher.waitFor();
      assert.equal(await p.locator("dialog.frost-sheet[open]").count(), 0);
      r.launcher = await measure(launcher);
      assert.ok(r.launcher.hit && r.launcher.inView && r.launcher.overflow <= 1);
      await shot("launcher");

      const trigger = launcher.locator("button.frost-trigger");
      await trigger.click();
      const dialog = p.locator("dialog.frost-sheet[open]");
      r.dialog = (await checkDialog(p, r)).dialog;

      await dialog.getByRole("button", { name: "Request changes", exact: true }).click();
      const sendBack = dialog.getByRole("button", { name: "Send back to Ready", exact: true });
      await expect(sendBack).toBeDisabled();
      const ta = dialog.locator("textarea");
      await ta.fill("Also cover Escape inside TaskDrawer.");
      r.changeBoxLayout = await dialog.locator(".task-change-box").evaluate((el) => {
        const lbl = el.querySelector("label");
        const area = el.querySelector("textarea");
        const db = el.closest("dialog")?.getBoundingClientRect();
        const ab = area?.getBoundingClientRect();
        return {
          labelDisplay: lbl ? getComputedStyle(lbl).display : null,
          textareaWidth: ab ? Math.round(ab.width) : 0,
          dialogWidth: db ? Math.round(db.width) : 0,
        };
      });
      if (r.changeBoxLayout.textareaWidth < r.changeBoxLayout.dialogWidth * 0.6) {
        r.defects = r.defects ?? [];
        r.defects.push(
          `TaskDrawer.tsx:504 .task-change-box textarea squeezed to ${r.changeBoxLayout.textareaWidth}px/${r.changeBoxLayout.dialogWidth}px inside portaled dialog.frost-sheet (loses .task-drawer-body label flex-column styling)`,
        );
      }
      await shot("open");

      await p.keyboard.press("Escape");
      await dialog.waitFor({ state: "hidden" });
      await expect(drawer).toBeVisible();
      r.drawerKeptOpenOnEscape = true;

      await trigger.click();
      await dialog.waitFor();
      await expect(ta).toHaveValue("Also cover Escape inside TaskDrawer.");
      r.retained = "true";

      r.action = await measure(sendBack);
      assert.ok(r.action.hit && r.action.inView && r.action.h >= 44);
      await sendBack.click();
      await p.getByText(/Fixture offline/).waitFor();
      await sendBack.click();
      await dialog.waitFor({ state: "hidden" });
      await drawer.waitFor({ state: "hidden" });

      // Approve second task through TaskDrawer plain review FrostCard
      await p.getByRole("button", { name: /Verify dark contrast/ }).first().click();
      await drawer.waitFor();
      await drawer.locator(".frost-launcher button.frost-trigger").click();
      await dialog.waitFor();
      await dialog.getByRole("button", { name: "Approve", exact: true }).click();
      await dialog.waitFor({ state: "hidden" });
      await drawer.waitFor({ state: "hidden" });

      const calls = r.calls.filter((c) => c.method === "reviewTask");
      assert.equal(calls.length, 3);
      assert.deepEqual(calls[1].args, ["t-plain-1", "changes_requested", "Also cover Escape inside TaskDrawer."]);
      assert.deepEqual(calls[2].args, ["t-plain-2", "approved", undefined]);
      r.cleared = true;
    },
  );

  // 9. Tasks.tsx (Board tab TaskReviewCard + Inbox tab RequestPanel & TaskReviewCard)
  await runCase(
    () => {
      const now = Date.now();
      return createFullAppSession({
        id: "tasks-board-and-inbox",
        hostName: "Tasks.tsx (Board TaskReviewCard + Inbox RequestPanel & TaskReviewCard)",
        initialState: {
          tasks: [
            {
              id: "t-board-1",
              title: "Board review item",
              body: "Approve right from board card.",
              status: "review",
              priority: "normal",
              botId: "one",
              assignee: { kind: "bot", id: "one" },
              reviewers: [{ kind: "person", id: "owner" }],
              reviewRule: "all",
              result: "Board test green.",
              createdAt: now - 7000,
              updatedAt: now - 2000,
            },
            {
              id: "t-inbox-1",
              title: "Tasks inbox review item",
              body: "Approve right from Tasks Inbox.",
              status: "review",
              priority: "high",
              botId: "one",
              assignee: { kind: "bot", id: "one" },
              reviewers: [{ kind: "person", id: "owner" }],
              reviewRule: "all",
              result: "Inbox test green.",
              createdAt: now - 6000,
              updatedAt: now - 1000,
            },
          ],
        },
        handlers: {
          reviewTask: async ([taskId, decision], state) => {
            const t = state.tasks.find((x) => x.id === taskId);
            if (t) {
              t.status = decision === "approved" ? "done" : "ready";
              t.updatedAt = Date.now();
            }
            return { state };
          },
        },
      });
    },
    async ({ p, r, chats, interactions, shot, pushState, setFailNextRespond, askQuestion }) => {
      await askQuestion(chats[0]);
      await p.goto("http://localhost/index.html");
      await pushState();
      await p.getByRole("button", { name: "Tasks", exact: true }).click();

      // Board tab: TaskReviewCard on t-board-1
      const boardCard = p.locator("article.task-tile").filter({ hasText: "Board review item" });
      await boardCard.waitFor();
      const boardLauncher = boardCard.locator(".frost-launcher");
      const boardRespond = boardLauncher.locator("button.frost-trigger");
      await boardRespond.scrollIntoViewIfNeeded();
      await boardRespond.click({trial:true});
      r.boardLauncher = await measure(boardLauncher);
      r.boardRespond = await measure(boardRespond);
      assert.ok(r.boardRespond.inView && r.boardRespond.hit && r.boardLauncher.overflow <= 1, JSON.stringify([r.boardLauncher,r.boardRespond]));
      await boardRespond.click();
      const dialog = p.locator("dialog.frost-sheet[open]");
      await dialog.waitFor();
      await shot("board-review");
      await dialog.getByRole("button", { name: "Approve", exact: true }).click();
      await dialog.waitFor({ state: "hidden" });

      // Inbox tab: RequestPanel + remaining TaskReviewCard
      await p.getByRole("tab", { name: /^Inbox/ }).click();
      const reqCard = p.locator(".tasks-inbox-card.reason-request");
      await reqCard.waitFor();
      r.launcher = await measure(reqCard.locator("> .frost-launcher"));
      assert.ok(r.launcher.hit && r.launcher.inView && r.launcher.overflow <= 1);
      await shot("inbox-launcher");

      await reqCard.locator("button.frost-trigger").click();
      r.dialog = (await checkDialog(p, r)).dialog;
      await shot("inbox-open");
      await dialog.locator(".ask-option").first().click();
      const send = dialog.getByRole("button", { name: /^Send/ });
      setFailNextRespond(true);
      await send.click();
      await p.getByText("Fixture offline", { exact: true }).waitFor();
      await send.click();
      await dialog.waitFor({ state: "hidden" });
      await expect(reqCard).toHaveCount(0);
      assert.equal(r.wakes, 1);
      assert.equal(interactions.snapshot().length, 0);

      // Approve remaining TaskReviewCard inside Tasks Inbox
      const revCard = p.locator(".tasks-inbox-card.reason-review");
      await revCard.waitFor();
      await revCard.locator("button.frost-trigger").click();
      await dialog.waitFor();
      await dialog.getByRole("button", { name: "Approve", exact: true }).click();
      await dialog.waitFor({ state: "hidden" });
      await expect(revCard).toHaveCount(0);
      await p.getByText(/Inbox is clear/).waitFor();
      r.cleared = true;
    },
  );

  await runCase(
    () => createFullAppSession({ id: "inbox-notice", hostName: "Inbox.tsx (notice and approval)" }),
    async ({ p, r, state, chats, shot, pushState }) => {
      const notice = { surfaceId: "report", createdAt: Date.now(), dataModel: {}, components: [
        { id: "root", component: "ActionRow", title: "Report ready", actions: [
          { id: "open", label: "Open report", action: { functionCall: { "@call": "openUrl", args: { url: "https://example.org/" } } } },
          { id: "ack", label: "Got it", action: { event: { name: "ack" } } },
        ] },
      ] };
      const approval = { ...notice, surfaceId: "review", components: [
        { id: "root", component: "ApprovalCard", title: "Publish?", approveAction: { event: { name: "publish" } } },
      ] };
      const deliver = async (...surfaces) => {
        state.chats = withInboxActions(chats, [{ id: "run", chatId: chats[0].id, status: "Working", a2uiSurfaces: surfaces }]);
        await pushState();
      };
      await p.goto("http://localhost/index.html");
      const inbox = p.getByRole("region", { name: "Inbox", exact: true });
      await inbox.waitFor();
      const queue = inbox.locator('section[aria-label="Needs you"]');
      const respond = inbox.getByRole("button", { name: "Respond", exact: true });
      await deliver(notice);
      await expect(queue).toHaveCount(0);
      await expect(respond).toHaveCount(0);
      await deliver(notice, approval);
      await expect(respond).toBeVisible();
      await expect(queue).toContainText("Approvals");
      await expect(queue.locator(".brief-act")).toHaveText("Review");
      await expect(queue).not.toContainText("Chat cards");
      await shot("approval");
      await deliver(notice, { ...approval, acted: { "review:root:approve:publish:0": {} } });
      await expect(queue).toHaveCount(0);
      await expect(respond).toHaveCount(0);
      await shot("notice-only");
      assert.equal(r.wakes, 0);
      r.cleared = true;
    },
  );

  // 10. Inbox.tsx (Needs you FrostSheet multi-item queue: question + scroll-gated review + task review + workflow approval)
  await runCase(
    () => {
      const now = Date.now();
      const { wf, run } = makeWorkflowFixture(now);
      return createFullAppSession({
        id: "inbox-queue",
        hostName: "Inbox.tsx (FrostSheet Needs you queue)",
        initialState: {
          settings: { sidebar: { hidden: ["Tasks"] } },
          workflows: [wf],
          workflowRuns: [{ ...run, hostName: "Studio" }],
          tasks: [
            {
              id: "t-inb-1",
              title: "Inbox queued review",
              body: "Review from Inbox queue.",
              status: "review",
              priority: "normal",
              botId: "one",
              assignee: { kind: "bot", id: "one" },
              reviewers: [{ kind: "person", id: "owner" }],
              reviewRule: "all",
              result: "All checks green.",
              createdAt: now - 5000,
              updatedAt: now - 1000,
            },
          ],
        },
        handlers: {
          reviewTask: async ([taskId, decision], state) => {
            const t = state.tasks.find((x) => x.id === taskId);
            if (t) {
              t.status = decision === "approved" ? "done" : "ready";
              t.updatedAt = Date.now();
            }
            return { state };
          },
          workflowRespondApproval: async ([runId, nodeId, decision, note], state) => {
            const rItem = state.workflowRuns.find((x) => x.id === runId);
            if (rItem) {
              rItem.status = decision === "approved" ? "completed" : "cancelled";
              delete rItem.pendingApproval;
              rItem.finishedAt = Date.now();
            }
            return { state, result: rItem };
          },
        },
      });
    },
    async ({ p, r, chats, interactions, shot, pushState, askQuestion, askReview }) => {
      await askQuestion(chats[0]);
      await askReview(chats[0]);
      await p.goto("http://localhost/index.html");
      await pushState();
      const queue = p.locator('section.inbox-queue[aria-label="Needs you"]');
      await queue.waitFor();
      await shot("start");

      // Only the Inbox count changes. The same pending decisions still belong to Work.
      const inboxButton = p.locator("button.team-inbox");
      await expect(inboxButton.locator(".count-badge")).toHaveText("4");
      await expect(queue.locator(".brief-decision").filter({ hasText: "Approve release push" })).toContainText("Release Gate · Studio");
      await queue.getByRole("button", { name: "Select", exact: true }).click();
      await p.getByRole("button", { name: "Select all", exact: true }).click();
      await p.getByRole("button", { name: "Dismiss 4", exact: true }).click();
      await expect(inboxButton.locator(".count-badge")).toHaveCount(0);
      await p.getByRole("navigation", { name: "Workspace" }).getByRole("button", { name: "All", exact: true }).click();
      await expect(p.getByText("4 need you", { exact: true })).toBeVisible();
      await p.getByRole("navigation", { name: "Workspace" }).getByRole("button", { name: "Work", exact: true }).click();
      await expect(p.locator('.side-list[aria-label="Work"] .count-badge.waiting, .work-tabs .count-badge.waiting')).toHaveText("1");
      await expect(inboxButton.locator(".count-badge")).toHaveCount(0);
      assert.equal(interactions.snapshot().length, 2);
      assert.equal(r.wakes, 0);
      await inboxButton.click();
      await p.getByRole("button", { name: "Restore dismissed (4)", exact: true }).click();
      await expect(inboxButton.locator(".count-badge")).toHaveText("4");

      const startBtn = queue.getByRole("button", { name: "Respond", exact: true }).first();
      r.launcher = await measure(startBtn);
      assert.ok(r.launcher.hit && r.launcher.inView);
      await startBtn.click();

      const dialog = p.locator("dialog.frost-sheet[open]");
      r.dialog = (await checkDialog(p, r)).dialog;
      r.stepsCompleted = [];

      for (let step = 0; step < 4; step++) {
        await dialog.waitFor();
        const text = await dialog.innerText();
        await shot(`step-${step + 1}`);
        if (text.includes("Keep this layout?")) {
          await dialog.locator(".ask-option").first().click();
          await dialog.getByRole("button", { name: /^Send/ }).click();
          r.stepsCompleted.push("question");
        } else if (text.includes("Review full script")) {
          const allow = dialog.getByRole("button", { name: "Allow once", exact: true });
          await expect(allow).toBeDisabled();
          await dialog.locator(".decision-pages").press("End");
          await expect(allow).toBeEnabled();
          await allow.click();
          r.stepsCompleted.push("review-approval");
        } else if (text.includes("Inbox queued review")) {
          await dialog.getByRole("button", { name: "Approve", exact: true }).click();
          r.stepsCompleted.push("task-review");
        } else if (text.includes("Approve release push")) {
          await expect(dialog).toContainText("Release Gate · Studio");
          await dialog.locator("textarea").fill("Ship it.");
          await dialog.getByRole("button", { name: "Approve", exact: true }).click();
          r.stepsCompleted.push("workflow-approval");
        } else {
          throw Error("Unexpected inbox step: " + text.slice(0, 120));
        }
        await p.waitForTimeout(120);
      }

      await dialog.waitFor({ state: "hidden" });
      await expect(queue).toHaveCount(0);
      assert.equal(r.stepsCompleted.length, 4);
      assert.equal(r.wakes, 2);
      assert.equal(interactions.snapshot().length, 0);
      r.cleared = true;
    },
  );

  // 11. WorkflowInspector.tsx (Pending approval FrostCard in Workflows Runs tab)
  await runCase(
    () => {
      const now = Date.now();
      const { wf, run } = makeWorkflowFixture(now);
      let failApproval = true;
      return createFullAppSession({
        id: "workflow-inspector",
        hostName: "WorkflowInspector.tsx (Pending approval FrostCard)",
        initialState: {
          workflows: [wf],
          workflowRuns: [run],
        },
        handlers: {
          workflowRespondApproval: async ([runId, nodeId, decision, note], state) => {
            if (failApproval) {
              failApproval = false;
              return { error: "Fixture offline" };
            }
            const item = state.workflowRuns.find((x) => x.id === runId);
            if (item) {
              item.status = decision === "approved" ? "completed" : "cancelled";
              delete item.pendingApproval;
              item.finishedAt = Date.now();
            }
            return { state, result: item };
          },
        },
      });
    },
    async ({ p, r, shot }) => {
      await p.goto("http://localhost/index.html");
      await p.getByRole("button", { name: "Work", exact: true }).click();
      await p.getByRole("button", { name: /^Workflows/ }).first().click();
      await p.getByRole("tab", { name: /^Runs/ }).click();

      const launcher = p.locator(".wf-inspector .frost-launcher").first();
      await launcher.waitFor();
      assert.equal(await p.locator("dialog.frost-sheet[open]").count(), 0);
      r.launcher = await measure(launcher);
      assert.ok(r.launcher.hit && r.launcher.inView && r.launcher.overflow <= 1);
      await shot("launcher");

      const trigger = launcher.locator("button.frost-trigger");
      await trigger.click();
      const dialog = p.locator("dialog.frost-sheet[open]");
      r.dialog = (await checkDialog(p, r)).dialog;

      const noteInput = dialog.locator('input[placeholder="Optional note…"]');
      await noteInput.fill("Canary verified.");
      await shot("open");

      await p.keyboard.press("Escape");
      await dialog.waitFor({ state: "hidden" });
      await expect(trigger).toBeFocused({ timeout: 1500 });
      r.escapeFocusReturned = true;

      await trigger.click();
      await dialog.waitFor();
      await expect(noteInput).toHaveValue("Canary verified.");
      r.retained = "true";

      const approve = dialog.getByRole("button", { name: "Approve", exact: true });
      r.action = await measure(approve);
      assert.ok(r.action.hit && r.action.inView && r.action.h >= 44);
      await approve.click();
      await p.getByText(/Fixture offline/).waitFor();
      await expect(approve).toBeEnabled();
      r.noteAfterFailedSubmit = await noteInput.inputValue();
      assert.equal(r.noteAfterFailedSubmit, "Canary verified.");
      await approve.click();
      await dialog.waitFor({ state: "hidden" });
      await expect(launcher).toHaveCount(0);
      const calls = r.calls.filter((c) => c.method === "workflowRespondApproval");
      assert.equal(calls.length, 2);
      assert.deepEqual(calls[0].args, ["wfrun-1", "n2", "approved", "Canary verified."]);
      assert.deepEqual(calls[1].args, ["wfrun-1", "n2", "approved", "Canary verified."]);
      r.cleared = true;
    },
  );

  // 12. app.tsx (Host/NodeJob RequestPanel banner at top of <main>)
  await runCase(
    () => {
      const now = Date.now();
      return createFullAppSession({
        id: "app-host-request",
        hostName: "app.tsx (NodeHost / hostRequests top banner)",
        initialState: {
          projects: [{ id: "p1", name: "Atlas", description: "Core", todos: [] }],
          _extraRequests: [
            {
              id: "node-req-1",
              chatId: "remote-chat-9",
              botId: "one",
              kind: "permission",
              nodeJob: true,
              sourceBotName: "Mac Builder",
              hostName: "Mac Studio",
              title: "Run xcodebuild archive",
              preview: "xcodebuild -scheme Botkins archive",
              time: now,
              expiresAt: now + 600000,
            },
          ],
          requests: [
            {
              id: "node-req-1",
              chatId: "remote-chat-9",
              botId: "one",
              kind: "permission",
              nodeJob: true,
              sourceBotName: "Mac Builder",
              hostName: "Mac Studio",
              title: "Run xcodebuild archive",
              preview: "xcodebuild -scheme Botkins archive",
              time: now,
              expiresAt: now + 600000,
            },
          ],
        },
        handlers: {
          respond: async (reqId, payload, state) => {
            if (reqId === "node-req-1") {
              state._extraRequests = [];
              state.requests = state.requests.filter((x) => x.id !== reqId);
              return { state };
            }
          },
        },
      });
    },
    async ({ p, r, shot }) => {
      await p.goto("http://localhost/index.html");
      await p.getByRole("button", { name: "Projects", exact: true }).click();
      // First launcher in main (outside .work-needs-row) is app.tsx's hostRequests banner
      const bannerLauncher = p.locator("main > div > .frost-launcher").first();
      await bannerLauncher.waitFor();
      r.launcher = await measure(bannerLauncher);
      assert.ok(r.launcher.hit && r.launcher.inView && r.launcher.overflow <= 1);
      await shot("launcher");

      await bannerLauncher.locator("button.frost-trigger").click();
      const dialog = p.locator("dialog.frost-sheet[open]");
      r.dialog = (await checkDialog(p, r)).dialog;
      await shot("open");

      const allow = dialog.getByRole("button", { name: "Allow once", exact: true });
      r.action = await measure(allow);
      assert.ok(r.action.hit && r.action.inView && r.action.h >= 44);
      await allow.click();
      await dialog.waitFor({ state: "hidden" });
      await expect(bannerLauncher).toHaveCount(0);
      const calls = r.calls.filter((c) => c.method === "respond");
      assert.equal(calls.length, 1);
      assert.equal(calls[0].args[0], "node-req-1");
      assert.equal(calls[0].args[1].action, "approve");
      r.cleared = true;
    },
  );

  // 13. desk/StudioReview.tsx (Review task button + FrostSheet in ChatView studio titlebar)
  await runCase(
    () => {
      const now = Date.now();
      const chat = makeBaseChat("studio-chat", {
        main: false,
        title: "Studio draft",
        pane: {
          open: true,
          active: "panel-1",
          panels: [
            {
              id: "panel-1",
              kind: "table",
              title: "Spec",
              botId: "one",
              createdAt: now - 5000,
              updatedAt: now - 1000,
              columns: ["Check", "Status"],
              rows: [["Copy", "Ready for review"]],
            },
          ],
        },
      });
      return createFullAppSession({
        id: "studio-review",
        hostName: "desk/StudioReview.tsx (ChatView studio titlebar FrostSheet)",
        initialState: {
          chats: [chat],
          tasks: [
            {
              id: "t-studio-1",
              title: "Review landing spec",
              body: "Check copy.",
              status: "review",
              priority: "normal",
              botId: "one",
              chatId: "studio-chat",
              assignee: { kind: "bot", id: "one" },
              reviewers: [{ kind: "person", id: "owner" }],
              reviewRule: "all",
              result: "Drafted final copy in Spec panel.",
              createdAt: now - 5000,
              updatedAt: now - 1000,
            },
          ],
        },
        handlers: {
          reviewTask: async ([taskId, decision], state) => {
            const t = state.tasks.find((x) => x.id === taskId);
            if (t) {
              t.status = decision === "approved" ? "done" : "ready";
              t.updatedAt = Date.now();
            }
            return { state };
          },
        },
      });
    },
    async ({ p, r, shot }) => {
      await p.goto("http://localhost/index.html");
      await p.getByRole("button", { name: "Threads", exact: true }).click();
      await p.getByRole("button", { name: /Studio draft/ }).first().click();
      await p.locator(".chathead button").filter({ hasText: "Studio" }).click();

      const reviewBtn = p.locator("button.studio-review-button");
      await reviewBtn.waitFor();
      r.launcher = await measure(reviewBtn);
      assert.ok(r.launcher.hit && r.launcher.inView);
      await shot("launcher");

      await reviewBtn.click();
      const dialog = p.locator("dialog.frost-sheet[open]");
      r.dialog = (await checkDialog(p, r)).dialog;
      await shot("open");

      const approve = dialog.getByRole("button", { name: "Approve", exact: true });
      r.action = await measure(approve);
      assert.ok(r.action.hit && r.action.inView && r.action.h >= 44);
      await approve.click();
      await dialog.waitFor({ state: "hidden" });
      await expect(reviewBtn).toHaveCount(0);
      assert.deepEqual(r.calls.find((c) => c.method === "reviewTask")?.args, ["t-studio-1", "approved", undefined]);
      r.cleared = true;
    },
  );

  // 14. ConnectCard.tsx + WorkflowActionCard.tsx + ChatActivity.tsx (McpAppCard launcher) inside ChatView
  await runCase(
    () => {
      const now = Date.now();
      let failConnect = true;
      const chat = makeBaseChat("cards-chat", {
        main: false,
        title: "Card hosts",
        messages: [
          { role: "user", text: "Check integrations", time: now - 5000, runId: "run-cards" },
          { role: "assistant", text: "Legacy projection only", textFromCards:true, time: now - 4000, runId: "run-cards" },
          {
            role: "assistant",
            text: "",
            time: now - 3000,
            actionCard: {
              id: "wac-1",
              title: "PR #42 needs direction",
              subtitle: "CI failed on snapshot test.",
              state: "open",
              needsYou: true,
              blocks: [
                { type: "markdown", text: "Choose whether to dispatch a fix." },
                { type: "html", frame: "frame-demo", height: 140 },
              ],
              dispatch: { label: "Dispatch to Scout", botName: "Scout", prompt: "Fix PR #42" },
            },
          },
        ],
      });
      return createFullAppSession({
        id: "chat-secondary-cards",
        hostName: "ConnectCard.tsx + WorkflowActionCard.tsx + ChatActivity.tsx (McpAppCard FrostCard)",
        initialState: {
          chats: [chat],
          runs: [
            {
              id: "run-cards",
              chatId: "cards-chat",
              botId: "one",
              status: "Completed",
              title: "Check integrations",
              cards: [{id:"old-summary",title:"Example metric",replies:[],blocks:[{type:"metric",label:"Fixture count",value:"42"}]}],
              time: now - 5000,
              finished: now - 4000,
              steps: [],
              connects: [
                { id: "conn-1", toolkit: "github", name: "GitHub", status: "needed", updatedAt: now - 4000 },
              ],
              mcpApps: [
                { id: "mcp-1", server: "fixture-server", tool: "inspect_board", title: "Board viewer", summary: "Offline fixture app." },
              ],
            },
          ],
        },
        handlers: {
          "composio.cardOpen": async ([chatId, cardId], state) => {
            if (failConnect) {
              failConnect = false;
              return { error: "Fixture offline" };
            }
            const run = state.runs.find((x) => x.chatId === chatId);
            const card = run?.connects?.find((c) => c.id === cardId);
            if (card) card.status = "connected";
            return { state, result: { card: cardId, app: "GitHub", status: "connected", url: "https://example.invalid/oauth" } };
          },
          "composio.cardDismiss": async ([chatId, cardId], state) => {
            const card = state.runs.find((x) => x.chatId === chatId).connects.find((c) => c.id === cardId);
            Object.assign(card, { status: "dismissed", note: "Dismissed" });
            return { state, result: { card: cardId, app: "github", status: "unavailable", closed: "dismissed" } };
          },
          openLink: async ([url]) => ({ result: { opened: url } }),
          "chat.cardAction": async ([chatId, cardId, action], state) => {
            const c = state.chats.find((x) => x.id === chatId);
            const msg = c?.messages.find((m) => m.actionCard?.id === cardId);
            if (msg?.actionCard) {
              msg.actionCard.state = action === "dispatch" ? "dispatched" : "dismissed";
              msg.actionCard.dispatchedChatId = "cards-chat";
            }
            return { state, result: { ok: true } };
          },
        },
      });
    },
    async ({ p, r, shot }) => {
      await p.goto("http://localhost/index.html");
      await p.getByRole("button", { name: "Threads", exact: true }).click();
      await p.getByRole("button", { name: /Card hosts/ }).first().click();
      await p.locator(".chat-main").first().waitFor();

      // 14a: ConnectCard FrostCard launcher + failure + Not now + connect after all + transitions to inline Connected card
      const connLauncher = p.locator(".frost-launcher").filter({ hasText: "Connect GitHub" });
      await expect(p.getByText('Fixture count',{exact:true})).toHaveCount(1);
      await expect(p.getByText('Legacy projection only',{exact:true})).toHaveCount(0);
      r.singleLegacyCard=true;
      await connLauncher.waitFor();
      await connLauncher.locator("button.frost-trigger").click();
      const dialog = p.locator("dialog.frost-sheet[open]");
      r.connectDialog = (await checkDialog(p, r)).dialog;
      await shot("connect-open");
      await expect(dialog.locator(".connect-card")).toHaveCSS("border-top-width", "0px");
      await expect(dialog.locator(".connect-card")).toHaveCSS("box-shadow", "none");
      const connBtn = dialog.getByRole("button", { name: "Connect", exact: true });
      await connBtn.click();
      await dialog.getByText(/Fixture offline/).waitFor();
      await dialog.getByRole("button", { name: "Not now", exact: true }).click();
      await dialog.waitFor({ state: "hidden" });
      await expect(connLauncher).toHaveCount(0);
      const closed = p.locator(".connect-closed");
      await expect(closed.getByRole("status")).toHaveText("GitHub Dismissed");
      await expect(closed.getByRole("button")).toHaveCount(1);
      await shot("connect-dismissed");
      assert.deepEqual(r.calls.find((c) => c.method === "composio.cardDismiss")?.args, ["cards-chat", "conn-1"]);
      r.connectDismissed = true;
      await closed.getByRole("button", { name: "Connect after all", exact: true }).click();
      await expect(closed).toHaveCount(0);
      await p.locator(".connect-card .a2ui-badge").getByText("Connected", { exact: true }).waitFor();
      r.connectResolved = true;

      // 14b: McpAppCard FrostCard launcher ("Open")
      const mcpLauncher = p.locator(".frost-launcher").filter({ hasText: "Board viewer" });
      await mcpLauncher.waitFor();
      await mcpLauncher.locator("button.frost-trigger").click();
      await dialog.waitFor();
      await expect(dialog.locator(".mcp-app-card")).toBeVisible();
      await shot("mcp-open");
      await p.keyboard.press("Escape");
      await dialog.waitFor({ state: "hidden" });
      r.mcpOpened = true;

      // 14c: WorkflowActionCard (renders inline ApprovalCard) -> HTML frame preview FrostSheet -> Dispatch action
      const wacCard = p.locator(".a2ui-approval-card").filter({ hasText: "PR #42 needs direction" });
      await wacCard.scrollIntoViewIfNeeded();
      await wacCard.waitFor();
      await shot("wac-inline");
      await wacCard.getByRole("button", { name: "Open preview", exact: true }).click();
      r.wacFrameDialog = (await checkDialog(p, r)).dialog;
      await shot("wac-frame");
      await dialog.locator("button.frost-close").click();
      await dialog.waitFor({ state: "hidden" });
      await wacCard.getByRole("button", { name: "Dispatch to Scout", exact: true }).click();
      await expect(wacCard).toHaveCount(0);
      assert.deepEqual(r.calls.find((c) => c.method === "chat.cardAction")?.args, ["cards-chat", "wac-1", "dispatch"]);
      r.wacDispatched = true;
      r.cleared = true;
    },
  );

  // =========================================================================
  // PART 2: Compact 360x640 dark theme + 1.35x text-scale stress pass
  // using desktop/test/alt-launchers.jsx over real production components
  // =========================================================================
  const compactPage = await browser.newPage({ viewport: { width: 360, height: 640 }, reducedMotion: "reduce" });
  compactPage.setDefaultTimeout(4500);
  const compactErrors = [];
  compactPage.on("pageerror", (e) => {
    compactErrors.push(e.message);
    console.error("COMPACT PAGEERROR:", e.message);
  });
  const harnessEntry = harnessOutput.find((x) => x.isEntry);
  const harnessCss = harnessOutput.filter((x) => x.fileName.endsWith(".css"));
  const compactHtml =
    "<!doctype html><html><head><meta charset='utf-8'>" +
    harnessCss.map((f) => `<link rel="stylesheet" href="/${f.fileName}">`).join("") +
    `</head><body><div id="root"></div><script type="module" src="/${harnessEntry.fileName}"></script></body></html>`;

  await compactPage.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== "http://localhost") return route.abort();
    if (url.pathname === "/") return route.fulfill({ contentType: "text/html", body: compactHtml });
    const f = harnessOutput.find((x) => "/" + x.fileName === url.pathname);
    return f ? route.fulfill({ contentType: contentTypeFor(f), body: f.code ?? Buffer.from(f.source) }) : route.abort();
  });

  const compactCalls = [];
  await compactPage.exposeFunction("compactCall", (method, args) => {
    compactCalls.push({ method, args });
    if (method === "childWorkDetail") return { log: [], prompt: "Compact worker check." };
    return { ok: true };
  });
  await compactPage.addInitScript(() => {
    if (window !== window.top) return;
    window.botkins = new Proxy(
      {
        respond: (id, a) => window.compactCall("respond", [id, a]),
        reviewTask: (id, d, n) => window.compactCall("reviewTask", [id, d, n]),
        taskStageGate: (id, d, n) => window.compactCall("taskStageGate", [id, d, n]),
        moveTask: (id, s, o) => window.compactCall("moveTask", [id, s, o]),
        workflowRespondApproval: (r, n, d, note) => window.compactCall("workflowRespondApproval", [r, n, d, note]),
        childWorkDetail: (c, w) => window.compactCall("childWorkDetail", [c, w]),
        externalAgentsOverview: async () => ({ principals: [] }),
        taskNotes: async () => [],
        "composio.cardOpen": (c, id) => window.compactCall("composio.cardOpen", [c, id]),
        "chat.cardAction": (c, id, a) => window.compactCall("chat.cardAction", [c, id, a]),
        openLink: (u) => window.compactCall("openLink", [u]),
      },
      {
        get: (o, k) =>
          o[k] ?? (k.startsWith("on") || k.startsWith("subscribe") ? () => () => {} : async () => undefined),
      },
    );
  });

  await compactPage.goto("http://localhost/");
  await compactPage.waitForFunction(() => typeof window.mountAlt === "function");
  await compactPage.evaluate(() => window.theme("dark", 1.35));

  const now = Date.now();
  const baseChat = makeBaseChat();
  const baseReq = {
    id: "compact-req-1",
    chatId: baseChat.id,
    botId: "one",
    kind: "question",
    title: "Keep compact dark launcher?",
    choices: ["Yes", "No"],
    freeform: false,
    time: now,
    expiresAt: now + 600000,
  };
  const baseReviewTask = {
    id: "compact-rev-1",
    title: "Compact review task with a long wrapping headline",
    body: "Body text.",
    status: "review",
    priority: "high",
    botId: "one",
    chatId: baseChat.id,
    assignee: { kind: "bot", id: "one" },
    reviewers: [{ kind: "person", id: "owner" }],
    reviewRule: "all",
    result: "All layout checks green.",
    createdAt: now - 4000,
    updatedAt: now - 1000,
  };
  const basePipeTask = {
    ...baseReviewTask,
    id: "compact-pipe-1",
    title: "Compact pipeline stage gate",
    pipelineId: "builtin:software",
    stageId: "spec",
    gate: { stageId: "spec", kind: "person_approval", waitingOn: [{ kind: "person", id: "owner" }], since: now - 2000 },
    stageHistory: [{ stageId: "spec", name: "Spec", enteredAt: now - 5000 }],
  };
  const baseWorker = {
    id: "compact-cw-1",
    kind: "subagent",
    label: "Compact subagent",
    chatId: baseChat.id,
    runId: "run-compact",
    botId: "one",
    model: "openai/gpt-5.3-codex",
    status: "waiting",
    started: now - 6000,
    steps: 1,
    requests: [baseReq.id],
  };
  const { wf: compactWf, run: compactWfRun } = makeWorkflowFixture(now);

  const makeCompactState = (extra = {}) => ({
    settings: { ...defaultSettings, onboarded: true },
    bots: [makeBot()],
    chats: [baseChat],
    requests: [baseReq],
    sections: [],
    runs: [],
    streams: {},
    intents: {},
    panels: [],
    projects: [{ id: "p1", name: "Atlas", description: "Core", todos: [] }],
    tasks: [],
    skills: [],
    workflows: [compactWf],
    workflowRuns: [compactWfRun],
    childWork: [baseWorker],
    remote: { using: null, hosts: [], selection: 1 },
    ...extra,
  });

  const compactSpecs = [
    {
      id: "compact-workbar",
      host: "workbar",
      hostName: "WorkBar.tsx (360x640 dark 1.35x)",
      spec: { host: "workbar", state: makeCompactState({ tasks: [baseReviewTask] }) },
      triggerSel: ".work-needs-row > .frost-launcher button.frost-trigger",
      actionSel: "dialog.frost-sheet[open] .ask-option",
    },
    {
      id: "compact-pages-home",
      host: "pages-home",
      hostName: "Pages.tsx HomePage (360x640 dark 1.35x)",
      spec: { host: "pages-home", now, state: makeCompactState() },
      triggerSel: ".need-row > .frost-launcher button.frost-trigger",
      actionSel: "dialog.frost-sheet[open] .ask-option",
    },
    {
      id: "compact-childwork",
      host: "childwork",
      hostName: "WorkerChat.tsx (360x640 dark 1.35x)",
      spec: { host: "childwork", worker: baseWorker, state: makeCompactState() },
      triggerSel: ".worker-request .frost-launcher button.frost-trigger",
      actionSel: "dialog.frost-sheet[open] .ask-option",
    },
    {
      id: "compact-task-pipeline-drawer",
      host: "task-drawer-pipeline",
      hostName: "TaskPipeline.tsx + TaskDrawer.tsx (360x640 dark 1.35x)",
      spec: { host: "task-drawer-pipeline", task: basePipeTask, state: makeCompactState({ tasks: [basePipeTask] }) },
      triggerSel: ".task-pipeline-panel .frost-launcher button.frost-trigger",
      actionSel: 'dialog.frost-sheet[open] button:has-text("Approve")',
    },
    {
      id: "compact-task-drawer-review",
      host: "task-drawer-review",
      hostName: "TaskDrawer.tsx plain review (360x640 dark 1.35x)",
      spec: { host: "task-drawer-review", task: baseReviewTask, state: makeCompactState({ tasks: [baseReviewTask] }) },
      triggerSel: "aside.task-drawer .frost-launcher button.frost-trigger",
      actionSel: 'dialog.frost-sheet[open] button:has-text("Approve")',
    },
    {
      id: "compact-workflow-inspector",
      host: "workflow-inspector",
      hostName: "WorkflowInspector.tsx (360x640 dark 1.35x)",
      spec: { host: "workflow-inspector", workflow: compactWf, state: makeCompactState() },
      triggerSel: ".wf-inspector .frost-launcher button.frost-trigger",
      actionSel: 'dialog.frost-sheet[open] button:has-text("Approve")',
    },
    {
      id: "compact-studio-review",
      host: "studio-review",
      hostName: "desk/StudioReview.tsx (360x640 dark 1.35x)",
      spec: { host: "studio-review", chatId: baseChat.id, state: makeCompactState({ requests: [], tasks: [baseReviewTask] }) },
      triggerSel: "button.studio-review-button",
      actionSel: 'dialog.frost-sheet[open] button:has-text("Approve")',
    },
    {
      id: "compact-connect-card",
      host: "connect-card",
      hostName: "ConnectCard.tsx (360x640 dark 1.35x)",
      spec: {
        host: "connect-card",
        chatId: baseChat.id,
        card: { id: "conn-c1", toolkit: "github", name: "GitHub", status: "needed", updatedAt: now },
        state: makeCompactState(),
      },
      triggerSel: ".frost-launcher button.frost-trigger",
      actionSel: 'dialog.frost-sheet[open] button:has-text("Connect")',
    },
  ];

  for (const item of compactSpecs) {
    const r = { id: item.id, host: item.hostName, mode: "compact-dark-135", errors: [], screenshots: [] };
    rows.push(r);
    const errBefore = compactErrors.length;
    try {
      await compactPage.evaluate((s) => window.mountAlt(s), item.spec);
      if (item.host === "task-drawer-review") {
        const drawer = compactPage.locator("aside.task-drawer");
        await expect(drawer.locator(".frost-launcher")).toContainText(item.spec.task.title);
        const header = drawer.locator(".task-updates-card .task-drawer-card-head");
        const title = await header.locator("span").first().boundingBox();
        const controls = await header.locator(".task-update-kind-group").boundingBox();
        assert.ok(title && controls && title.y + title.height <= controls.y + 1, "compact update controls need their own line");
      }
      const trigger = compactPage.locator(item.triggerSel).first();
      await trigger.waitFor();
      await trigger.scrollIntoViewIfNeeded();
      r.trigger = await measure(trigger);
      r.triggerLines = await trigger.evaluate((el) => {
        const cs = getComputedStyle(el);
        const lh = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.2;
        const range = document.createRange();
        range.selectNodeContents(el);
        const rects = [...range.getClientRects()].filter((rc) => rc.width > 0 && rc.height > 0);
        return { rects: rects.length, height: Math.round(el.getBoundingClientRect().height), lineHeight: Math.round(lh) };
      });
      if (r.trigger.w < 120 && r.triggerLines.rects > 1) {
        r.defects = r.defects ?? [];
        r.defects.push(
          `${item.hostName}: .frost-trigger squeezed to ${r.trigger.w}px and wrapped mid-word across ${r.triggerLines.rects} lines`,
        );
      }
      r.pageOverflow = await compactPage.evaluate(() => Math.round(document.documentElement.scrollWidth - document.documentElement.clientWidth));
      await compactPage.screenshot({ path: `${out}/${item.id}-launcher.png` });
      r.screenshots.push(`${item.id}-launcher.png`);

      await trigger.click();
      const dInfo = await checkDialog(compactPage);
      r.dialog = dInfo.dialog;
      if (dInfo.closeOverlap) {
        r.closeOverlap = dInfo.closeOverlap;
        r.defects = r.defects ?? [];
        r.defects.push(
          `${item.hostName}: heading overlaps button.frost-close inside dialog.frost-sheet (${JSON.stringify(dInfo.closeOverlap)})`,
        );
      }
      const action = compactPage.locator(item.actionSel).first();
      await action.waitFor();
      await action.scrollIntoViewIfNeeded();
      r.action = await measure(action);
      await compactPage.screenshot({ path: `${out}/${item.id}-open.png` });
      r.screenshots.push(`${item.id}-open.png`);

      assert.ok(r.trigger.hit && r.trigger.inView, `trigger not hittable: ${JSON.stringify(r.trigger)}`);
      assert.ok(r.dialog.inView && r.dialog.overflow <= 1, `dialog overflow: ${JSON.stringify(r.dialog)}`);
      assert.ok(r.action.hit && r.action.inView && r.action.h >= 44, `action geometry: ${JSON.stringify(r.action)}`);

      await compactPage.keyboard.press("Escape");
      await compactPage.locator("dialog.frost-sheet[open]").waitFor({ state: "hidden" });
      if (item.host === "task-drawer-pipeline" || item.host === "task-drawer-review") {
        await expect(compactPage.locator("aside.task-drawer")).toBeVisible();
        r.drawerKeptOpenOnEscape = true;
      }
      r.errors = compactErrors.slice(errBefore);
    } catch (e) {
      r.errors = compactErrors.slice(errBefore);
      r.failure = (e instanceof Error ? e.message : String(e)).slice(0, 420);
      console.error("FAIL", item.id, r.failure, r.errors);
      try {
        await compactPage.screenshot({ path: `${out}/${item.id}-error.png` });
      } catch {}
    } finally {
      saveResults();
    }
  }

  await compactPage.close();
} finally {
  await browser.close();
}

const failed = rows.filter((r) => r.failure || r.errors.length);
const defects = rows.flatMap((r) => (r.defects ?? []).map((detail) => ({ id: r.id, host: r.host, detail })));
const summary = {
  total: rows.length,
  passed: rows.length - failed.length,
  failed: failed.length,
  screenshots: rows.reduce((n, r) => n + (r.screenshots?.length ?? 0), 0),
  hostsCovered: [...new Set(rows.map((r) => r.host))],
  observedProductionDefects: defects,
  failures: failed.map((f) => ({ id: f.id, failure: f.failure, errors: f.errors })),
};
writeFileSync(`${out}/summary.json`, JSON.stringify(summary, null, 2));
console.log(
  `Completed ${rows.length} checks (${summary.passed} passed, ${summary.failed} failed, ${summary.screenshots} screenshots, ${defects.length} production defects logged). Proof in ${out}`,
);
if (defects.length) {
  console.log("Observed production defects:");
  for (const d of defects) console.log(` * [${d.id}] ${d.detail}`);
}
if (failed.length) {
  for (const f of failed) console.log(` - ${f.id}: ${f.failure || f.errors.join("; ")}`);
}
assert.equal(failed.length, 0, `${failed.length} secondary host check(s) failed`);
assert.deepEqual(defects, []);
