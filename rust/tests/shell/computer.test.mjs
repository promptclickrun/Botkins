// The desktop app on the Rust host, looking at a bot of another computer in the middle of its reply: that computer is a
// Rust host with a terminal and no window, paired with the app over 127.0.0.1. The window is given the reply and the
// thinking as text for as long as they grow, and draws them.
//
// The names of the environment that change how it runs are in app.mjs, and one more:
//   BOTKINS_FAR_HOST_BIN=<botkins-host>  is the other computer's host, of another version.
//   BOTKINS_FAR_HOST_QUIET=1             it is one that can say only whether there is text (0.18.2-preview.1): the reply is
//                                        then there without its words until it ends.
import assert from "node:assert/strict";
import test from "node:test";
import { startRust } from "../parity/lib.mjs";
import { MODEL, startModel } from "../parity/model.mjs";
import { appOn, expect, folder } from "./app.mjs";

const words = (name, count) => Array.from({ length: count }, (_, at) => name + (at + 1)).join(" ") + ".";
const quiet = process.env.BOTKINS_FAR_HOST_QUIET === "1";
/** Some seconds of thinking and some of a reply, so the window hears of each many times. */
const says = (text) => {
  const asked = /Tell me of (\w+)/.exec(text)?.[1];
  return asked && !/Reply with the title/.test(text) ? { thinking: words("thought", 60), text: words(asked, 90), pace: 50 } : "A long one";
};

test("a chat of a paired computer is opened while its bot thinks and answers", { timeout: 300000 }, async (t) => {
  const model = await startModel(says);
  const cloud = await startRust({ program: process.env.BOTKINS_FAR_HOST_BIN });
  const root = folder("bk-far-");
  const { launch, end, picture } = appOn(root);
  t.after(async () => {
    await end();
    await cloud.stop();
    await model.close();
  });
  // Start outside the conversation so each round opens it while the reply is streaming.
  const appearance = { homeScreen: "faces" };
  await cloud.call("setPreferences", [{ aiSharing: "allow", onboarded: true, appearance }]);
  await cloud.call("providerConfigure", ["openai-api", { baseUrl: model.baseUrl, api: "completions", models: [{ id: MODEL, contextWindow: 200000, maxOutput: 8192, efforts: ["low", "medium", "high"] }] }]);
  await cloud.call("setModel", ["global", null, { provider: "openai-api", model: MODEL }]);
  await cloud.call("addBot", [{ name: "Cora", role: "Helper", instructions: "Be brief.", color: "blue" }]);
  const { bots, chats } = await cloud.call("snapshot");
  const bot = bots.find((one) => one.name === "Cora").id;
  const chat = chats?.find((one) => one.botId === bot)?.id ?? (await cloud.call("createChat", [bot]).then((made) => made?.id ?? made));

  const page = await launch();
  const wrong = new Promise((_, fail) => page.on("pageerror", (error) => fail(new Error("The window broke: " + error.message))));
  wrong.catch(() => {});
  await page.getByRole("button", { name: "Allow", exact: true }).click({ timeout: 60000 });
  await page.getByRole("heading", { name: "Allow AI sharing in Botkins?" }).waitFor({ state: "detached" });
  const { pairing } = await cloud.call("startPhonePairing");
  await page.evaluate(async ([address, code, appearance]) => {
    await window.botkins.setPreferences({ onboarded: true, appearance });
    const host = await window.botkins.pairRemoteHost({ address, code });
    await window.botkins.useRemoteHost(host.id);
  }, ["127.0.0.1:" + cloud.port, pairing.code, appearance]);
  await expect.poll(() => page.evaluate(() => window.botkins.snapshot().then((state) => state.remote?.using?.state)), { timeout: 60000 }).toBe("online");

  const round = async (name, word) => {
    await page.reload();
    // This computer has no profile and no model provider of its own: what the app offers first is closed.
    const cora = page.getByRole("button", { name: /^Cora, Helper/ }).first();
    const offers = page.getByRole("button", { name: /^(Continue without a profile|Not now)$/ }).first();
    for (await cora.or(offers).first().waitFor({ timeout: 60000 }); await offers.isVisible(); await cora.or(offers).first().waitFor({ timeout: 60000 })) await offers.click();
    // What the window holds of the texts that grow, each time it looks.
    await page.evaluate(() => {
      const seen = (window.seen = { streams: [], thinking: [] });
      const look = async () => {
        const state = await window.botkins.snapshot().catch(() => null);
        for (const kind of ["streams", "thinking"]) for (const text of Object.values(state?.[kind] ?? {})) if (seen[kind].at(-1) !== text) seen[kind].push(text);
        window.looking = setTimeout(look, 60);
      };
      void look();
    });
    await cloud.call("send", [chat, "Tell me of " + word]);
    await cloud.until("the bot to think", async () => (await cloud.call("snapshot")).runs?.some((run) => run.chatId === chat && run.status === "Working"));
    await cora.click();
    await picture(page, word + "-open");
    if (!quiet) {
      const reply = page.locator("article.assistant").filter({ hasText: word + "12 " }).last();
      await Promise.race([wrong, expect(reply).toBeVisible({ timeout: 60000 })]);
      assert.ok(!(await reply.textContent()).includes(word + "90"), "the reply is still being written");
      await picture(page, word + "-half");
    }
    await Promise.race([wrong, expect(page.locator("article.assistant").filter({ hasText: word + "90" }).last()).toBeVisible({ timeout: 60000 })]);
    const seen = await page.evaluate(() => (clearTimeout(window.looking), window.seen));
    for (const kind of ["streams", "thinking"]) {
      assert.deepEqual([...new Set(seen[kind].map((text) => typeof text))], ["string"], name + ": " + kind + " is text each time");
      if (!quiet) assert.ok(seen[kind].filter((text) => text).length >= 4, name + ": " + kind + " was seen to grow, " + seen[kind].length + " times");
    }
  };
  await round("that computer in use", "roses");
  await page.evaluate(() => window.botkins.setUnifiedHosts(true));
  await round("all computers in one view", "tulips");
});
