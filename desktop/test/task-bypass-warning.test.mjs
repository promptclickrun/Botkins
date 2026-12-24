// The task drawer says when Ship may merge past branch rules outside "More options", for whatever is chosen now:
// switching a new task to a project with bypass on says so with the fold still closed (DESIGN.md: access stays in sight).
import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { findChromiumExecutable } from "../desktop/browser/chromium.mjs";

const projects = [
  { id: "safe", name: "Safe", folder: "/work/safe" },
  { id: "open", name: "Open", folder: "/work/open", shipBypassRules: true },
];
const words = "Ship can merge past branch rules once required checks pass.";

test("switching a task to a project with bypass on warns outside the closed fold", async (t) => {
  const executablePath = findChromiumExecutable();
  if (!executablePath) return t.skip("Chromium or Google Chrome is not installed");
  const { outputFiles } = await build({
    stdin: {
      contents: `import { createRoot } from 'react-dom/client';
        import './style.css'; import './settings.css'; import './tasks.css';
        import { TaskDrawer } from './TaskDrawer';
        const state = { bots: [{ id: 'pip', name: 'Pip' }], chats: [], tasks: [], workflows: [] };
        createRoot(document.getElementById('app')).render(<TaskDrawer state={state} people={[]} projects={${JSON.stringify(projects)}}
          epics={[]} epicMap={new Map()} editing={{ status: 'later', projectId: 'safe' }} initialAskChanges={false}
          onClose={() => {}} onOpenTask={() => {}} onOpenNew={() => {}} openChat={() => {}} fail={() => {}} />);`,
      loader: "tsx", resolveDir: fileURLToPath(new URL("../src/", import.meta.url)),
    },
    bundle: true, write: false, jsx: "automatic", outdir: "out", loader: { ".ttf": "empty", ".woff2": "empty", ".png": "empty", ".svg": "empty", ".webp": "empty" },
    // Avatars come from Vite's kit (virtual:botkins-kit); this page draws none.
    plugins: [{
      name: "no-avatar-kit",
      setup(b) {
        b.onResolve({ filter: /^\.\.?\/(Avatar|botkins)$/ }, (args) => ({ path: args.path, namespace: "no-avatar" }));
        b.onLoad({ filter: /.*/, namespace: "no-avatar" }, () => ({
          contents: "export const lookOf = () => ({ head: 'mallow', palette: 'original' }); export const colorOf = () => '#ffc4d7'; export const botkinArt = () => () => {}; export const useAvatarAnimations = () => false; export const BotAvatar = () => null, hasHead = () => false, activityLabel = () => '', botActivity = () => 'idle', chatActivity = () => 'idle';",
          loader: "js",
        }));
      },
    }],
  });
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1000, height: 900 } });
  page.setDefaultTimeout(4000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route("**/*", (route) => route.abort());
  await page.route("https://localhost/", (route) => route.fulfill({ contentType: "text/html", body: '<html><body><main id="app"></main></body></html>' }));
  await page.goto("https://localhost/");
  await page.evaluate(() => {
    window.botkins = new Proxy({}, { get: (_t, name) => name === "subscribe" ? () => () => {} : name === "externalAgentsOverview" ? undefined : () => Promise.resolve([]) });
  });
  await page.addStyleTag({ content: outputFiles.find((file) => file.path.endsWith(".css"))?.text ?? "" });
  await page.addScriptTag({ content: outputFiles.find((file) => file.path.endsWith(".js")).text });

  const fold = page.locator("details.set-more");
  const closed = () => fold.evaluate((node) => !node.open);
  const warning = page.getByText(words);
  const project = page.getByRole("combobox", { name: "Project" });
  await project.waitFor();
  assert.equal(await warning.count(), 0);

  await project.selectOption("open");
  await warning.waitFor({ state: "visible" });
  assert.equal(await closed(), true, "it shows without opening More options");

  // Require rules takes it away; a bypass chosen for the task keeps it, and its control, without a project.
  await fold.locator("summary").click();
  await page.getByRole("button", { name: "Require rules" }).click();
  await warning.waitFor({ state: "detached" });
  await page.getByRole("button", { name: "Bypass rules" }).click();
  await project.selectOption("");
  await fold.locator("summary").click();
  await warning.waitFor({ state: "visible" });
  assert.equal(await closed(), true);
  await fold.locator("summary").click();
  await page.getByRole("button", { name: "Require rules" }).waitFor();
  assert.deepEqual(errors, []);
});
