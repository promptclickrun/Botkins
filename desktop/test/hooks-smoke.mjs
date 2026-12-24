// Settings › Hooks and Market › Hooks in Chromium with a FAKE host: nothing here runs a hook. It lists
// hooks, opens the formatter's editor, shows a Test, the history with a passed and a failed (redacted)
// run, the delete confirmation and a Market hook's review and install.
// Run from desktop with CHROMIUM_PATH (default /usr/bin/chromium). OUT=<dir> saves light and dark PNGs.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { build } from "vite";
import { changeSettings, defaultSettings } from "../desktop/preferences.mjs";

const OUT = process.env.OUT;
const entry = `
  import React from 'react';
  import { createRoot } from 'react-dom/client';
  import Settings from '/src/Settings';
  import { ModelPickerState } from '/src/ModelPickerHost';
  import { ThinkingAppearance } from '/src/ThinkingSlider';
  import { applyAppearance } from '/src/appearance';
  import { HEADS } from '/src/botkins';
  import 'glisse/styles.css';
  import '/src/style.css';
  import '/src/glisse.css';
  import '/src/ui/liquid-glass/liquid-glass.css';
  import '/src/ui.css';
  import '/src/shell.css';
  import '/src/desk/desktop.css';
  const root = createRoot(document.querySelector('.settings-host'));
  window.data.bots.forEach((bot, i) => bot.look = { head: HEADS[i].id, palette: 'original' });
  window.render = () => {
    const state = structuredClone(window.data);
    applyAppearance(state.settings.appearance);
    root.render(React.createElement(ModelPickerState.Provider, { value: state },
      React.createElement(ThinkingAppearance.Provider, { value: state.settings.appearance }, React.createElement(Settings, {
        key: window.tab, state, initialTab: window.tab, initialBot: 'b0', close: () => {}
      }))));
  };
  window.render();`;
const { output } = await build({
  logLevel: "error",
  plugins: [{ name: "hooks-smoke", enforce: "pre", load: (id) => (id.endsWith("/src/app.tsx") ? entry : null),
    transform: (code, id) => (id === "\0virtual:botkins-kit" ? "const module = undefined;\n" + code : null) }],
  build: { write: false, cssCodeSplit: false },
});

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || "/usr/bin/chromium" });
try {
  const page = await browser.newPage({ viewport: { width: 1100, height: 760 } });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== "http://localhost") return route.abort();
    if (url.pathname === "/settings") return route.fulfill({ contentType: "text/html", body: '<!doctype html><div role="dialog" aria-modal="true" class="settings-host"></div>' });
    const file = output.find((item) => "/" + item.fileName === url.pathname);
    if (!file) return route.abort();
    return route.fulfill({ contentType: file.code ? "application/javascript" : "application/octet-stream", body: file.code ?? Buffer.from(file.source) });
  });
  await page.goto("http://localhost/settings");
  await page.evaluate((settings) => {
    const now = Date.now(), MIN = 60000;
    const bots = ["Violet", "Juniper", "Fennel"].map((name, i) => ({ name, id: "b" + i, role: "Test bot" }));
    const run = (id, hookId, ago, extra) => ({ id, hookId, event: "postToolUse", trigger: "event", started: now - ago, ms: 840, outcome: "ok", toolName: "edit", ...extra });
    const formatter = {
      id: "hook_fmt", name: "Format TypeScript after edits", description: "Runs Prettier on each TypeScript file a bot edits.", event: "postToolUse",
      command: 'npx prettier --write "$(node -e \'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const a=JSON.parse(s).toolArgs||{};process.stdout.write(a.path||a.filePath||"")})\')"',
      conditions: { tools: ["edit", "write"], files: ["*.ts", "*.tsx"] }, bots: "all", timeoutSec: 10, enabled: true, revision: "r1", created: now - 86400000, updated: now - 86400000, runCount: 2,
    };
    const hooks = [
      formatter,
      { id: "hook_env", name: "Block edits to .env files", event: "preToolUse", command: "echo '{\"permissionDecision\":\"deny\"}'", conditions: { tools: ["edit", "write"], files: [".env", ".env.*"] }, bots: ["b0", "b2"], timeoutSec: 5, enabled: true, revision: "r2", created: now, updated: now, runCount: 1 },
      { id: "hook_tests", name: "Keep going until tests pass", event: "agentStop", command: "npm test --silent >/dev/null 2>&1 || echo '{\"decision\":\"block\"}'", bots: "all", timeoutSec: 10, enabled: false, revision: "r3", created: now, updated: now, runCount: 0 },
    ];
    const runs = {
      hook_fmt: [
        run("u2", "hook_fmt", 4 * MIN, { outcome: "failed", ms: 1240, code: 2, chatId: "c1", botId: "b0", error: "[error] src/env.ts: SyntaxError: Unexpected token (3:14)\n[error] Token sk-[redacted] was found in the file.\nexit status 2" }),
        run("u1", "hook_fmt", 26 * MIN, { trigger: "test", ms: 612, result: "changed the result" }),
      ],
      hook_env: [run("e1", "hook_env", 90 * MIN, { event: "preToolUse", ms: 18, result: "denied the call" })],
    };
    hooks[0].lastRun = runs.hook_fmt[0];
    hooks[1].lastRun = runs.hook_env[0];
    const catalogHooks = [
      { id: "hook:prettier-on-save@botkins", kind: "hook", name: "Prettier after edits", version: "1.2.0", summary: "Formats each file a bot edits with your project's Prettier settings.", author: "Botkins", license: "MIT", marketplace: "botkins", marketplaceName: "Botkins", commit: "a1b2c3d4e5f6" },
      { id: "hook:eslint-fix@botkins", kind: "hook", name: "ESLint fix", version: "0.4.1", summary: "Runs eslint --fix on JavaScript and TypeScript files after a bot edits them.", author: "Botkins", license: "MIT", marketplace: "botkins", marketplaceName: "Botkins", commit: "a1b2c3d4e5f6", installed: [{ id: "hook_x", version: "0.4.0", enabled: true }], update: true },
      { id: "hook:no-secrets@community", kind: "hook", name: "Keep secrets out of commits", version: "2.0.0", summary: "Denies a shell command that would commit a file with a key in it.", author: "Ada Example", license: "Apache-2.0", marketplace: "community", marketplaceName: "Community", commit: "0f9e8d7c6b5a", installed: [{ id: "hook_y", version: "2.0.0", enabled: true }] },
    ];
    const data = window.data = {
      settings: { ...settings, model: { model: "gpt-5", provider: "codex", reasoningEffort: "medium" }, modelUnset: false }, bots, channels: [], chats: [], projects: [], mcpServers: [], runs: [], plugins: [],
      skills: { folders: [], plugins: [], disabled: [] }, hooks: { revision: 1, count: hooks.length },
      remote: { localName: "Test computer", hosts: [] }, team: { name: "Test team", requests: [], members: [], roles: [], groups: [], invites: [] },
    };
    window.calls = [];
    window.hookData = { hooks, runs };
    const handlers = {
      subscribe: () => () => {}, snapshot: async () => structuredClone(data), installedFaces: async () => [],
      models: async () => [], providers: async () => [], appInfo: async () => ({ version: "test", platform: "linux" }),
      "hooks.list": async () => ({ hooks: structuredClone(window.hookData.hooks), events: ["sessionStart", "userPromptSubmitted", "preToolUse", "postToolUse", "postToolUseFailure", "agentStop", "subagentStart", "subagentStop", "sessionEnd", "errorOccurred"] }),
      "hooks.runs": async (id) => ({ runs: structuredClone(window.hookData.runs[id] ?? []) }),
      "hooks.test": async () => ({ outcome: "ok", ms: 612, result: { modifiedResult: { textResultForLlm: "Edited example.ts (formatted)" } } }),
      "hooks.setEnabled": async (id, on) => { const h = window.hookData.hooks.find((x) => x.id === id); h.enabled = on; return h; },
      "hooks.update": async (id, patch) => { const h = window.hookData.hooks.find((x) => x.id === id); Object.assign(h, patch, { revision: h.revision + "+" }); return structuredClone(h); },
      "hooks.create": async (input) => { const h = { ...input, id: "hook_new", revision: "n1", created: now, updated: now, runCount: 0 }; window.hookData.hooks.push(h); return h; },
      "hooks.remove": async (id) => ({ removed: id }),
      "market.catalog": async () => ({ skills: [], packs: [], templates: [], hooks: catalogHooks }),
      "market.hookPreview": async (id) => ({ ...catalogHooks.find((h) => h.id === id), token: "00000000-0000-4000-8000-000000000000",
        hook: { name: "Prettier after edits", description: "Formats each file a bot edits with your project's Prettier settings.", event: "postToolUse", conditions: { tools: ["edit", "write", "multi_edit"], files: ["*.ts", "*.tsx", "*.js", "*.css", "*.md"] }, timeoutSec: 20,
          command: "#!/bin/sh\n# Reads the event from standard input and formats the file the tool changed.\nFILE=$(node -e 'let s=\"\";process.stdin.on(\"data\",d=>s+=d).on(\"end\",()=>{const a=JSON.parse(s).toolArgs||{};process.stdout.write(a.path||a.filePath||\"\")})')\n[ -n \"$FILE\" ] || exit 0\nnpx --no-install prettier --write --log-level warn \"$FILE\"" } }),
      "market.hookInstall": async (token, options) => ({ id: "hook_market", name: "Prettier after edits", event: "postToolUse", command: "…", bots: options.bots, timeoutSec: 20, enabled: true, revision: "m", created: now, updated: now, runCount: 0 }),
      "plugins.marketplaces": async () => [], "plugins.browse": async () => ({ plugins: [] }), "plugins.list": async () => [],
      "agents.list": async () => [], "mcpCatalog.list": async () => ({ entries: [] }),
    };
    window.botkins = new Proxy(handlers, {
      get: (target, name) => {
        if (name in target) return (...args) => { window.calls.push([name, ...args]); return target[name](...args); };
        if (typeof name !== "string" || name === "then") return undefined;
        return async (...args) => { window.calls.push([name, ...args]); return null; };
      },
    });
    window.tab = "Hooks";
  }, changeSettings(defaultSettings, { appearance: { colorTheme: "ink", backdrop: "clean", theme: "light" } }));
  await page.addStyleTag({ content: output.find((file) => file.fileName.endsWith(".css")).source });
  await page.addScriptTag({ type: "module", url: "/" + output.find((file) => file.isEntry).fileName });

  const main = page.locator(".settings-host");
  const theme = async (mode) => {
    await page.evaluate((m) => { data.settings.appearance.theme = m; window.render(); }, mode);
    await page.waitForFunction((m) => document.documentElement.dataset.mode === m, mode);
    await page.waitForTimeout(200);
  };
  const shot = async (name, prepare = async () => {}) => {
    if (!OUT) return;
    mkdirSync(OUT, { recursive: true });
    for (const mode of ["light", "dark"]) {
      await theme(mode);
      await prepare();
      await page.screenshot({ path: join(OUT, name + "-" + mode + ".png"), animations: "disabled" });
    }
    await theme("light");
  };
  const overflow = () => page.evaluate(() => Array.from(document.querySelectorAll(".set-page,.set-card,.set-row,.hook-actions,.market-hook")).filter((e) => e.scrollWidth > e.clientWidth + 2).map((e) => e.className + ": " + e.innerText.slice(0, 40)));

  // The list: three hooks with event, conditions, bots, a switch and the last run.
  await page.getByRole("heading", { name: "Hooks", level: 2 }).waitFor();
  const row = (name) => main.locator(".hook-row").filter({ hasText: name });
  await row("Format TypeScript after edits").waitFor();
  assert.equal(await main.locator(".hook-row").count(), 3);
  assert.match(await row("Format TypeScript after edits").innerText(), /After a tool runs · tools edit, write · files \*\.ts, \*\.tsx[\s\S]*All bots[\s\S]*Failed/);
  assert.match(await row("Block edits to .env files").innerText(), /Violet, Fennel[\s\S]*Ran/);
  assert.match(await row("Keep going until tests pass").innerText(), /Not run yet/);
  assert.equal(await page.getByRole("switch", { name: "Keep going until tests pass on" }).isChecked(), false);
  assert.deepEqual(await overflow(), []);
  await shot("hooks-list");
  await page.getByRole("switch", { name: "Keep going until tests pass on" }).click();
  await page.waitForFunction(() => calls.some(([n, id, on]) => n === "hooks.setEnabled" && id === "hook_tests" && on === true));

  // The editor of the formatter: the whole command, the event's words, conditions on.
  await page.getByRole("button", { name: "Open Format TypeScript after edits" }).click();
  await page.getByRole("heading", { name: "Format TypeScript after edits", level: 3 }).waitFor();
  const command = page.getByLabel("Command", { exact: true });
  assert.match(await command.inputValue(), /^npx prettier --write/);
  assert.equal(await page.getByLabel("When it runs", { exact: true }).inputValue(), "postToolUse");
  await page.getByText(/Runs in the chat's folder with your PATH and home folder/).waitFor();
  // It is limited to some tools and files, so that part is open.
  assert.equal(await page.getByLabel("Tools", { exact: true }).isVisible(), true);
  assert.equal(await page.getByRole("button", { name: "Save", exact: true }).isDisabled(), true, "nothing changed");
  // Test: inline result, and the history is read again.
  const before = await page.evaluate(() => calls.filter(([n]) => n === "hooks.runs").length);
  await page.getByRole("button", { name: "Test", exact: true }).click();
  const result = page.getByRole("region", { name: "Test result" });
  await result.getByText("Ran", { exact: true }).waitFor();
  assert.match(await result.innerText(), /612 ms[\s\S]*Edited example\.ts \(formatted\)/);
  await page.waitForFunction((n) => calls.filter(([c]) => c === "hooks.runs").length > n, before);
  assert.deepEqual(await overflow(), []);
  await shot("hooks-editor", () => page.getByRole("heading", { name: "Format TypeScript after edits", level: 3 }).scrollIntoViewIfNeeded());
  await shot("hooks-editor-command", () => command.evaluate((el) => el.closest(".set-group").scrollIntoView({ block: "center" })));

  // History: one run that worked, one that failed with its redacted error, opened.
  const history = main.locator(".set-group").filter({ has: page.getByRole("heading", { name: "History" }) });
  const failed = history.locator("details.hook-run").filter({ hasText: "Failed" });
  await failed.locator("summary").click();
  await failed.getByText(/\[redacted\]/).waitFor();
  assert.match(await history.innerText(), /Ran[\s\S]*Test[\s\S]*612 ms/);
  assert.match(await failed.innerText(), /After a tool runs · Chat · edit · 1\.2 s · exit 2/);
  await shot("hooks-history", () => history.evaluate((el) => el.scrollIntoView({ block: "end" })));

  // Changing the command says it runs on this computer, before Save.
  await command.fill("npx prettier --write --log-level warn \"$FILE\"");
  await page.getByText("This changes what runs on this computer").waitFor();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await page.getByText(/Saved\. Its command now runs on this computer/).waitFor();
  assert.deepEqual(await page.evaluate(() => calls.find(([n]) => n === "hooks.update")[2]), { command: "npx prettier --write --log-level warn \"$FILE\"" });

  // Delete asks first; Cancel keeps the hook.
  await page.getByRole("button", { name: "Delete", exact: true }).click();
  const confirm = page.getByRole("dialog", { name: /Delete “Format TypeScript after edits”\?/ });
  await confirm.waitFor();
  assert.match(await confirm.innerText(), /stops running on this computer/);
  await shot("hooks-delete-confirm", async () => { await confirm.waitFor(); });
  await confirm.getByRole("button", { name: "Cancel" }).click();
  assert.equal(await page.evaluate(() => calls.some(([n]) => n === "hooks.remove")), false);
  await page.getByRole("button", { name: "Delete", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Delete hook" }).click();
  await page.getByText("Deleted Format TypeScript after edits.").waitFor();

  // A new hook from a starter on an empty page: conditions are off for a non-tool event.
  await page.evaluate(() => { hookData.hooks = []; data.hooks = { revision: 2, count: 0 }; window.render(); });
  await page.getByText("No hooks yet").waitFor();
  await shot("hooks-empty");
  await page.getByRole("button", { name: "Use the example Keep going until tests pass" }).click();
  assert.equal(await page.getByLabel("Tools", { exact: true }).count(), 0);
  await page.getByText("This command will run on this computer").waitFor();
  assert.equal(await page.getByRole("button", { name: "Test", exact: true }).isDisabled(), true);
  await page.getByRole("button", { name: "Create hook" }).click();
  await page.getByText(/Created Keep going until tests pass\./).waitFor();
  const created = await page.evaluate(() => calls.find(([n]) => n === "hooks.create")[1]);
  assert.equal(created.event, "agentStop");
  assert.equal(created.conditions, null);
  assert.equal(created.bots, "all");

  // Market › Hooks: cards with badges, a review with the whole command, install and Open in Hooks.
  await page.evaluate(() => { localStorage.setItem("botkins.market.view", "hooks"); window.tab = "Marketplace"; window.render(); });
  await page.getByRole("heading", { name: "Marketplace", level: 2 }).waitFor();
  await page.getByRole("button", { name: "Review ESLint fix, update available" }).waitFor();
  await page.getByRole("button", { name: "Review Keep secrets out of commits, installed" }).waitFor();
  assert.deepEqual(await overflow(), []);
  await shot("market-hooks");
  await page.getByRole("button", { name: "Review Prettier after edits" }).click();
  const review = page.locator(".hook-review");
  await review.getByRole("heading", { name: "Prettier after edits" }).waitFor();
  assert.match(await review.getByLabel("Command").innerText(), /^#!\/bin\/sh[\s\S]*npx --no-install prettier --write --log-level warn "\$FILE"$/);
  assert.match(await review.innerText(), /\nv1\.2\.0 · Botkins · MIT\n/, "the marketplace isn't repeated as its author");
  assert.match(await review.innerText(), /After a tool runs[\s\S]*tools edit, write, multi_edit · files \*\.ts[\s\S]*20 s/);
  assert.equal(await review.getByRole("checkbox", { name: /All bots/ }).isChecked(), true);
  assert.deepEqual(await overflow(), []);
  await shot("market-hook-review", () => review.getByRole("heading", { name: "Prettier after edits" }).scrollIntoViewIfNeeded());
  await shot("market-hook-review-install", () => review.getByRole("button", { name: "Install" }).evaluate((el) => el.scrollIntoView({ block: "end" })));
  await review.getByRole("checkbox", { name: /All bots/ }).uncheck();
  assert.equal(await review.getByRole("button", { name: "Install" }).isDisabled(), true);
  await review.getByRole("checkbox", { name: "Juniper" }).check();
  await review.getByRole("button", { name: "Install" }).click();
  await review.getByText("Installed Prettier after edits").waitFor();
  assert.deepEqual(await page.evaluate(() => calls.find(([n]) => n === "market.hookInstall").slice(1)), ["00000000-0000-4000-8000-000000000000", { bots: ["b1"], enabled: true }]);
  await page.evaluate(() => { hookData.hooks = [{ id: "hook_market", name: "Prettier after edits", event: "postToolUse", command: "npx prettier", bots: ["b1"], timeoutSec: 20, enabled: true, revision: "m", created: 1, updated: 1, runCount: 0 }]; });
  await review.getByRole("button", { name: "Open in Hooks" }).click();
  await page.getByRole("heading", { name: "Prettier after edits", level: 3 }).waitFor();
  await page.getByRole("heading", { name: "Hooks", level: 2 }).waitFor();

  assert.deepEqual(errors, []);
  console.log("hooks smoke: ok" + (OUT ? " · screenshots in " + OUT : ""));
} finally {
  await browser.close();
}
