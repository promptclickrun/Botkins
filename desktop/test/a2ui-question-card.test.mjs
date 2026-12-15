// Tests for A2UI Catalog v3 QuestionCard primitive and the botkins/question-card Marketplace recipe:
// - catalogVersion === 3 capability advertisement and validation (positive + negative cases)
// - summarizeA2uiSurface plain-text fallback
// - recipes/botkins/question-card/1.0.0.recipe.json strict parse, validation, expansion, and Desktop SSR preview
// - recipes/scripts/build.mjs signed Marketplace bundle verification including botkins/question-card
import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { build } from "esbuild";
import { findChromiumExecutable } from "../desktop/browser/chromium.mjs";
import { contrastRatio, over, parseColor } from "../scripts/gates/color.mjs";

import {
  A2UI_BOTKINS_CATALOG_ID,
  A2UI_BOTKINS_CATALOG_VERSION,
  applyA2uiMessages,
  getA2uiRendererCapabilities,
  hasUnsupportedA2uiComponent,
  summarizeA2uiSurface,
} from "../desktop/link/a2ui.mjs";
import {
  expandRecipeToA2uiMessages,
  parseRecipeJsonStrict,
  validateRecipe,
} from "../desktop/link/a2ui-recipe.mjs";
import {
  checkRecipeCompatibility,
  fetchSignedRecipeCatalog,
  fetchVerifiedRecipeAsset,
} from "../desktop/link/recipe-market.mjs";
import { sha256Hex, verifyEd25519Signature } from "../desktop/recipe-market-host.mjs";
import { handleChatA2uiAction } from "../desktop/a2ui-host.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "../..");
const recipePath = join(repoRoot, "recipes/botkins/question-card/1.0.0.recipe.json");

let cachedDesktopSurface = null;
async function loadDesktopA2uiSurface() {
  if (cachedDesktopSurface) return cachedDesktopSurface;
  globalThis.window ??= { botkins: {} };
  const outfile = join(__dirname, `.a2ui-question-card-ssr-${process.pid}.mjs`);
  await build({
    stdin: {
      contents: `export { default as A2uiSurface } from "./A2uiSurface";`,
      resolveDir: join(repoRoot, "desktop/src"),
      loader: "ts",
    },
    outfile,
    bundle: true,
    format: "esm",
    platform: "node",
    jsx: "automatic",
    external: ["react", "react-dom", "react-dom/server", "react/jsx-runtime"],
    plugins: [
      {
        name: "stub-css-and-avatar",
        setup(b) {
          b.onLoad({ filter: /\.css$/ }, () => ({ contents: "", loader: "js" }));
          b.onResolve({ filter: /^\.\/Avatar$/ }, () => ({ path: "avatar-stub", namespace: "avatar" }));
          b.onLoad({ filter: /.*/, namespace: "avatar" }, () => ({
            contents: `import React from "react"; export function BotAvatar() { return React.createElement("span", { className: "avatar-stub" }); } export default BotAvatar;`,
            loader: "js",
          }));
        },
      },
    ],
  });
  const mod = await import(pathToFileURL(outfile).href);
  cachedDesktopSurface = {
    A2uiSurface: mod.A2uiSurface,
    cleanup() {
      rmSync(outfile, { force: true });
    },
  };
  return cachedDesktopSurface;
}

test.after(() => {
  cachedDesktopSurface?.cleanup?.();
});

test("Botkins catalog v3 advertises QuestionCard, validates bounds, and produces clean plain-text fallback", () => {
  assert.equal(A2UI_BOTKINS_CATALOG_VERSION, 3);
  const caps = getA2uiRendererCapabilities();
  assert.equal(caps["1.0"].catalogVersion, 3);
  assert.ok(caps["1.0"].supportedCatalogIds.includes(A2UI_BOTKINS_CATALOG_ID));

  const validMessages = [
    {
      version: "1.0",
      createSurface: {
        surfaceId: "qc-valid",
        catalogId: A2UI_BOTKINS_CATALOG_ID,
        sendDataModel: true,
      },
    },
    {
      version: "1.0",
      updateComponents: {
        surfaceId: "qc-valid",
        components: [
          {
            id: "root",
            component: "QuestionCard",
            "@catalogId": A2UI_BOTKINS_CATALOG_ID,
            questions: [
              {
                id: "q1",
                prompt: "Pick a branch strategy",
                options: [
                  { id: "squash", label: "Squash merge", badge: "Default" },
                  { id: "rebase", label: "Rebase and merge" },
                ],
                allowCustom: true,
              },
              {
                id: "q2",
                prompt: "Notify after merge?",
                options: [
                  { id: "yes", label: "Yes, post summary" },
                  { id: "no", label: "Stay quiet" },
                ],
              },
            ],
            activeIndex: { "@path": "/stepIndex" },
            answersPath: "/answers",
            status: { "@path": "/status" },
            submitAction: { event: { name: "question_card.submit" } },
          },
        ],
      },
    },
    {
      version: "1.0",
      updateDataModel: {
        surfaceId: "qc-valid",
        value: { stepIndex: 0, status: "pending", answers: {} },
      },
    },
  ];

  const applied = applyA2uiMessages([], validMessages, { now: 1_700_000_000_000 });
  const surface = applied.surfaces.get("qc-valid");
  assert.ok(surface, "valid QuestionCard surface should be created");
  assert.equal(hasUnsupportedA2uiComponent(surface), false);

  const summary = summarizeA2uiSurface(surface);
  assert.match(summary.text, /1\/2/);
  assert.match(summary.text, /Pick a branch strategy/);
  assert.match(summary.text, /Squash merge/);

  // Invalid cases: empty questions, duplicate question IDs, >9 options, bad answersPath, bad status
  assert.throws(
    () =>
      applyA2uiMessages([], [
        { version: "1.0", createSurface: { surfaceId: "bad-empty", catalogId: A2UI_BOTKINS_CATALOG_ID } },
        {
          version: "1.0",
          updateComponents: {
            surfaceId: "bad-empty",
            components: [{ id: "root", component: "QuestionCard", questions: [] }],
          },
        },
      ]),
    /questions/,
  );

  assert.throws(
    () =>
      applyA2uiMessages([], [
        { version: "1.0", createSurface: { surfaceId: "bad-dup", catalogId: A2UI_BOTKINS_CATALOG_ID } },
        {
          version: "1.0",
          updateComponents: {
            surfaceId: "bad-dup",
            components: [
              {
                id: "root",
                component: "QuestionCard",
                questions: [
                  { id: "dup", prompt: "First?", options: [{ id: "a", label: "A" }] },
                  { id: "dup", prompt: "Second?", options: [{ id: "b", label: "B" }] },
                ],
              },
            ],
          },
        },
      ]),
    /duplicated/i,
  );

  assert.throws(
    () =>
      applyA2uiMessages([], [
        { version: "1.0", createSurface: { surfaceId: "bad-opts", catalogId: A2UI_BOTKINS_CATALOG_ID } },
        {
          version: "1.0",
          updateComponents: {
            surfaceId: "bad-opts",
            components: [
              {
                id: "root",
                component: "QuestionCard",
                questions: [
                  {
                    id: "q1",
                    prompt: "Too many options?",
                    options: Array.from({ length: 10 }, (_, i) => ({ id: `o${i}`, label: `Opt ${i}` })),
                  },
                ],
              },
            ],
          },
        },
      ]),
    /1 to 9 options/i,
  );

  assert.throws(
    () =>
      applyA2uiMessages([], [
        { version: "1.0", createSurface: { surfaceId: "bad-ptr", catalogId: A2UI_BOTKINS_CATALOG_ID } },
        {
          version: "1.0",
          updateComponents: {
            surfaceId: "bad-ptr",
            components: [
              {
                id: "root",
                component: "QuestionCard",
                questions: [{ id: "q1", prompt: "Valid?", options: [{ id: "a", label: "A" }] }],
                answersPath: "answers-without-slash",
              },
            ],
          },
        },
      ]),
    /answersPath/,
  );
});

test("desktop restores the accepted answer from the receipt even after a model replacement or stale retry", async () => {
  const { A2uiSurface } = await loadDesktopA2uiSurface();
  const surfaceId = "pick";
  const { surfaces } = applyA2uiMessages([], [{ version: "1.0", createSurface: {
    surfaceId, catalogId: A2UI_BOTKINS_CATALOG_ID, components: [{
      id: "root", component: "QuestionCard", submitAction: { event: { name: "choose" } },
      questions: [{ id: "day", prompt: "When?", options: [{ id: "sat", label: "Saturday" }] }],
    }],
  } }]);
  const chat = { id: "chat", messages: [{ a2uiSurfaces: [surfaces.get(surfaceId)] }] };
  let attempts = 0;
  const ws = { chat: () => chat, state: { runs: [] }, save() {}, submit() { if (++attempts === 1) throw new Error("Queue full"); } };
  const payload = { surfaceId, sourceComponentId: "root", name: "choose", actionId: "pick:root:choose:0", context: { answers: { day: { optionId: "sat" } } } };
  assert.throws(() => handleChatA2uiAction(ws, chat.id, payload), /Queue full/);
  assert.equal(handleChatA2uiAction(ws, chat.id, payload).idempotent, false);
  const retry = handleChatA2uiAction(ws, chat.id, { ...payload, dataModel: { stale: true } });
  assert.equal(attempts, 2);
  assert.deepEqual(retry.surface.dataModel, {});
  const surface = JSON.parse(JSON.stringify(retry.surface));
  const html = renderToStaticMarkup(React.createElement(A2uiSurface, { surface, chatId: chat.id, rich: true }));
  assert.match(html, /Answers sent.*Saturday/);
  assert.doesNotMatch(html, /radiogroup/);
  assert.deepEqual(summarizeA2uiSurface(surface).actions, []);
});

test("Marketplace recipe botkins/question-card validates, expands, gates catalog v3, and renders cleanly on Desktop SSR", async () => {
  const raw = readFileSync(recipePath, "utf8");
  const parsed = parseRecipeJsonStrict(raw);
  assert.equal(parsed.ok, true, `strict JSON parse failed: ${JSON.stringify(parsed.errors)}`);

  const validated = validateRecipe(parsed.value, { allowBuiltinPublisher: true });
  assert.equal(validated.valid, true, `validateRecipe failed: ${JSON.stringify(validated.errors)}`);
  assert.equal(validated.recipe.id, "botkins/question-card");
  assert.equal(validated.recipe.minCatalogVersion, 3);

  // Compatibility gating: v2 clients show Update required, v3 clients are compatible.
  assert.equal(checkRecipeCompatibility(3, { hostCatalogVersion: 3, clientCatalogVersion: 2 }).compatible, false);
  assert.equal(checkRecipeCompatibility(3, { hostCatalogVersion: 3, clientCatalogVersion: 3 }).compatible, true);

  const expanded = expandRecipeToA2uiMessages(validated.recipe, validated.recipe.sampleData, {
    surfaceId: "market-question-card",
    allowBuiltinPublisher: true,
    sendDataModel: true,
  });
  const applied = applyA2uiMessages([], expanded.messages, { now: 1_700_000_000_000 });
  const surface = applied.surfaces.get("market-question-card");
  assert.ok(surface);
  assert.equal(hasUnsupportedA2uiComponent(surface), false);

  const { A2uiSurface } = await loadDesktopA2uiSurface();
  const html = renderToStaticMarkup(
    React.createElement(A2uiSurface, {
      chatId: "preview",
      surface,
      preview: true,
    }),
  );

  assert.match(html, /a2ui-question-card/);
  assert.match(html, /Which channel should receive this update first\?/);
  assert.match(html, /How should I report back once the run finishes\?/);
  assert.equal(html.match(/role="radiogroup"/g)?.length, 2);
  assert.equal(html.match(/class="decision-pages/g)?.length, 1);
  assert.equal(new Set([...html.matchAll(/type="radio" name="([^"]+)"/g)].map((match) => match[1])).size, 2);
  assert.match(html, /Canary testers/);
  assert.match(html, /data-slot="submit"[^>]*><span[^>]*>Send</);
  assert.doesNotMatch(html, /role="tablist"|data-slot="back"|Continue/);

  // Submitted state renders clean summary + preview Start over button.
  const submittedSurface = {
    ...surface,
    dataModel: {
      ...(surface.dataModel || {}),
      status: "submitted",
      answers: {
        "release-channel": { optionId: "canary" },
        "notify-mode": { customText: "Ping team channel" },
      },
    },
  };
  const submittedHtml = renderToStaticMarkup(
    React.createElement(A2uiSurface, {
      chatId: "preview",
      surface: submittedSurface,
      preview: true,
    }),
  );
  assert.match(submittedHtml, /Answers recorded/);
  assert.match(submittedHtml, /Canary testers/);
  assert.match(submittedHtml, /Ping team channel/);
  assert.match(submittedHtml, /Start over/);
});

test("continuous question forms focus missing answers, preserve drafts and omit skipped answers", async (t) => {
  const executablePath = findChromiumExecutable();
  if (!executablePath) return t.skip("Chromium not installed");
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({ executablePath });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 570 } });
  page.setDefaultTimeout(3000);
  const { outputFiles } = await build({
    stdin: { resolveDir: join(repoRoot, "desktop/src"), loader: "tsx", contents: `
      import { createRoot } from 'react-dom/client';
      import { useState } from 'react';
      import { QuestionCard } from './AskCards';
      import A2uiQuestionCard from './A2uiQuestionCard';
      import './style.css'; import './tokens.css';
      const options = [{id:'a', label:'A'}, {id:'b', label:'B'}];
      const questions = [
        { id:'one', prompt:'First?', options, skippable:false },
        { id:'two', prompt:'Second?', options, skippable:true },
        { id:'three', prompt:'Third?', options, skippable:false, allowCustom:true },
      ];
      const root = createRoot(document.querySelector('main'));
      function Quiz() {
        const [answers, change] = useState({ two:{optionId:'a'}, three:{customText:'draft'} });
        return <A2uiQuestionCard id="example" activeIndex={2} questions={questions} answers={answers}
          onAnswersChange={change} onSubmit={answer => window.answer = answer} />;
      }
      root.render(<Quiz />);
      window.nativeAsk = () => root.render(<QuestionCard req={{id:'ask', title:'Plans', questions}} botName="Alfie" count={1} />);
    ` },
    bundle: true, jsx: "automatic", write: false, outdir: "out", loader: { ".ttf": "empty", ".woff2": "empty" },
    plugins: [{ name: "isolate-questions", setup(b) {
      b.onLoad({ filter: /\/(Avatar|RemoteHosts)\.tsx$/ }, () => ({ contents: "export const BotAvatar = () => null, HostChip = () => null;" }));
    } }],
  });
  await page.setContent("<main></main>");
  await page.evaluate(() => { window.botkins = { respond: (_, answer) => { window.answer = answer; } }; });
  for (const file of outputFiles) {
    if (file.path.endsWith(".css")) await page.addStyleTag({ content: file.text });
    if (file.path.endsWith(".js")) await page.addScriptTag({ content: file.text });
  }
  for (const native of [false, true]) {
    if (native) {
      await page.evaluate(() => { window.answer = null; window.nativeAsk(); });
      await page.locator("textarea").fill("draft");
      await page.getByRole("radio").nth(2).click();
    }
    const send = page.getByRole("button", { name: /^Send/ });
    const footer = await send.boundingBox();
    const scrolled = await page.locator(".decision-pages").evaluate(el => {
      el.scrollTop = el.scrollHeight;
      return el.scrollTop;
    });
    assert.ok(scrolled > 0);
    assert.deepEqual(await send.boundingBox(), footer);
    await send.click();
    assert.ok(await page.getByRole("radio").first().evaluate(el => el === document.activeElement));
    assert.ok(!await page.evaluate(() => window.answer));
    await page.keyboard.press(native ? "ArrowDown" : "2");
    assert.equal(await page.getByRole("radio", { checked: true }).count(), 2);
    await page.getByRole("button", { name: "Skip" }).click();
    assert.equal(await page.getByRole("textbox").inputValue(), "draft");
    await page.getByRole("textbox").press("Control+Enter");
    assert.deepEqual(await page.evaluate(() => window.answer), native
      ? { action: "answer", answers: { one: "B", three: "draft" } }
      : { one: { optionId: "b" }, three: { customText: "draft" } });
  }
});

test("QuestionCard keeps the label and selected check readable under desktop button hover styles", async (t) => {
  const executablePath = findChromiumExecutable();
  if (!executablePath) return t.skip("Chromium not installed");
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({ executablePath });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const { A2uiSurface } = await loadDesktopA2uiSurface();
  const render = (answers) => {
    const surface = {
      surfaceId: "choice", catalogId: A2UI_BOTKINS_CATALOG_ID, dataModel: { answers },
      components: [{
        id: "root", component: "QuestionCard", answersPath: "/answers",
        questions: [{ id: "design", prompt: "Which design?", options: [{ id: "a", label: "A" }] }],
      }],
    };
    return renderToStaticMarkup(React.createElement(A2uiSurface, { surface, chatId: "review", preview: true }));
  };
  const css = ["style.css", "tokens.css", "a2uiSurface.css", "a2uiQuestionCard.css"]
    .map((file) => readFileSync(join(repoRoot, "desktop/src", file), "utf8")).join("\n");
  const checkContrast = async (element) => {
    const [fg, bg, opacity, card] = await element.evaluate(async (el) => {
      await Promise.all(el.getAnimations().map((animation) => animation.finished));
      const label = el.querySelector(".a2ui-qc-btn-label") ?? el;
      const style = getComputedStyle(el);
      return [getComputedStyle(label).color, style.backgroundColor, Number(style.opacity), getComputedStyle(el.closest(".a2ui-surface")).backgroundColor];
    });
    const shown = (color) => over({ ...color, a: opacity }, parseColor(card));
    const fill = over(parseColor(bg), parseColor(card));
    assert.ok(contrastRatio(shown(over(parseColor(fg), fill)), shown(fill)) >= 4.5, `${fg} on ${bg} at ${opacity} opacity`);
    return bg;
  };
  for (const colorScheme of ["dark", "light"]) {
    await page.emulateMedia({ colorScheme });
    await page.setContent(`<style>${css}</style>${render({})}${render({ design: { optionId: "a" } })}`);
    const disabled = page.getByRole("button", { name: "Send", disabled: true });
    const send = page.getByRole("button", { name: "Send", disabled: false });
    assert.notEqual(await checkContrast(disabled), await checkContrast(send));
    await checkContrast(page.locator(".is-selected .a2ui-qc-indicator"));
    await send.hover();
    await page.mouse.down();
    await checkContrast(send);
    await page.mouse.up();
    await page.mouse.move(0, 0);
  }
});

test("Marketplace build script signs catalog containing botkins/question-card with verified digest", async (t) => {
  const tmpDir = mkdtempSync(join(tmpdir(), "botkins-qc-market-build-"));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));

  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const privPemPath = join(tmpDir, "signing.pem");
  writeFileSync(privPemPath, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  const pubSpkiB64 = Buffer.from(publicKey.export({ type: "spki", format: "der" })).toString("base64");

  const outDir = join(tmpDir, "dist");
  execFileSync(
    process.execPath,
    [join(repoRoot, "recipes/scripts/build.mjs"), "--out", outDir, "--signing-key", privPemPath],
    { cwd: repoRoot, stdio: "pipe" },
  );

  const origin = "https://recipes.botkins.app";
  const mockFetch = async (url) => {
    const parsedUrl = new URL(url);
    const localPath = join(outDir, parsedUrl.pathname.replace(/^\/+/, ""));
    const buf = readFileSync(localPath);
    return {
      ok: true,
      status: 200,
      url,
      redirected: false,
      headers: new Headers({ "content-type": "application/json" }),
      text: async () => buf.toString("utf8"),
      arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
    };
  };

  const catalog = await fetchSignedRecipeCatalog({
    origin,
    publicKey: pubSpkiB64,
    verifySignature: verifyEd25519Signature,
    fetchImpl: mockFetch,
  });

  const qcEntry = catalog.recipes.find((r) => r.id === "botkins/question-card");
  assert.ok(qcEntry, "catalog should include botkins/question-card");
  assert.equal(qcEntry.version, "1.0.0");
  assert.equal(qcEntry.minCatalogVersion, 3);
  assert.equal(qcEntry.asset.sha256.length, 64);

  const asset = await fetchVerifiedRecipeAsset(qcEntry, {
    origin,
    sha256: sha256Hex,
    fetchImpl: mockFetch,
  });
  assert.equal(asset.recipe.id, "botkins/question-card");
  assert.equal(asset.recipe.minCatalogVersion, 3);
});
