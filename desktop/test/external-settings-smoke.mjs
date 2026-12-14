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
  const { code } = api.externalAgentCreateInvitation({});
  const { principalId } = ws.inbox.principals.enroll(code, { name: "Demo agent" });
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 980, height: 780 } });
  page.on("pageerror", error => t.diagnostic(error.message));
  await page.exposeFunction("overview", () => api.externalAgentsOverview());
  await page.exposeFunction("detail", () => api.externalAgentDetail(principalId));
  const entry = join(import.meta.dirname, "external-settings-fixture.tsx");
  await build({ root: join(import.meta.dirname, ".."), define: { "process.env.NODE_ENV": '"production"' }, logLevel: "error", esbuild: { jsx: "automatic" }, plugins: [{
    name: "fixture", resolveId(id) { if (id === entry) return id; },
    load(id) { if (id === entry) return `import React from 'react';import {createRoot} from 'react-dom/client';
      import Agents from '../src/ExternalAgentsSettings';import '../src/tokens.css';import '../src/ui.css';import '../src/settings.css';import '../src/team.css';
      window.overview().then(o=>createRoot(document.querySelector('main')).render(<Agents state={{bots:o.resources.bots}}/>));`; },
  }], build: { outDir: dir, emptyOutDir: false, minify: false, lib: { entry, name: "Fixture", formats: ["iife"], fileName: () => "app.js", cssFileName: "app" }, rollupOptions: { output: { inlineDynamicImports: true } } } });
  const html = join(dir, "index.html");
  writeFileSync(html, '<link rel="stylesheet" href="app.css"><main></main><script>window.botkins={externalAgentsOverview:overview,externalAgentDetail:detail}</script><script src="app.js"></script>');
  await page.goto(pathToFileURL(html).href);
  page.setDefaultTimeout(4000);
  await page.getByText("Demo agent", { exact: true }).first().click();
  const table = page.getByRole("table", { name: /Per-bot access/ });
  await expect(table).toBeVisible();
  await expect(table.locator("tbody tr")).toHaveCount(ws.state.bots.length);
  await page.getByRole("tab", { name: "Access history" }).click();
  await page.getByRole("button", { name: "Revoke access" }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(api.externalAgentDetail(principalId).principal.status).toBe("active");
});
