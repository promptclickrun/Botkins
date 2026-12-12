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
    import { applyAppearance } from "./appearance";
    import "glisse/styles.css";
    import "./style.css";
    import "./glisse.css";
    import "./ui/liquid-glass/liquid-glass.css";
    import "./ui.css";
    import "./sidebar.css";
    import "./redo.css";
    const root = createRoot(document.querySelector("main"));
    window.draw = state => {
      window.count = inboxCount(state);
      root.render(<Inbox state={state} openTask={t => window.events.push(t.id)} openChat={id => window.events.push(id)}
        openProject={id => window.events.push(id)} fail={e => { throw e }} back={() => {}} openActivity={() => {}} />);
    };
    window.appearance = theme => applyAppearance({ theme, colorTheme: "ink", contrast: 0, textSize: "default", font: "system", bubble: "theme" });
    window.appearance("light");` }],
});

const now = Date.now();
const bot = { id: "b", name: "Scout", role: "Trip planner" };
const chat = { id: "thread", title: "Weekend", botId: bot.id, projectId: "coast", messages: [
  { role: "assistant", text: "The tickets are ready.", runId: "tickets" },
  { role: "assistant", text: "Not this turn", runId: "other" },
] };
const base = { time: now, botId: bot.id, chatId: chat.id };
const question = { ...base, id: "q", kind: "question", title: "Which train?", freeform: true,
  summary: "Both trains arrive before check-in.", options: [{ label: "Morning", description: "Arrives at 10:20" }, { label: "Afternoon", description: "Arrives at 1:30" }] };
const permission = { ...base, id: "a", time: now - 1, kind: "permission", title: "Read schedule?", remember: "reading" };
const review = { id: "review", botId: bot.id, title: "Review itinerary", status: "review", review: "person", result: "Two days on the coast.", updatedAt: now - 3, chatId: chat.id };
const state = {
  requests: [question, permission], bots: [bot], chats: [chat], tasks: [review], projects: [{ id: "coast", name: "Coast weekend" }],
  streams: {}, intents: {}, runs: [{ id: "tickets", status: "Completed", title: "Train tickets", time: now, chatId: chat.id }],
};
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || chromium.executablePath() });
try {
  const page = await browser.newPage({ viewport: { width: 1163, height: 922 }, offline: true, reducedMotion: "reduce" });
  page.setDefaultTimeout(4000);
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  page.on("console", m => { if (m.type() === "error") errors.push(m.text()); });
  await page.setContent('<title>Inbox</title><main style="height:100vh;display:flex;flex-direction:column"></main>');
  await page.evaluate(() => {
    window.events = [];
    window.botkins = {
      respond: async (id, reply) => window.events.push([id, reply]),
      reviewTask: async (...args) => window.events.push(args),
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
  await shot("wide");
  assert.equal(await page.evaluate(() => window.count), 3);
  await page.getByRole("radio", { name: /Morning/ }).click();
  await shot("question");
  await input.pressSequentially("jk");
  await expect(input).toHaveValue("jk");
  const next = { ...question, id: "next", title: "Which ferry?", time: now + 1 };
  await draw({ requests: [next, question, permission] });
  await expect(button(/Which ferry/)).toBeVisible();
  await expect(input).toHaveValue("jk");
  await draw({ requests: [next, permission] });
  await expect(button("Deny")).toBeVisible();
  await page.keyboard.press("k");
  await expect(input).toHaveValue("");
  await input.fill("morning");
  await button("Send to Scout").click();
  await button("Next item").click();
  const always = page.getByRole("checkbox");
  await always.check();
  await button("Next item").click();
  await button("Previous item").click();
  await expect(always).not.toBeChecked();
  assert.equal(await always.evaluate(el => getComputedStyle(el.parentElement).display), "flex");
  await button("Deny").click();
  await draw({ requests: [{ ...permission, id: "b" }] });
  await button(/Read schedule/).click();
  await shot("approval");
  await button("Approve").click();
  await draw({ requests: [] });
  await expect(page.getByText(review.result)).toBeVisible();
  await button("Request changes").click();
  await input.fill("Add the ferry.");
  await button("Send back").click();
  await button("Next item").click();
  await expect(page.getByText("The tickets are ready.")).toBeVisible();
  await expect(page.getByText("Not this turn")).toHaveCount(0);
  await button("Open thread").click();
  await button("Open project").click();
  await button("View task").click();
  assert.deepEqual(await page.evaluate(() => window.events), [
    ["next", { action: "answer", value: "morning" }], ["a", { action: "deny" }], ["b", { action: "approve" }],
    ["review", "changes_requested", "Add the ferry."], "thread", "coast", "review",
  ]);
  await page.keyboard.press("j");
  await expect(page.getByText(review.result)).toBeVisible();
  await button("Show decisions only").click();
  await expect(button(/Train tickets/)).toHaveCount(0);
  await page.setViewportSize({ width: 390, height: 730 });
  await page.evaluate(() => window.appearance("dark"));
  await button(/Review itinerary/).click();
  await expect(page.getByText(review.result)).toBeVisible();
  await shot("small");
  await button("Back to Inbox").click();
  await expect(button(/Review itinerary/)).toBeFocused();
  assert.equal(await page.evaluate(() => document.body.scrollWidth), 390);
  await button("Show decisions only").click();
  await draw({ requests: [], tasks: [], runs: [] });
  await expect(page.getByRole("status")).toHaveText("Your inbox is clear.");
  await draw({ requests: [], tasks: [], runs: [{ ...state.runs[0], status: "Working" }], streams: { thread: "Checking departures" } });
  await button(/Train tickets/).click();
  await expect(page.getByText("Checking departures", { exact: true })).toBeVisible();
  await draw({ requests: [], tasks: [], streams: { thread: "Another turn" } });
  await expect(page.getByText("The tickets are ready.")).toBeVisible();
  await expect(page.getByText("Another turn")).toHaveCount(0);
  await draw({ requests: [], tasks: [{ ...review, review: "auto", gate: { kind: "person_approval", reason: "setup", waitingOn: [{ kind: "person", id: "owner" }] } }], runs: [] });
  await expect(button("Approve")).toHaveCount(0);
  await button("Review task").click();
  assert.equal(await page.evaluate(() => window.events.at(-1)), review.id);
  await draw({ requests: [{ ...base, id: "form", kind: "form", title: "Pick a stop", schema: { properties: { stop: { type: "string" } } } }], tasks: [], runs: [] });
  await input.fill("A");
  await draw({ requests: [{ ...base, id: "next-form", kind: "form", title: "Station", schema: { properties: { stop: { type: "string" } } } }], tasks: [], runs: [] });
  await expect(input).toHaveValue("");
  await input.fill("B");
  await button("Send answer").click();
  assert.deepEqual(await page.evaluate(() => window.events.at(-1)), ["next-form", { action: "accept", content: { stop: "B" } }]);
  assert.deepEqual(errors, []);
  console.log("Inbox: selection, answers, approvals, reviews, history, routes, keyboard, filter and narrow layout passed");
} finally {
  await browser.close();
}
