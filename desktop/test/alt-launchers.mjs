import { build } from "vite";
import { chromium, expect } from "@playwright/test";
import { defaultSettings } from "../desktop/preferences.mjs";
import { Interactions } from "../desktop/interactions.mjs";
import { withInboxActions } from "../desktop/inbox-actions.mjs";
import { EventEmitter, once } from "node:events";
import assert from "node:assert/strict";
import { goHome, openBot, openPlace, search } from "./welcome-helper.mjs";
import { openWork } from "./work-pane-helper.mjs";
import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const out = process.env.OUT || fileURLToPath(new URL("../alt-proof", import.meta.url));
mkdirSync(out, { recursive: true });

// The three attention cases read status from the bands on the optional Faces home.
const facesHome = { appearance: { ...defaultSettings.appearance, homeScreen: "faces" } };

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
    settings: { ...defaultSettings, onboarded: true, aiSharing: "allow", ...(initialState.settings ?? {}) },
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
    settings: { ...defaultSettings, onboarded: true, aiSharing: "allow", ...(initialState.settings ?? {}) },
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
    ({ initial }) => {
      if (window !== window.top) return;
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
          providers: async () => [
            { id: "codex", default: true, enabled: true, connected: true, installed: true, name: "ChatGPT" },
          ],
          models: async () => [],
          installedFaces: async () => [],
          importableAgents: async () => [],
          externalAgentsOverview: async () => ({ principals: [] }),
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
          "chat.a2uiAction": (chatId, action) => invoke("chat.a2uiAction", chatId, action),
          openLink: (url) => invoke("openLink", url),
        },
        {
          get: (o, k) =>
            o[k] ?? (k.startsWith("on") || k.startsWith("subscribe") ? () => () => {} : async () => undefined),
        },
      );
    },
    { initial: state },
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

/** Opens a place or a thread from search, once the window is up. */
const goTo = async (p, name) => {
  await goHome(p);
  await search(p, name);
};

/** A worker's own chat, from Activity's Agents view. */
const openWorker = async (p, label) => {
  await goTo(p, "Activity");
  await p.getByRole("tab", { name: /^Agents/ }).click();
  await p.locator("tr.cw-row", { hasText: label }).getByRole("button", { name: "Open", exact: true }).click();
};

/** A channel with a thread of its own, so what the thread asks is in Main's list and on the channel's page. */
const ATLAS = { id: "p1", name: "Atlas", description: "Core app", todos: [], color: "blue" };
const atlasChats = () => [makeBaseChat(), makeBaseChat("thread-1", { title: "Layout check", projectId: ATLAS.id })];
/** Atlas has no conversation yet, so its row opens its page. */
const openAtlas = async (p) => {
  await openPlace(p, "Channels");
  await p.locator(".channel-row", { hasText: "Atlas" }).click();
  await p.getByRole("tab", { name: "About", exact: true }).waitFor();
};
const channelNeeds = (p) => p.locator('section[aria-labelledby="channel-needs"]');
/** What waits outside Main, in the panel of the pill under the face, and one of its rows, opened. */
const waiting = (p) => p.locator(".updates-panel .face-attention");
const openPill = async (p) => {
  await expect(p.locator(".messages-wrap > .face-attention"), "nothing over the messages").toHaveCount(0);
  if (!(await p.locator(".updates-panel").isVisible())) await p.locator(".face-updates").click();
  await waiting(p).waitFor();
};
const openWait = async (p, title) => {
  await openPill(p);
  const row = waiting(p).locator(".face-wait", { has: p.locator(".face-wait-head strong", { hasText: title }) });
  const head = row.locator(".face-wait-head");
  if ((await head.getAttribute("aria-expanded")) !== "true") await head.click();
  await expect(head).toHaveAttribute("aria-expanded", "true");
  return row;
};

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
  // 1. "Needs you" for a bot's question: Home, its Main and its channel's page. Draft kept, offline retry, one receipt.
  await runCase(
    () =>
      createFullAppSession({
        id: "needs-you-question",
        hostName: "FaceAttention.tsx + ChannelPage.tsx (question)",
        initialState: { settings: facesHome, chats: atlasChats(), projects: [ATLAS] },
      }),
    async ({ p, r, chats, interactions, shot, pushState, setFailNextRespond, askQuestion }) => {
      await askQuestion(chats[1]);
      await p.goto("http://localhost/index.html");
      await pushState();
      await goHome(p);
      const band = p.locator(".face-band");
      await expect(band).toHaveAccessibleName("Scout, Planner, Needs you");

      // The channel's page lists the same question, and Open leads to the thread that asked.
      await openAtlas(p);
      const needs = channelNeeds(p);
      const asked = needs.locator("li", { hasText: "Keep this layout?" });
      const go = asked.getByRole("button", { name: "Open", exact: true });
      r.channelOpen = await measure(go);
      assert.ok(r.channelOpen.hit && r.channelOpen.inView);
      await shot("channel");
      await go.click();
      await expect(p.locator(".face-head-name")).toHaveText("Layout check");

      // Put aside here for today: gone from the channel, Main and Home, and nobody is told. Its row is named after the thread.
      await openAtlas(p);
      await asked.getByRole("button", { name: "Dismiss Layout check for today" }).click();
      await expect(asked).toHaveCount(0);
      await goHome(p);
      // The bot itself still waits, and its band says so without asking for the person.
      await expect(band).toHaveAccessibleName("Scout, Planner, Waiting on something");
      await openAtlas(p);
      await needs.getByRole("button", { name: /^(Undo|Restore dismissed \(1\))$/ }).click();
      await expect(asked).toHaveCount(1);
      assert.equal(interactions.snapshot().length, 1);
      assert.deepEqual(r.calls.filter((c) => c.method === "respond"), []);

      await openBot(p, "Scout");
      const row = await openWait(p, "Keep this layout?");
      r.launcher = await measure(row.locator(".face-wait-head"));
      assert.ok(r.launcher.hit && r.launcher.inView && r.launcher.overflow <= 1);
      await shot("open");
      const choices = row.locator(".ask-option");
      await choices.first().click();
      await row.locator(".face-wait-head").click();
      await expect(choices.first()).toBeHidden();
      await openWait(p, "Keep this layout?");
      r.retained = await choices.first().getAttribute("aria-checked");
      assert.equal(r.retained, "true");
      await choices.first().press("ArrowDown");

      const send = row.getByRole("button", { name: /^Send/ });
      await send.scrollIntoViewIfNeeded();
      r.action = await measure(send);
      assert.ok(r.action.hit && r.action.inView && r.action.h >= 44, JSON.stringify(r.action));
      setFailNextRespond(true);
      await send.click();
      await p.getByText("Fixture offline", { exact: true }).waitFor();
      assert.equal(r.wakes, 0);
      await shot("retry");
      await send.click();
      await expect(waiting(p)).toHaveCount(0);
      assert.equal(r.wakes, 1);
      assert.equal(r.answer.answer, "No");
      assert.equal(chats[1].messages.filter((m) => m.receipt).length, 1);
      assert.equal(interactions.snapshot().length, 0);
      await openAtlas(p);
      await expect(needs).toHaveCount(0);
      r.cleared = true;
      await shot("done");
    },
  );

  // 2. "Needs you" for a group of requests, then for an approval that has to be read to its end
  await runCase(
    () =>
      createFullAppSession({
        id: "needs-you-group-review",
        hostName: "FaceAttention.tsx (group + scroll-gated review)",
        initialState: { chats: atlasChats(), projects: [ATLAS] },
      }),
    async ({ p, r, chats, interactions, shot, pushState, setFailNextRespond, askGroup, askReview }) => {
      const { view } = await askGroup(chats[1]);
      await p.goto("http://localhost/index.html");
      await pushState();
      await openBot(p, "Scout");
      const row = await openWait(p, view.title);
      await shot("group-open");
      const choices = row.locator(".ask-option");
      await choices.first().click();
      await row.locator(".face-wait-head").click();
      await expect(choices.first()).toBeHidden();
      await openWait(p, view.title);
      r.groupRetained = await choices.first().getAttribute("aria-pressed");
      assert.equal(r.groupRetained, "true");
      await choices.nth(1).click();
      await choices.nth(3).click();
      const send = row.getByRole("button", { name: "Send", exact: true });
      setFailNextRespond(true);
      await send.click();
      await p.getByText("Fixture offline", { exact: true }).waitFor();
      await send.click();
      await expect(waiting(p)).toHaveCount(0);
      assert.equal(r.wakes, 1);
      assert.deepEqual(r.answer, [{ answer: "No", wasFreeform: false }, { allow: false }]);

      // Now a protected approval: Allow stays off until its last line was in view.
      await askReview(chats[1]);
      await pushState();
      const script = await openWait(p, "Review full script");
      const allow = script.getByRole("button", { name: "Allow once", exact: true });
      await expect(allow).toBeDisabled();
      r.reviewGated = true;
      await shot("review-gated");
      await script.locator(".decision-pages").press("End");
      await expect(allow).toBeEnabled();
      await allow.scrollIntoViewIfNeeded();
      r.reviewAllowHit = await measure(allow);
      assert.ok(r.reviewAllowHit.hit && r.reviewAllowHit.inView);
      await shot("review-unlocked");
      await allow.click();
      await expect(waiting(p)).toHaveCount(0);
      assert.equal(r.wakes, 2);
      assert.equal(interactions.snapshot().length, 0);
      r.cleared = true;
    },
  );

  // 3. "Needs you" for a task to review: the channel opens the exact task, Main answers it, and a failed send keeps the note
  await runCase(
    () => {
      const now = Date.now();
      let failReview = true;
      return createFullAppSession({
        id: "needs-you-task-review",
        hostName: "FaceAttention.tsx + ChannelPage.tsx + TaskReview.tsx",
        initialState: {
          chats: atlasChats(),
          projects: [ATLAS],
          tasks: [
            {
              id: "t-rev-1",
              title: "Ship telemetry cleanup",
              body: "Prune dead counters",
              status: "review",
              priority: "normal",
              botId: "one",
              projectId: "p1",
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
      await openAtlas(p);
      const needs = channelNeeds(p);
      await expect(needs.locator("li")).toHaveCount(1);
      await shot("channel");
      // Escape in the same moment the panel appears closes it: a quick press isn't lost while it opens.
      await p.evaluate(() => {
        window.escapes = 0;
        new MutationObserver((_, seen) => {
          if (!document.querySelector("aside.task-drawer")) return;
          seen.disconnect();
          window.escapes++;
          (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        }).observe(document.body, { childList: true, subtree: true });
      });
      const open = needs.locator("li", { hasText: "Ship telemetry cleanup" }).getByRole("button", { name: "Open", exact: true });
      await open.click();
      await expect.poll(() => p.evaluate(() => window.escapes)).toBe(1);
      await expect(p.locator("aside.task-drawer")).toHaveCount(0);

      await openAtlas(p);
      await open.click();
      await expect(p.locator("aside.task-drawer")).toContainText("Ship telemetry cleanup");
      await p.keyboard.press("Escape");
      await expect(p.locator("aside.task-drawer")).toHaveCount(0);

      await openBot(p, "Scout");
      const row = await openWait(p, "Ship telemetry cleanup");
      r.launcher = await measure(row.locator(".face-wait-head"));
      assert.ok(r.launcher.hit && r.launcher.inView && r.launcher.overflow <= 1);
      await row.getByRole("button", { name: "Request changes", exact: true }).click();
      const sendBack = row.getByRole("button", { name: "Send back", exact: true });
      await expect(sendBack).toBeDisabled();
      const ta = row.locator("textarea");
      await ta.fill("Keep the latency histogram metric.");
      await shot("open");

      // The note outlives closing the row.
      await row.locator(".face-wait-head").click();
      await expect(ta).toBeHidden();
      await openWait(p, "Ship telemetry cleanup");
      await expect(ta).toHaveValue("Keep the latency histogram metric.");
      r.retained = "true";

      await sendBack.scrollIntoViewIfNeeded();
      r.action = await measure(sendBack);
      assert.ok(r.action.hit && r.action.inView && r.action.h >= 44, JSON.stringify(r.action));
      await sendBack.click();
      // The first call fails and is said in the window's own bar; the button recovers, so a retry works.
      await p.getByText(/Fixture offline/).waitFor();
      await expect(sendBack).toBeEnabled();
      await expect(ta).toHaveValue("Keep the latency histogram metric.");
      await sendBack.click();
      await expect(waiting(p)).toHaveCount(0);
      const reviewCalls = r.calls.filter((c) => c.method === "reviewTask");
      assert.equal(reviewCalls.length, 2);
      assert.deepEqual(reviewCalls[1].args, ["t-rev-1", "changes_requested", "Keep the latency histogram metric."]);
      await openAtlas(p);
      await expect(needs).toHaveCount(0);
      r.cleared = true;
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
      await openWorker(p, "Audit subagent");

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
      await openWorker(p, "Audit subagent");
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
      await goTo(p, "Inspector host");
      await p.locator(".chat-main").first().waitFor();
      // Request was already known when switching to this chat, so no auto-open!
      assert.equal(await p.locator("dialog.frost-sheet[open]").count(), 0);
      await p.locator('.chathead-tools').getByRole("button", {name: "Chat options"}).click();
      await p.getByRole("menuitem", {name: "Agents", exact: true}).click();
      const workerBtn = p.locator(".work-pane button").filter({ hasText: "Diagnostic worker" }).first();
      await workerBtn.waitFor();
      await workerBtn.click();

      const compact = p.locator("section.cw-thread.compact");
      await compact.waitFor();
      // The worker's own record arrives a moment after its page and moves the request down.
      await compact.locator("li.cw-ev.task").waitFor();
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
      await goTo(p, "Tasks");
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
      await goTo(p, "Tasks");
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
          chats: atlasChats(),
          projects: [ATLAS],
          tasks: [
            {
              id: "t-board-1",
              title: "Board review item",
              body: "Approve right from board card.",
              status: "review",
              priority: "normal",
              botId: "one",
              projectId: "p1",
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
              projectId: "p1",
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
      await askQuestion(chats[1]);
      await p.goto("http://localhost/index.html");
      await pushState();
      // A bot's own tasks have no Inbox: what waits is on the bot. A channel's tasks do.
      await openAtlas(p);
      await p.getByRole("tab", { name: "Work", exact: true }).click();
      await p.getByRole("button", { name: "Open board", exact: true }).click();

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
      await p.getByText(/Nothing is waiting on you/).waitFor();
      r.cleared = true;
    },
  );

  await runCase(
    () => createFullAppSession({
      id: "attention-notice",
      hostName: "FaceAttention.tsx (notice and approval)",
      initialState: { settings: facesHome, chats: [makeBaseChat(), makeBaseChat("thread-1")] },
    }),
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
        state.chats = withInboxActions(chats, [{ id: "run", chatId: chats[1].id, status: "Working", a2uiSurfaces: surfaces }]);
        await pushState();
      };
      const list = waiting(p);
      const band = p.locator(".face-band");
      await p.goto("http://localhost/index.html");
      await goHome(p);
      await deliver(notice);
      await expect(band).toHaveAccessibleName("Scout, Planner, Free");
      await openBot(p, "Scout");
      await expect(list).toHaveCount(0);
      await goHome(p);
      await deliver(notice, approval);
      await expect(band).toHaveAccessibleName("Scout, Planner, Needs you");
      await openBot(p, "Scout");
      await openPill(p);
      await expect(list.locator(".face-wait")).toHaveCount(1);
      await expect(list.locator('.face-wait[data-group="decision"] .face-wait-head')).toBeVisible();
      await expect(list).toContainText("Review a decision");
      await expect(list).not.toContainText("Report ready");
      await shot("approval");
      await deliver(notice, { ...approval, acted: { "review:root:approve:publish:0": {} } });
      await expect(list).toHaveCount(0);
      await shot("notice-only");
      await goHome(p);
      await expect(band).toHaveAccessibleName("Scout, Planner, Free");
      assert.equal(r.wakes, 0);
      r.cleared = true;
    },
  );

  // 10. FaceAttention.tsx (Main's list: question + scroll-gated review + task review + workflow approval)
  await runCase(
    () => {
      const now = Date.now();
      const { wf, run } = makeWorkflowFixture(now);
      return createFullAppSession({
        id: "attention-queue",
        hostName: "FaceAttention.tsx (Main's list of what waits)",
        initialState: {
          settings: facesHome,
          chats: [makeBaseChat(), makeBaseChat("thread-1")],
          workflows: [wf],
          workflowRuns: [{ ...run, hostName: "Studio" }],
          tasks: [
            {
              id: "t-att-1",
              title: "Queued review",
              body: "Review from Main.",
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
      await askQuestion(chats[1]);
      await askReview(chats[1]);
      await p.goto("http://localhost/index.html");
      await pushState();
      await goHome(p);
      const band = p.locator(".face-band");
      await expect(band).toHaveAccessibleName("Scout, Planner, Needs you");
      await openBot(p, "Scout");
      const list = waiting(p);
      await openPill(p);
      await expect(list.locator(".face-wait")).toHaveCount(3);
      await list.getByRole("button", { name: "Show 1 more", exact: true }).click();
      await expect(list.locator(".face-wait")).toHaveCount(4);
      r.launcher = await measure(list.locator(".face-wait-head").first());
      assert.ok(r.launcher.hit && r.launcher.inView);
      await shot("start");
      // Listing them answers nothing.
      assert.equal(interactions.snapshot().length, 2);
      assert.equal(r.wakes, 0);

      const openRow = async (title) => {
        const row = list.locator(".face-wait", { has: p.locator(".face-wait-head strong", { hasText: title }) });
        const head = row.locator(".face-wait-head");
        if ((await head.getAttribute("aria-expanded")) !== "true") await head.click();
        await expect(head).toHaveAttribute("aria-expanded", "true");
        await shot(`step-${4 - (await list.locator(".face-wait").count()) + 1}`);
        return row;
      };

      const flow = await openRow("Approve release push");
      await expect(flow).toContainText("Release Gate · Studio");
      await flow.getByLabel("Decision note").fill("Ship it.");
      await flow.getByRole("button", { name: "Approve", exact: true }).click();
      await expect(flow).toHaveCount(0);
      assert.deepEqual(r.calls.at(-1), { method: "workflowRespondApproval", args: ["wfrun-1", "n2", "approved", "Ship it."] });

      const review = await openRow("Queued review");
      await review.getByRole("button", { name: "Approve", exact: true }).click();
      await expect(review).toHaveCount(0);
      assert.deepEqual(r.calls.at(-1), { method: "reviewTask", args: ["t-att-1", "approved", undefined] });
      assert.equal(r.wakes, 0);

      const question = await openRow("Keep this layout?");
      await question.locator(".ask-option").first().click();
      await question.getByRole("button", { name: /^Send/ }).click();
      await expect(question).toHaveCount(0);
      assert.equal(r.wakes, 1);
      assert.equal(r.answer.answer, "Yes");

      const script = await openRow("Review full script");
      const allow = script.getByRole("button", { name: "Allow once", exact: true });
      await expect(allow).toBeDisabled();
      await script.locator(".decision-pages").press("End");
      await expect(allow).toBeEnabled();
      await allow.click();
      await expect(list).toHaveCount(0);
      assert.equal(r.answer.action, "approve");

      await goHome(p);
      await expect(band).toHaveAccessibleName("Scout, Planner, Free");
      assert.equal(r.wakes, 2);
      assert.equal(interactions.snapshot().length, 0);
      r.cleared = true;
    },
  );

  // 11. WorkflowInspector.tsx (Pending approval FrostCard in a flow's Runs)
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
      await openPlace(p, "Flows");
      await p.locator(".flow-open", { hasText: "Release Gate" }).click();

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
          // With a bot on Home, the request is listed in that bot's Main instead of the bar.
          bots: [{ ...makeBot(), hidden: true }],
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
      await openPlace(p, "Channels");
      // app.tsx's hostRequests bar, above the page
      const bannerLauncher = p.locator("main > .shell-request .frost-launcher").first();
      await bannerLauncher.waitFor();
      r.launcher = await measure(bannerLauncher);
      assert.ok(r.launcher.hit && r.launcher.inView && r.launcher.overflow <= 1);
      await shot("launcher");

      // No bot carries it, so it is put aside from the bar itself, and Undo brings it back unanswered.
      const bar = p.locator("main > .shell-request");
      await bar.getByRole("button", { name: "Dismiss this request for today" }).click();
      await expect(bannerLauncher).toHaveCount(0);
      await bar.getByRole("button", { name: "Undo", exact: true }).click();
      await bannerLauncher.waitFor();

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

  // 13. desk/StudioReview.tsx (Review task button + FrostSheet in ChatView header)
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
        hostName: "desk/StudioReview.tsx (ChatView header FrostSheet)",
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
      await goTo(p, "Studio draft");
      // With work open beside it, the chat is at its narrowest and the button must still be free.
      await openWork(p, "Artifacts");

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
      await goTo(p, "Card hosts");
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
      const closed = p.locator(".card-closed");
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

  // 15. CardDismiss.tsx: the app's own way out of a form, an approval and a question that have none
  await runCase(
    () => {
      const now = Date.now();
      const card = (surfaceId, components) => ({ surfaceId, version: "1.0", catalogId: "https://botkins.app/a2ui/catalog/v1.json", dataModel: {}, sendDataModel: true, createdAt: now, updatedAt: now, components });
      const event = (name) => ({ event: { name } });
      const surfaces = [
        card("form", [
          { id: "root", component: "Column", children: ["title", "name", "people", "send"] },
          { id: "title", component: "Text", variant: "h3", text: "Launch dinner details" },
          { id: "name", component: "TextField", label: "Name for the booking", value: { "@path": "/name" } },
          { id: "people", component: "TextField", label: "How many people?", value: { "@path": "/people" } },
          { id: "send", component: "Button", child: "word", variant: "primary", action: event("submit_details") },
          { id: "word", component: "Text", text: "Send details" },
        ]),
        card("approval", [{ id: "root", component: "ApprovalCard", title: "Send the launch email", summary: "Goes to 214 people on the early access list.", approveLabel: "Send it", approveAction: event("approve") }]),
        card("question", [{ id: "root", component: "QuestionCard", questions: [{ id: "q", prompt: "Which cover should the launch page use?", options: [{ id: "a", label: "Harbor at dawn" }, { id: "b", label: "Paper boats" }, { id: "c", label: "Plain blue" }] }] }]),
      ];
      const chat = makeBaseChat("closable-chat", {
        main: false,
        title: "Launch dinner",
        messages: [
          { role: "user", text: "Get the launch ready", time: now - 5000 },
          { role: "assistant", text: "Three things need you.", time: now - 4000, a2uiSurfaces: surfaces },
        ],
      });
      return createFullAppSession({
        id: "chat-card-dismiss",
        hostName: "CardDismiss.tsx (A2uiSurface.tsx in ChatView.tsx)",
        initialState: { chats: [chat] },
        handlers: {
          "chat.a2uiAction": async ([chatId, action], state) => {
            const message = state.chats.find((x) => x.id === chatId).messages.find((m) => m.a2uiSurfaces);
            message.a2uiSurfaces = message.a2uiSurfaces.map((surface) => surface.surfaceId === action.surfaceId
              ? { ...surface, state: "dismissed", ...(surface.surfaceId === "approval" && { declined: true }) } : surface);
            return { state, result: { ok: true, route: "builtin" } };
          },
        },
      });
    },
    async ({ p, r, shot }) => {
      await p.goto("http://localhost/index.html");
      await goTo(p, "Launch dinner");
      await p.locator(".chat-main").first().waitFor();
      const dialog = p.locator("dialog.frost-sheet[open]");
      const lines = [];
      for (const [id, title, say, said] of [
        ["form", "Launch dinner details", "Not now", "Dismissed."],
        ["approval", "Send the launch email", "Decline", "Declined."],
        ["question", "Which cover should the launch page use?", "Not now", "Dismissed."],
      ]) {
        await p.locator(`[data-response-id="surface:${id}"]`).click();
        const dialogState = await checkDialog(p, r);
        r.dialog ??= dialogState.dialog;
        await expect(dialog.locator(".card-dismiss button")).toHaveText(say);
        await shot(`${id}-open`);
        await dialog.getByRole("button", { name: say, exact: true }).click();
        await dialog.waitFor({ state: "hidden" });
        lines.push(`${title} ${said}`);
        await expect(p.locator(".card-closed [role=status]")).toHaveText(lines);
        await shot(`${id}-closed`);
      }
      assert.deepEqual(r.calls.filter((c) => c.method === "chat.a2uiAction").map((c) => c.args), ["form", "approval", "question"].map((id) =>
        ["closable-chat", { version: "1.0", surfaceId: id, sourceComponentId: "botkins:dismiss", name: "dismiss" }]));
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
    settings: { ...defaultSettings, onboarded: true, aiSharing: "allow" },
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

  // Main's list answers in its row, with no dialog, so it has a case of its own.
  {
    const r = { id: "compact-face-attention", host: "FaceAttention.tsx (360x640 dark 1.35x)", mode: "compact-dark-135", errors: [], screenshots: [] };
    rows.push(r);
    const errBefore = compactErrors.length;
    const answers = () => compactCalls.filter((c) => c.method === "respond");
    const fits = async (loc, what) => {
      await loc.scrollIntoViewIfNeeded();
      const m = await measure(loc);
      assert.ok(m.hit && m.inView && m.h >= 44 && m.overflow <= 1, `${what}: ${JSON.stringify(m)}`);
      return m;
    };
    try {
      await compactPage.evaluate((s) => window.mountAlt(s), { host: "face-attention", state: makeCompactState({ tasks: [baseReviewTask] }) });
      const list = compactPage.locator(".face-attention");
      const row = list.locator(".face-wait", { hasText: baseReq.title });
      const head = row.locator(".face-wait-head");
      await head.waitFor();
      r.trigger = await fits(head, "row");
      if ((await head.getAttribute("aria-expanded")) !== "true") await head.click();
      await expect(head).toHaveAttribute("aria-expanded", "true");
      await compactPage.screenshot({ path: `${out}/${r.id}-open.png` });
      r.screenshots.push(`${r.id}-open.png`);

      // Put aside and brought back: nothing is answered.
      const dismiss = row.getByRole("button", { name: `Dismiss ${baseReq.title} for today` });
      r.dismiss = await fits(dismiss, "Dismiss");
      await dismiss.click();
      await expect(row).toHaveCount(0);
      const undo = list.getByRole("button", { name: "Undo", exact: true });
      r.undo = await fits(undo, "Undo");
      await compactPage.screenshot({ path: `${out}/${r.id}-dismissed.png` });
      r.screenshots.push(`${r.id}-dismissed.png`);
      await undo.click();
      await expect(row).toHaveCount(1);
      assert.equal(answers().length, 0);

      if ((await head.getAttribute("aria-expanded")) !== "true") await head.click();
      const option = row.locator(".ask-option").first();
      await fits(option, "option");
      await option.click();
      const send = row.getByRole("button", { name: /^Send/ });
      r.action = await fits(send, "Send");
      r.listOverflow = await list.evaluate((el) => el.scrollWidth - el.clientWidth);
      r.pageOverflow = await compactPage.evaluate(() => Math.round(document.documentElement.scrollWidth - document.documentElement.clientWidth));
      assert.ok(r.listOverflow <= 1 && r.pageOverflow <= 1, `overflow: list ${r.listOverflow}, page ${r.pageOverflow}`);
      await send.click();
      await expect.poll(() => answers().length).toBe(1);
      assert.equal(answers()[0].args[0], baseReq.id);
      r.errors = compactErrors.slice(errBefore);
    } catch (e) {
      r.errors = compactErrors.slice(errBefore);
      r.failure = (e instanceof Error ? e.message : String(e)).slice(0, 420);
      console.error("FAIL", r.id, r.failure, r.errors);
      try {
        await compactPage.screenshot({ path: `${out}/${r.id}-error.png` });
      } catch {}
    } finally {
      saveResults();
    }
  }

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
        const controls = await header.locator(".segmented").boundingBox();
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
