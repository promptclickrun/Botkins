// Mount the real Inbox, RequestPanel and avatar kit without Electron or a live workspace.
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { chromium, expect } from "@playwright/test";
import { build, normalizePath } from "vite";
import config from "../vite.config.mjs";

// Use the production Vite transforms for import.meta.glob and the virtual avatar kit.
const entry = normalizePath(fileURLToPath(new URL("../src/inbox-smoke.tsx", import.meta.url)));
const { output } = await build({
  ...config, configFile: false, root: fileURLToPath(new URL("../", import.meta.url)), logLevel: "error",
  build: { write: false, target: "esnext", minify: false, assetsInlineLimit: Infinity, rollupOptions: { input: entry, output: { inlineDynamicImports: true } } },
  plugins: [...config.plugins, { name: "inbox-smoke", resolveId: id => id === entry ? entry : null, load: id => id !== entry ? null : `
    import { createRoot } from "react-dom/client";
    import Inbox, { inboxCount } from "./Inbox";
    import { useInboxDismissals } from "./useInboxDismissals";
    import { useInboxDay } from "./useInboxDay";
    import { applyAppearance } from "./appearance";
    import "glisse/styles.css";
    import "./style.css";
    import "./glisse.css";
    import "./ui/liquid-glass/liquid-glass.css";
    import "./ui.css";
    import "./sidebar.css";
    import "./redo.css";
    import "./desk/desktop.css";
    let root = createRoot(document.querySelector("main"));
    function Badge({ state }) {
      const day = useInboxDay();
      const { dismissed } = useInboxDismissals(state, day);
      return <output hidden data-count>{inboxCount(state, day, dismissed)}</output>;
    }
    window.remount = () => { root.unmount(); root = createRoot(document.querySelector("main")); };
    window.draw = state => {
      window.current = state;
      window.count = inboxCount(state);
      root.render(<><Badge state={state} /><Inbox state={state} sheetOpen={state.sheetOpen} openTask={t => window.events.push(t.id)} openChat={(id, at) => window.events.push(at == null ? id : [id, at])}
        openMain={b => window.events.push(b.id)} newChat={() => window.events.push("chat")} newGroup={() => window.events.push("group")}
        newTodo={() => window.events.push("todo")}
        openProject={id => window.events.push(id)} fail={e => { throw e }} back={() => {}} openActivity={() => {}} /></>);
    };
    window.appearance = theme => applyAppearance({ theme, colorTheme: "ink", contrast: 0, textSize: "default", font: "system", bubble: "theme" });
    window.appearance("light");` }],
});

const now = Date.now();
const bot = { id: "b", name: "Scout", role: "Trip planner" };
const chat = { id: "thread", title: "Weekend", unread: true, botId: bot.id, projectId: "coast", messages: [
  { role: "assistant", text: "The tickets are ready.", runId: "tickets" },
  { role: "assistant", text: "Not this turn", runId: "other" },
] };
const base = { time: now, botId: bot.id, chatId: chat.id };
const question = { ...base, id: "q", kind: "question", title: "Which train?", freeform: true,
  summary: "Both trains arrive before check-in.", options: [{ label: "Morning", description: "Arrives at 10:20" }, { label: "Afternoon", description: "Arrives at 1:30" }] };
const permission = { ...base, id: "a", time: now - 1, kind: "permission", title: "Read schedule?", remember: "reading" };
const review = { id: "review", botId: bot.id, title: "Review itinerary", status: "review", review: "person", result: "Two days on the coast.", updatedAt: now - 3, chatId: "planning" };
const tickets = { id: "tickets-task", status: "done", chatId: chat.id, result: "The tickets are ready.", updatedAt: now };
const state = {
  settings: { showUpdates: true },
  requests: [question, permission].map(item => ({ ...item, chatId: "planning" })), bots: [bot], chats: [chat, { ...chat, id: "planning", unread: false, messages: [] }], tasks: [review, tickets], projects: [{ id: "coast", name: "Coast weekend" }],
  streams: {}, intents: {}, runs: [{ id: "tickets", status: "Completed", title: "Train tickets", time: now, chatId: chat.id }],
};
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || chromium.executablePath() });
try {
  const page = await browser.newPage({ viewport: { width: 1163, height: 922 }, offline: true, reducedMotion: "reduce" });
  page.setDefaultTimeout(4000);
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  page.on("console", m => { if (m.type() === "error") errors.push(m.text()); });
  // An isolated origin exercises the real viewer's local storage, without a server.
  await page.route("**/*", route => route.fulfill({ contentType: "text/html", body: '<!doctype html><title>Inbox</title><main style="height:100vh;display:flex;flex-direction:column"></main>' }));
  await page.goto("http://localhost/inbox");
  await page.evaluate(() => {
    window.events = [];
    window.botkins = {
      respond: async (id, reply) => {
        if (window.rejectOnce) { window.rejectOnce = false; throw new Error("Try sending again"); }
        window.events.push([id, reply]);
      },
      workflowRespondApproval: async (...args) => window.events.push(args),
      savedCredentials: async () => ({ entries: [] }),
      reviewTask: async (...args) => window.events.push(args),
      setBotFlags: async (id, patch) => window.draw({ ...window.current, bots: window.current.bots.map(b => b.id === id ? { ...b, ...patch } : b) }),
    };
  });
  await page.addStyleTag({ content: output.find(f => f.fileName.endsWith(".css")).source });
  await page.evaluate(async code => {
    const url = URL.createObjectURL(new Blob([code], { type: "text/javascript" }));
    try { await import(url); } finally { URL.revokeObjectURL(url); }
  }, output.find(f => f.type === "chunk").code);
  assert.deepEqual(errors, []);
  const shot = async name => { if (process.env.INBOX_SHOTS) await page.screenshot({ path: `${process.env.INBOX_SHOTS}/${name}.png` }); };
  const draw = patch => page.evaluate(s => window.draw(s), { ...state, ...patch });
  const button = name => page.getByRole("button", { name, exact: typeof name === "string" });
  const input = page.getByRole("textbox");
  await draw({});
  await expect(page.getByRole("heading", { name: "Inbox" })).toBeVisible();
  const sections = () => page.locator(".inbox section[aria-label]:not(.request-panel)").evaluateAll(nodes => nodes.map(n => n.ariaLabel));
  assert.deepEqual((await sections()).slice(0, 3), ["Needs you", "Optional", "Your bots"]);
  const needs = page.getByRole("region", { name: "Needs you" });
  const optional = page.getByRole("region", { name: "Optional" });
  const category = name => needs.getByRole("button", { name });
  const away = optional.getByRole("button", { name: /While you were away/ });
  await expect(category(/Approvals/)).toContainText("1");
  await expect(category(/Questions/)).toContainText("1");
  await expect(category(/Tasks/)).toContainText("1");
  await expect(away).toBeVisible();
  await expect(button("Clear all 1")).toBeVisible();
  await expect(input).toHaveCount(0);
  await shot("wide");
  await category(/Approvals/).press("ArrowDown");
  await expect(category(/Questions/)).toBeFocused();
  await category(/Questions/).press("Enter");
  await expect(page.getByRole("dialog").getByText(question.title, { exact: true })).toBeVisible();
  await button("Skip for now").click();
  await expect(category(/Questions/)).toBeFocused();
  await button("New").click();
  await expect(page.getByRole("menuitem")).toHaveText(["Chat", "Group chat", "To do"]);
  await shot("menu");
  await button("New").click();
  await expect(page.getByRole("menu")).toHaveCount(0);
  await button("New").press("Enter");
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  assert.deepEqual(await page.evaluate(() => window.events.splice(0)), ["todo"]);
  assert.equal(await page.evaluate(() => window.count), 3);
  await button("Respond").click();
  await expect(page.getByText("1 of 3", { exact: true })).toBeVisible();
  await expect(page.getByRole("dialog").getByText(chat.title, { exact: true })).toBeVisible();
  const material = await page.getByRole("dialog").evaluate(el => {
    const style = getComputedStyle(el);
    return { tint: style.backgroundColor, blur: style.backdropFilter, bottom: innerHeight - el.getBoundingClientRect().bottom };
  });
  assert.match(material.tint, /[ /]0\.52\)/);
  assert.match(material.blur, /blur\(17px\)/);
  assert.ok(material.bottom >= 0 && material.bottom <= 12);
  await page.getByRole("radio", { name: /Morning/ }).click();
  await shot("question");
  await input.pressSequentially("jk");
  await expect(input).toHaveValue("jk");
  const next = { ...question, id: "next", title: "Which ferry?", time: now + 1 };
  await draw({ requests: [next, question, permission] });
  await expect(page.getByText("Which ferry?")).toHaveCount(0);
  await expect(input).toHaveValue("jk");
  await input.fill("morning");
  await page.evaluate(() => { window.rejectOnce = true; });
  await button("Send to Scout").click();
  await expect(page.getByText("Try sending again")).toBeVisible();
  await expect(input).toHaveValue("morning");
  await button("Send to Scout").click();
  await expect(page.getByText("Sent", { exact: true })).toBeVisible();
  await expect(page.getByText("1 of 3", { exact: true })).toBeVisible();
  await draw({ requests: [next, permission] });
  await expect(page.getByText("2 of 3", { exact: true })).toBeVisible();
  const always = page.getByRole("checkbox");
  await always.check();
  await button("Skip for now").click();
  await expect(page.getByText(review.result)).toBeVisible();
  await page.keyboard.press("k");
  await expect(always).not.toBeChecked();
  assert.equal(await always.evaluate(el => getComputedStyle(el.parentElement).display), "flex");
  await button("Deny").click();
  await draw({ requests: [next, { ...permission, id: "b" }] });
  await expect(page.getByText("3 of 3", { exact: true })).toBeVisible();
  await expect(page.getByText(review.result)).toBeVisible();
  await button("Request changes").click();
  await input.fill("Add the ferry.");
  await button("Send back").click();
  await expect(page.getByText("3 of 3", { exact: true })).toBeVisible();
  await draw({ requests: [next, { ...permission, id: "b" }], tasks: [tickets] });
  await expect(button("Respond")).toBeVisible();
  await expect(page.locator("[data-count]")).toHaveText("2");
  await category(/Approvals/).click();
  await shot("approval");
  await button("Approve").click();
  await draw({ requests: [], tasks: [tickets] });
  await expect(button("Skip for now")).toHaveCount(0);
  await away.click();
  await button(/^Train tickets/).click();
  await expect(page.getByText("The tickets are ready.")).toBeVisible();
  await expect(page.getByText("Not this turn")).toHaveCount(0);
  await button("Open thread").click();
  await button("Open channel").click();
  await button("View task").click();
  assert.deepEqual(await page.evaluate(() => window.events), [
    ["q", { action: "answer", value: "morning" }], ["a", { action: "deny" }],
    ["review", "changes_requested", "Add the ferry."], ["b", { action: "approve" }], "thread", "coast", "tickets-task",
  ]);
  await button("Back to Inbox").click();
  await expect(button(/^Train tickets/)).toBeFocused();
  await draw({ requests: [] });
  await button("Show decisions only").click();
  await expect(optional).toHaveCount(0);
  await page.setViewportSize({ width: 390, height: 730 });
  await page.evaluate(() => window.appearance("dark"));
  await category(/Tasks/).press("ArrowRight");
  await expect(page.getByText(review.result)).toBeVisible();
  await shot("small");
  await button("Close review").click();
  await expect(category(/Tasks/)).toBeFocused();
  assert.equal(await page.evaluate(() => document.body.scrollWidth), 390);
  await button("Show decisions only").click();
  await draw({ requests: [], tasks: [], runs: [] });
  await expect(button(/Scout, Main chat/)).toBeVisible();
  assert.equal((await sections())[0], "Your bots");
  await expect(page.getByRole("heading", { name: "Needs you" })).toHaveCount(0);
  await draw({ requests: [], tasks: [], runs: [{ ...state.runs[0], status: "Working", todos: [{ status: "done" }, { status: "in_progress" }] }], streams: { thread: "Checking departures " } });
  await expect(button(/Train tickets/)).toContainText("1 of 2 steps");
  await button(/Train tickets/).click();
  await expect(page.getByText("Checking departures", { exact: true })).toBeVisible();
  await draw({ requests: [], tasks: [], streams: { thread: "Another turn" } });
  await expect(page.getByText("The tickets are ready.")).toBeVisible();
  await expect(page.getByText("Another turn")).toHaveCount(0);
  await draw({ requests: [], tasks: [{ ...review, review: "auto", gate: { kind: "person_approval", reason: "setup", waitingOn: [{ kind: "person", id: "owner" }] } }], runs: [] });
  await button("Respond").click();
  await expect(button("Approve")).toHaveCount(0);
  await button("Respond").click();
  assert.equal(await page.evaluate(() => window.events.at(-1)), review.id);
  const form = { ...base, id: "form", kind: "form", title: "Pick a stop", schema: { properties: { stop: { type: "string" } } } };
  const nextForm = { ...form, id: "next-form", title: "Station" };
  await draw({ requests: [form, nextForm], tasks: [], runs: [] });
  await button("Respond").click();
  await input.fill("A");
  await draw({ requests: [nextForm], tasks: [], runs: [] });
  await expect(input).toHaveValue("");
  await input.fill("B");
  await button("Send answer").click();
  assert.deepEqual(await page.evaluate(() => window.events.at(-1)), ["next-form", { action: "accept", content: { stop: "B" } }]);
  // No values are entered in protected inputs. Only the standard request panel can submit them.
  await draw({ requests: [{ ...base, id: "private", kind: "secure", title: "Private field", fields: [{ kind: "password", key: "value", label: "Private" }] }], tasks: [], runs: [] });
  await button("Respond").click();
  const secure = page.getByRole("region", { name: "Secure input request" });
  await expect(secure.locator('input[type="password"]')).toBeVisible();
  await expect(button("Allow this use")).toBeVisible();
  await draw({ requests: [{ ...permission, id: "script", review: true, detail: "Review the full operation" }], tasks: [], runs: [] });
  await category(/Approvals/).click();
  await expect(page.getByText("Review the full operation")).toBeVisible();
  await button("Allow once").click();
  assert.deepEqual(await page.evaluate(() => window.events.at(-1)), ["script", { action: "approve", reviewed: true }]);
  const approval = { id: "wf", workflowName: "Trip", workflowId: "flow", status: "waiting_approval", pendingApproval: { nodeId: "confirm", label: "Publish", requestedAt: now } };
  await draw({ requests: [], tasks: [], runs: [], workflowRuns: [approval] });
  await category(/Approvals/).click();
  await input.fill("Not yet");
  await button("Reject").click();
  assert.deepEqual(await page.evaluate(() => window.events.at(-1)), ["wf", "confirm", "rejected", "Not yet"]);
  const second = { ...bot, name: "Fern", id: "f" };
  const clear = { requests: [], tasks: [], bots: [bot, second] };
  await draw(clear);
  await expect(button(/Fern, Main chat/)).toHaveCount(0);
  await button("Edit pinned bots").click();
  await button("Pin Fern").click();
  await expect(button("Unpin Fern")).toBeVisible();
  await button("Done").click();
  await expect(button(/Scout, Main chat/)).toHaveCount(0);
  await button("Edit pinned bots").click();
  await button("Pin Scout").click();
  await button("Done").click();
  const names = () => page.locator(".inbox-bot").evaluateAll(nodes => nodes.map(n => n.ariaLabel));
  await button(/Scout, Main chat/).press("Alt+ArrowRight");
  assert.deepEqual(await names(), ["Fern, Main chat", "Scout, Main chat"]);
  await page.evaluate(() => { window.remount(); window.draw(window.current); });
  await expect(button(/Fern, Main chat/)).toBeVisible();
  assert.deepEqual(await names(), ["Fern, Main chat", "Scout, Main chat"]);
  await button(/Fern, Main chat/).dragTo(button(/Scout, Main chat/));
  assert.deepEqual(await names(), ["Scout, Main chat", "Fern, Main chat"]);
  const updates = page.getByRole("region", { name: "While you were away" });
  await away.click();
  await updates.locator(".inbox-item").press("j");
  await expect(page.locator(".inbox-reader")).toHaveCount(0);
  await button("Clear Train tickets").click();
  await expect(updates).toHaveCount(0);
  await button("Undo").click();
  await away.click();
  const box = await updates.locator(".inbox-item").boundingBox();
  await page.mouse.move(box.x + box.width - 10, box.y + 25);
  await page.mouse.down();
  await page.mouse.move(box.x + 10, box.y + 25, { steps: 8 });
  await page.mouse.up();
  await expect(optional).toHaveCount(0);
  await page.evaluate(() => { window.remount(); window.draw(window.current); });
  await expect(button(/Fern, Main chat/)).toBeVisible();
  await expect(optional).toHaveCount(0);
  await draw({ ...clear, profile: { profile: { profileId: "another" } } });
  await expect(away).toBeVisible();
  await draw({ ...clear, requests: Array.from({ length: 27 }, (_, i) => ({ ...permission, id: String(i) })) });
  await expect(category(/Approvals/)).toContainText("27");
  await expect(button("Respond")).toBeVisible();
  await expect(page.locator("[data-count]")).toHaveText("27");
  await expect(page.locator(".request-panel")).toHaveCount(0);
  assert.equal(await page.evaluate(() => window.count), 27);
  await expect(optional).toHaveCount(0);

  // The two Chat cards rows have different actions. Neither clearing nor Undo answers anything.
  const legacy = { key: "old", kind: "action", time: now, at: 0 };
  const card = { key: "draft", kind: "form", time: now, at: 1, optional: true, revision: 1 };
  const other = { ...card, key: "choice", kind: "question" };
  // The unread ticket update in this fixture is a separate, later turn than both cards.
  const mixed = { ...clear, profile: { profile: { profileId: "mixed" } }, requests: state.requests,
    runs: [{ ...state.runs[0], id: "later-tickets", time: now + 1 }] };
  const withCards = (...inboxActions) => ({ ...mixed, chats: [{ ...chat, inboxActions: [legacy, ...inboxActions] }, state.chats[1]] });
  await draw(withCards(card, other));
  await expect(button("Respond")).toBeVisible();
  await expect(page.locator("[data-count]")).toHaveText("3");
  await expect(button("Clear all 3")).toBeVisible();
  const suggestions = optional.getByRole("button", { name: /Chat cards/ });
  await expect(suggestions).toContainText("2");
  await category(/Chat cards/).click();
  await button("Open request").click();
  assert.deepEqual(await page.evaluate(() => window.events.at(-1)), [chat.id, 0]);
  await button("Close review").click();
  await suggestions.click();
  await button(/^Complete a form/).click();
  await button("Open request").click();
  assert.deepEqual(await page.evaluate(() => window.events.at(-1)), [chat.id, 1]);
  await page.evaluate(() => { window.events = []; });
  await button("Clear all 2").click();
  await expect(away).toBeVisible();
  await button("Undo").click();
  await suggestions.click();
  await button(/^Clear Complete a form/).click();
  await button("Back to Optional").click();
  await category(/Questions/).click();
  // Optional items stay inert while a modal review owns the draft.
  await expect(page.getByRole("radio", { name: /Morning/ })).toBeVisible();
  await input.fill("Unsent draft");
  assert.equal(await input.evaluate(el => !!el.closest("dialog:modal")), true);
  await draw({ ...withCards(card, other), sheetOpen: true });
  await expect(page.locator("dialog:modal")).toHaveCount(0);
  await draw(withCards(card, other));
  await expect(input).toBeVisible();
  await expect(input).toHaveValue("Unsent draft");
  await button("Close review").click();
  await button("Clear all 2").click();
  await expect(optional).toHaveCount(0);
  await draw(withCards(card, other, { ...other, key: "new" }));
  await expect(button("Clear all 1")).toBeVisible();
  await button("Undo").click();
  await expect(button("Clear all 3")).toBeVisible();
  await expect(suggestions).toContainText("2");
  await draw(withCards({ ...card, revision: 2 }, other, { ...other, key: "new" }));
  await expect(suggestions).toContainText("3");
  await button("Clear all 4").click();
  await draw({ ...withCards(card, other), team: { me: { memberId: "viewer", role: { perms: { agents: ["view", "chat"], chats: ["view"], today: ["view"] } } } } });
  await expect(button("Respond")).toBeVisible();
  await expect(page.locator("[data-count]")).toHaveText("1");
  await expect(button("Undo")).toHaveCount(0);
  await expect(input).toHaveCount(0);
  await expect(away).toBeVisible();
  await expect(suggestions).toHaveCount(0);
  await draw(withCards(card, other));
  await expect(button("Respond")).toBeVisible();
  await expect(page.locator("[data-count]")).toHaveText("3");
  await expect(optional).toHaveCount(0);
  assert.deepEqual(await page.evaluate(() => window.events), []);

  // Large snapshots must stay cleared on remount, including items cleared before this batch.
  const many = Array.from({ length: 2001 }, (_, i) => ({ ...card, key: `bulk-${i}` }));
  await draw(withCards(card, ...many));
  await button("Clear all 2001").click();
  await expect(optional).toHaveCount(0);
  await page.evaluate(() => { window.remount(); window.draw(window.current); });
  await expect(button("Respond")).toBeVisible();
  await expect(page.locator("[data-count]")).toHaveText("3");
  await expect(optional).toHaveCount(0);
  // No unread copy of the same card survives a dismissal. A real later reply still appears.
  const original = { ...withCards(), requests: [], runs: state.runs, profile: { profile: { profileId: "same-turn" } } };
  await draw(original);
  await expect(away).toHaveCount(0);
  await button("Select").click();
  await button("Select all").click();
  await button("Dismiss 1").click();
  await expect(needs).toHaveCount(0);
  await expect(away).toHaveCount(0);
  await draw({ ...original, runs: mixed.runs });
  await expect(away).toBeVisible();
  // One permission and one of two sibling cards. No response, no request dismissal, no chat jump.
  const badge = page.locator("[data-count]");
  const vote = { key: "vote", kind: "approval", time: now, revision: now };
  const queue = { ...withCards(vote), profile: { profile: { profileId: "selection" } }, workflowRuns: [approval] };
  await draw(queue);
  await expect(badge).toHaveText("5");
  await category(/Chat cards/).click();
  await button("Dismiss from Inbox").click();
  await button("Cancel").click();
  await expect(badge).toHaveText("5");
  await button("Dismiss from Inbox").click();
  await button("Dismiss item").click();
  await expect(category(/Chat cards/)).toHaveCount(0);
  await expect(badge).toHaveText("4");
  await button("Undo").click();
  await expect(badge).toHaveText("5");
  await button("Select").click();
  const pick = name => page.getByRole("checkbox", { name });
  await pick(/Read schedule/).check();
  await pick(/Review a decision/).check();
  await shot("selection");
  await button("Dismiss 2").click();
  await expect(category(/Approvals/)).toContainText("1");
  await expect(badge).toHaveText("3");
  await page.evaluate(() => { window.remount(); window.draw(window.current); });
  await expect(badge).toHaveText("3");
  await expect(button("Undo")).toHaveCount(0);
  await button("Select").click();
  await button("Select all").click();
  await button("Deselect all").click();
  await expect(button("Dismiss 0")).toBeDisabled();
  await button("Select all").click();
  const arrived = { ...queue, requests: [next, ...queue.requests] };
  await draw(arrived);
  await expect(badge).toHaveText("4");
  await button("Dismiss 3").click();
  await expect(badge).toHaveText("1");
  await expect(category(/Questions/)).toContainText("1");
  await draw(queue);
  await expect(badge).toHaveText("0");
  await expect(needs).toHaveCount(0);
  await expect(away).toBeVisible();
  await draw({ ...queue, profile: mixed.profile });
  await expect(badge).toHaveText("5");
  await draw(queue);
  await expect(badge).toHaveText("0");
  await button("Restore dismissed (5)").click();
  await expect(badge).toHaveText("5");
  await category(/Questions/).click();
  await input.fill("Unsent answer");
  await button("Dismiss from Inbox").click();
  await page.keyboard.press("Escape");
  await expect(input).toHaveValue("Unsent answer");
  await button("Close review").click();
  const only = { ...queue, chats: [{ ...chat, inboxActions: [vote] }], requests: [], workflowRuns: [] };
  await draw(only);
  await button("Select").click();
  await button("Select all").click();
  await draw({ ...only, chats: [{ ...chat, inboxActions: [{ ...vote, revision: now + 1 }] }] });
  await expect(page.locator("dialog:modal")).toHaveCount(0);
  await expect(badge).toHaveText("1");
  const privateRow = { ...base, id: "secure-1", kind: "secure", title: "Private label" };
  await draw({ ...only, requests: [privateRow] });
  await button("Select").click();
  await expect(pick(/Secure input/)).toHaveCount(1);
  await expect(page.getByText("Private label")).toHaveCount(0);
  await button("Cancel").click();
  // Same workflow, same run id on two computers. Rejoining must never grow the batch.
  const unified = state => ({ ...only, chats: [], remote: { unified: true, localServerId: "a", unifiedHosts: [{ id: "b", state }] },
    workflowRuns: [{ ...approval, hostId: "local", hostName: "Studio" },
      { ...approval, hostId: "b", hostName: "Laptop", id: "rh~b~wf", workflowId: "rh~b~flow" }] });
  await draw(unified("online"));
  await expect(badge).toHaveText("2");
  await button("Select").click();
  await expect(pick(/Publish.*Studio/)).toHaveCount(1);
  await pick(/Publish.*Laptop/).check();
  await draw(unified("offline"));
  await expect(button("Dismiss 0")).toBeDisabled();
  await pick(/Publish.*Studio/).check();
  await draw(unified("online"));
  await expect(badge).toHaveText("2");
  await expect(pick(/Publish.*Laptop/)).toHaveCount(0);
  await button("Dismiss 1").click();
  await expect(badge).toHaveText("1");
  await button("Select").click();
  await expect(pick(/Publish.*Laptop/)).not.toBeChecked();
  await button("Cancel").click();
  const prefs = await page.evaluate(() => Object.keys(localStorage).filter(k => k.includes("inbox.dismissed.")).map(k => localStorage[k]));
  assert.doesNotMatch(JSON.stringify(prefs), /Unsent answer|Read schedule|Private label|Which train/);
  assert.deepEqual(await page.evaluate(() => window.events), []);
  assert.deepEqual(errors, []);
  console.log("Inbox: grouped review, approvals, history, routes, keyboard, dismiss/restore, optional clear/undo, scope and narrow layout passed");
} finally {
  await browser.close();
}
