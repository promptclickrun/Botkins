// The installed app shell supplies the bot and navigation state. Here the
// sender uses a real paired LinkClient and a real Rust host. Keep the same
// renderer and transport for both arms, including old hosts without part counts.
import { chromium, expect } from "@playwright/test";
import { build } from "vite";
import { fileURLToPath } from "node:url";
import { defaultSettings } from "../desktop/preferences.mjs";
import { openBot } from "./welcome-helper.mjs";

export async function startRenderer() {
  process.env.VITE_BOTKINS_TIMING = "1";
  const root = fileURLToPath(new URL("../", import.meta.url));
  // The existing PDF build plugin resolves esbuild relative to cwd.
  const prior = process.cwd();
  let output;
  try {
    process.chdir(root);
    ({ output } = await build({ root, configLoader: "runner", logLevel: "error", build: { write: false, reportCompressedSize: false } }));
  } finally {
    process.chdir(prior);
  }
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || "/usr/bin/chromium" });
  return {
    stop: () => browser.close(),
    display:
      (options) =>
      async ({ id, bot, call }) => {
        const errors = [];
        const { width = 1100, mirror = true, diagnostics = true, debug = false } = options;
        let submitted = 0,
          sending,
          fail;
        const accepted = new Promise((resolve, reject) => {
          sending = resolve;
          fail = reject;
        });
        const open = async (observer) => {
          const page = await browser.newPage({ viewport: { width, height: 800 }, reducedMotion: "reduce" });
          page.setDefaultTimeout(10_000);
          // Browser setup and navigation happen outside delivery timing.
          page.setDefaultNavigationTimeout(60_000);
          page.on("pageerror", (e) => errors.push(e.message));
          await page.route("**/*", (route) => {
            const url = new URL(route.request().url());
            if (url.origin !== "http://localhost") return route.abort();
            const file = output.find((x) => "/" + x.fileName === url.pathname);
            if (!file) return route.fulfill({ status: 204 });
            return route.fulfill({
              contentType: file.code ? "application/javascript" : file.fileName.endsWith(".css") ? "text/css" : "text/html",
              body: file.code ?? file.source,
            });
          });
          await page.exposeFunction("sendToHost", async (chat, text, opts) => {
            if (observer || chat !== id || submitted++) throw Error("Unexpected submission");
            try {
              await call("send", id, text, opts);
              sending();
            } catch (e) {
              fail(e);
              throw e;
            }
          });
          await page.addInitScript(
            ({ id, bot, settings, diagnostics }) => {
              const chat = { id, botId: bot, main: true, title: "Main chat", time: Date.now(), messages: [] };
              const state = {
                settings: { ...settings, onboarded: true, aiSharing: "allow", linkPreviews: false },
                bots: [{ id: bot, name: "Scout", role: "Assistant", instructions: "", pinned: true }],
                chats: [chat],
                requests: [],
                sections: [],
                runs: [],
                childWork: [],
                streams: {},
                intents: {},
                panels: [],
                projects: [],
                tasks: [],
                skills: [],
                remote: { using: null, hosts: [], selection: 1 },
              };
              const subs = new Set();
              // Test-only observation on both versions, including hosts that
              // have no timing contract. Exclude the Playwright assertion lag.
              // Watch only the interval from completed receipt to first paint.
              let observer,
                queued = false;
              const normalized = (value) => value.replace(/\s+/g, " ").trim();
              function schedule() {
                if (queued || window.painted != null) return;
                queued = true;
                requestAnimationFrame(() =>
                  requestAnimationFrame(() => {
                    queued = false;
                    const expected = chat.messages.filter(
                      (m) => m.role === "assistant" && !m.interim && state.runs.some((r) => r.id === m.runId && r.status === "Completed"),
                    );
                    const rows = [...document.querySelectorAll(".chat-main .messages article.assistant")];
                    const clip = rows[0]?.closest(".messages")?.getBoundingClientRect();
                    if (document.visibilityState !== "visible" || !clip || !expected.length || rows.length !== expected.length) return;
                    let shown = false;
                    for (const [index, row] of rows.entries()) {
                      if (!row.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return;
                      const rect = row.getBoundingClientRect();
                      if (expected[index].a2uiSurfaces?.length) {
                        const button = row.querySelector("button.a2ui-collapsible-trigger");
                        if (!button?.checkVisibility() || button.disabled || button.getAttribute("aria-expanded") !== "false") return;
                      }
                      if (
                        rect.width <= 0 ||
                        rect.height <= 0 ||
                        !expected[index].text?.trim() ||
                        !normalized(row.innerText).includes(normalized(expected[index].text))
                      )
                        return;
                      shown ||= rect.bottom > clip.top && rect.top < clip.bottom && rect.left < clip.right && rect.right > clip.left;
                    }
                    if (shown) {
                      window.painted = performance.now();
                      observer.disconnect();
                    }
                  }),
                );
              }
              window.receive = ({ messages, runs, loaded }) => {
                if (loaded) {
                  chat.loaded = loaded;
                  chat.count = loaded.total;
                }
                if (messages) chat.messages = messages;
                if (runs) state.runs = runs;
                if (
                  window.start != null &&
                  state.runs.some((r) => r.status === "Completed") &&
                  chat.messages.some((m) => m.role === "assistant" && !m.interim)
                ) {
                  if (window.arrival == null) {
                    window.arrival = performance.now();
                    observer = new MutationObserver(schedule);
                    observer.observe(document.body, { subtree: true, childList: true, characterData: true });
                  }
                  schedule();
                }
                for (const cb of subs) cb(structuredClone(state));
              };
              window.botkins = new Proxy(
                {
                  snapshot: async () => structuredClone(state),
                  subscribe(cb) {
                    subs.add(cb);
                    return () => subs.delete(cb);
                  },
                  send(...args) {
                    window.start = performance.now();
                    return window.sendToHost(...args);
                  },
                  telemetryStatus: async () => ({ enabled: diagnostics }),
                  providers: async () => [{ id: "codex", default: true, enabled: true, connected: true, installed: true, name: "ChatGPT" }],
                  models: async () => [],
                  installedFaces: async () => [],
                  importableAgents: async () => [],
                },
                { get: (o, k) => o[k] ?? (k.startsWith("on") || k.startsWith("subscribe") ? () => () => {} : async () => undefined) },
              );
            },
            { id, bot, settings: defaultSettings, diagnostics },
          );
          await page.goto("http://localhost/index.html");
          await openBot(page, "Scout");
          return page;
        };
        const pages = await Promise.all(mirror ? [open(false), open(true)] : [open(false)]);
        const origin = pages[0];
        await origin.bringToFront();
        let pipe = Promise.resolve();
        const composer = origin.locator(".chat-main .composer textarea").first();
        return {
          receive(parts, change) {
            const key = "chat:" + id;
            if (!Object.hasOwn(change, key) && !change.runs && !change["run:" + id]) return;
            const messages = parts[key]?.messages;
            const runs = parts.runs?.filter((r) => r.chatId === id).map((r) => ({ ...r, steps: r.steps ?? [] }));
            if (debug)
              console.error(
                "Link batch",
                messages?.map((m) => [m.role, m.text?.length, !!m.clientMessageId, m.answerPartCount]),
                runs?.map((r) => r.status),
              );
            const packet = structuredClone({ messages, runs });
            pipe = pipe
              .then(() => Promise.all(pages.map((p) => p.evaluate((update) => window.receive(update), packet))))
              .catch((e) => errors.push(e.message));
          },
          async submit(prompt) {
            await composer.fill(prompt);
            await composer.press("Enter");
            let timer;
            try {
              await Promise.race([
                accepted,
                new Promise((_, reject) => {
                  timer = setTimeout(() => reject(Error("No composer submission")), 10000);
                }),
              ]);
            } finally {
              clearTimeout(timer);
            }
          },
          async finish({ run, finals }) {
            const ui = await Promise.all(
              pages.map(async (page, i) => {
                const articles = page.locator(".chat-main .messages article.assistant");
                await expect(articles).toHaveCount(finals.length);
                for (const [index, part] of finals.entries()) {
                  await expect(articles.nth(index)).toBeVisible();
                  await expect(articles.nth(index)).toContainText(part.text.trim());
                }
                if (i === 0) await page.waitForFunction(() => window.painted !== undefined);
                return page.evaluate(async (run) => {
                  await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
                  const display = performance.now();
                  const entries = performance.getEntriesByName("botkins.answer.render").filter((e) => e.detail?.run === run);
                  const articles = [...document.querySelectorAll(".chat-main .messages article.assistant")];
                  const clip = articles[0]?.closest(".messages");
                  const rect = clip?.getBoundingClientRect();
                  const inView = articles.map((row) => {
                    const box = row.getBoundingClientRect();
                    return !!(rect && box.top < rect.bottom && box.bottom > rect.top && box.left < rect.right && box.right > rect.left);
                  });
                  return {
                    checkedUs: window.start == null ? null : Math.round((display - window.start) * 1000),
                    elapsedUs: window.painted == null ? null : Math.round((window.painted - window.start) * 1000),
                    arrivalUs: window.arrival == null ? null : Math.round((window.arrival - window.start) * 1000),
                    samples: entries.length,
                    receiptUs: entries[0]?.detail.receiptUs ?? null,
                    renderUs: entries[0]?.detail.renderUs ?? null,
                    complete: entries[0]?.detail.parts ?? null,
                    cards: entries[0]?.detail.cards ?? null,
                    visible: inView.some(Boolean),
                    firstVisible: inView[0],
                    lastVisible: inView.at(-1),
                    alerts: document.querySelectorAll('[role="alert"]').length,
                    openWork: document.querySelectorAll('.work-story-line[aria-expanded="true"]').length,
                    overflow: !!clip && clip.scrollWidth > clip.clientWidth + 1,
                    focus: document.activeElement?.matches(".composer textarea") ?? false,
                  };
                }, run.id);
              }),
            );
            await pipe;
            expect(errors).toEqual([]);
            expect(submitted).toBe(1);
            expect(ui[0].arrivalUs).toBeGreaterThan(0);
            expect(ui[0].elapsedUs).toBeGreaterThanOrEqual(ui[0].arrivalUs);
            expect(ui[0].checkedUs).toBeGreaterThanOrEqual(ui[0].elapsedUs);
            if (mirror) expect(ui[1].samples).toBe(0);
            if (!diagnostics) expect(ui[0].samples).toBe(0);
            return { ...ui[0], observerSamples: ui[1]?.samples ?? null, submissions: submitted };
          },
          // Reconnect while someone is reading in the middle of the reply.
          // Deliver the same page twice, then rebuild from scratch. A fresh
          // observer cannot claim a receipt for the sender's earlier turn.
          async testReply(next) {
            await pipe;
            const packet = { messages: next.messages, runs: next.runs };
            const replay = async (page, update = packet) => {
              await page.evaluate((detail) => window.receive(detail), update);
              const replies = page.locator(".chat-main .messages article.assistant");
              await expect(replies).toHaveCount(next.finals.length);
              for (const [i, part] of next.finals.entries()) {
                await expect(replies.nth(i)).toBeVisible();
                await expect(replies.nth(i)).toContainText(part.text.trim());
              }
              await expect(page.getByRole("alert")).toHaveCount(0);
              await expect(page.locator('.work-story-line[aria-expanded="true"]')).toHaveCount(0);
            };
            const scroll = async (move) =>
              origin.locator(".chat-main .messages").evaluate(async (box, move) => {
                if (move) box.scrollTop = (box.scrollHeight - box.clientHeight) / 2;
                await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
                return {
                  first: Math.round(box.querySelector("article.assistant").getBoundingClientRect().top - box.getBoundingClientRect().top),
                  height: box.clientHeight,
                  offset: box.scrollTop,
                  range: box.scrollHeight - box.clientHeight,
                  samples: performance.getEntriesByName("botkins.answer.render").length,
                };
              }, move);
            const start = await scroll(false);
            const beginning = start.first >= -1 && start.first < start.height;
            const before = await scroll(true);
            for (let i = 0; i < 2; i++) await Promise.all(pages.map((page) => replay(page)));
            const after = await scroll(false);
            const delta = after.offset - before.offset;
            await expect(composer).toBeFocused();
            expect(after.samples).toBe(before.samples);
            if (mirror) expect(await pages[1].evaluate(() => performance.getEntriesByName("botkins.answer.render").length)).toBe(0);
            await origin.reload();
            await openBot(origin, "Scout");
            let pagesRead = 0;
            if (next.finals.at(-1)?.answerPartCount > 1) {
              // Force the answer to cross the boundary. Fetch the prefix
              // through a real Link read behind the normal renderer bridge.
              const from = next.messages.length - 1;
              const local = width === 1100;
              await origin.exposeFunction("previousAnswerPage", async (chat, index, opts) => {
                expect(chat).toBe(id);
                expect(index).toBe(Math.max(0, from - 11));
                if (local) expect(opts.before).toBe(from);
                pagesRead++;
                return next.earlier(from);
              });
              await origin.evaluate(() => {
                window.botkins.artifactMessagePage = window.previousAnswerPage;
              });
              const tail = {
                ...packet,
                messages: next.messages.slice(from),
                loaded: { local, open: true, from, total: next.messages.length, revision: 1 },
              };
              await replay(origin, tail);
              await replay(origin, tail);
              expect(pagesRead).toBe(1);
            } else await replay(origin);
            expect((await scroll(false)).samples).toBe(0);
            expect(submitted).toBe(1);
            expect(errors).toEqual([]);
            return { reload: true, pagesRead, stableFocus: true, beginning, firstTop: start.first, scrollDelta: delta, scrollRange: before.range };
          },
          // Replay the page from a new connection using the same pairing.
          // The local expansion is intentional interaction with the artifact.
          // Neither click may submit a message or call a provider.
          async testForecast(row, next) {
            const check = async (page, interactive) => {
              const article = page.locator(".chat-main .messages article.assistant");
              await expect(article).toHaveCount(1);
              await expect(article.getByText(row.headline, { exact: true })).toBeVisible();
              const toggle = article.getByRole("button", { name: "Show low", exact: true });
              const detail = article.getByText(row.detail, { exact: true });
              await expect(toggle).toBeVisible();
              await expect(toggle).toBeInViewport();
              await expect(toggle).toHaveAttribute("aria-expanded", "false");
              await expect(detail).toHaveCount(0);
              if (!interactive) return;
              await toggle.click();
              const hide = article.getByRole("button", { name: "Hide low", exact: true });
              await expect(hide).toHaveAttribute("aria-expanded", "true");
              await expect(detail).toBeVisible();
              await hide.press("Enter");
              await expect(detail).toHaveCount(0);
              await expect(toggle).toBeFocused();
              await expect(page.getByRole("alert")).toHaveCount(0);
            };
            await check(origin, true);
            if (mirror) await check(pages[1], false);
            await origin.reload();
            await openBot(origin, "Scout");
            await origin.evaluate(({ messages, runs }) => window.receive({ messages, runs }), { messages: next.messages, runs: next.runs });
            await check(origin, true);
            expect(submitted).toBe(1);
            expect(errors).toEqual([]);
            return { interactive: true, afterReload: true, peer: mirror, submissions: submitted };
          },
          async dispose() {
            await pipe;
            await Promise.all(pages.map((p) => p.close()));
          },
        };
      },
  };
}
