import { build } from "vite";
import { chromium, expect } from "@playwright/test";
import { Workspace } from "./starter.mjs";
import { fakeClient, tempDir } from "./fake-copilot.mjs";
import { externalAgentHandlers } from "../desktop/external-agents-ipc.mjs";
import test from "node:test";
import { join } from "node:path";
import { writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

test("external agent directory opens an accessible per-bot matrix and confirms revoke", async t => {
  const dir = tempDir(t);
  const ws = new Workspace(dir, fakeClient().client, () => {});
  t.after(() => ws.close());
  const api = externalAgentHandlers({ workspace: ws });
  const all = { mode: "all" };
  const { code } = api.externalAgentCreateInvitation({ overrides: { bots: { view: all, send: all, receive: all },
    resources: { attachments: { ...all, actions: ["read", "write"] } } } });
  const { principalId, token } = ws.inbox.principals.enroll(code, { name: "Demo agent" });
  const caller = ws.inbox.principals.authenticate(token).caller;
  const { host, external } = ws.inbox.service;
  const botId = "pip";
  const origin = { chatId: ws.createChat(botId), turnId: "trial", unattended: false };
  const file = host.upload(principalId, botId, Buffer.from("private bytes"));
  const { requestId } = host.send({ principalId, botId, origin }, { version: 1, type: "request", text: "@Demo agent Read the plan", idempotencyKey: "start",
    attachments: [{ ...file, name: "plan.txt", mediaType: "text/plain" }] });
  const mutate = (type, fields) => external.mutate(caller, botId, { version: 1, type, requestId, idempotencyKey: type, ...fields });
  const { leaseId } = mutate("claim");
  mutate("acknowledge", { leaseId });
  mutate("progress", { leaseId, text: "@Pip Checking totals" });
  external.mutate(caller, botId, { type: "request", version: 1, text: "@Pip Choose a cover", choices: ["Blue", "Green"], idempotencyKey: "question" });
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 980, height: 780 } });
  page.on("pageerror", error => t.diagnostic(error.message));
  await page.exposeFunction("overview", () => api.externalAgentsOverview());
  await page.exposeFunction("detail", () => api.externalAgentDetail(principalId));
  await page.exposeFunction("decision", () => ws.interactions.snapshot()[0]);
  await page.exposeFunction("respond", (id, answer) => ws.interactions.respond(id, answer));
  const entry = join(import.meta.dirname, "external-settings-fixture.tsx");
  await build({ root: join(import.meta.dirname, ".."), define: { "process.env.NODE_ENV": '"production"' }, logLevel: "error", esbuild: { jsx: "automatic" }, plugins: [{
    name: "fixture", resolveId(id) { if (id === entry) return id; },
    load(id) { if (id === entry) return `import React from 'react';import {createRoot} from 'react-dom/client';
      import Agents from '../src/ExternalAgentsSettings';import '../src/tokens.css';import '../src/ui.css';import '../src/settings.css';import '../src/team.css';
      import {QuestionCard} from '../src/AskCards';
      window.overview().then(o=>createRoot(document.querySelector('main')).render(<Agents state={{bots:o.resources.bots}}/>));
      window.showDecision = async () => {const req=await window.decision(); createRoot(document.querySelector('aside')).render(<QuestionCard req={req} botName="Pip" count={1}/>);};`; },
  }], build: { outDir: dir, emptyOutDir: false, minify: false, lib: { entry, name: "Fixture", formats: ["iife"], fileName: () => "app.js", cssFileName: "app" }, rollupOptions: { output: { inlineDynamicImports: true } } } });
  const html = join(dir, "index.html");
  writeFileSync(html, '<meta charset="UTF-8"><link rel="stylesheet" href="app.css"><main></main><aside></aside><script>window.botkins={externalAgentsOverview:overview,externalAgentDetail:detail,respond}</script><script src="app.js"></script>');
  await page.goto(pathToFileURL(html).href);
  page.setDefaultTimeout(4000);
  await page.getByText("Demo agent", { exact: true }).first().click();
  const table = page.getByRole("table", { name: /Per-bot access/ });
  await expect(table).toBeVisible();
  await expect(table.locator("tbody tr")).toHaveCount(ws.state.bots.length);
  await page.getByRole("tab", { name: "Availability" }).click();
  await expect(page.getByText(/Checking totals/)).toBeVisible();
  await expect(page.getByText(/plan.txt/)).toBeVisible();
  await expect(page.getByText(/Choose a cover/)).toBeVisible();
  await expect(page.getByText("Needs your decision")).toBeVisible();
  await expect(page.getByText("Listener off", { exact: true })).toBeVisible();
  await page.evaluate(() => window.showDecision());
  const decision = page.getByRole("region", { name: "Clarifying question" });
  await decision.getByRole("radio", { name: /Blue/ }).click();
  await decision.getByRole("button", { name: /Send/ }).click();
  await expect.poll(() => ws.interactions.snapshot().length).toBe(0);
  await page.getByRole("button", { name: "Refresh activity" }).click();
  await expect(page.getByText("Needs your decision")).toHaveCount(0);
  await expect(page.getByText("@Demo agent Blue")).toBeVisible();
  await page.getByRole("tab", { name: "Setup" }).click();
  await expect(page.getByText("Connected", { exact: true })).toHaveCount(0);
  await expect(page.getByText(/BOTKINS_EXTERNAL_PORT/).first()).toBeVisible();
  // Rotating cuts the agent off until it has the new token, so it asks, and No leaves the token alone.
  const before = api.externalAgentDetail(principalId).credentials.map((c) => c.id + c.status);
  await page.getByRole("button", { name: "Rotate" }).first().click();
  await expect(page.getByRole("dialog", { name: /^Rotate credential / })).toContainText("The old token stops working now.");
  await page.getByRole("dialog").getByRole("button", { name: "Cancel" }).click();
  expect(api.externalAgentDetail(principalId).credentials.map((c) => c.id + c.status)).toEqual(before);
  await page.getByRole("tab", { name: "Bot access" }).click();
  await page.getByRole("button", { name: "Revoke access" }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(api.externalAgentDetail(principalId).principal.status).toBe("active");
});
