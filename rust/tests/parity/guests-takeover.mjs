// A guest link made on one host goes on with the other, on the same folder, both ways round: the
// guest comes back without a name, is shown the same channel by the same handles, writes and is
// answered there, and when the link is turned off there it stays off on the first host too.
//
//   node guests-takeover.mjs [--bin-ready]
//
// takeover.mjs checks that each host shows the same; this one goes on writing.
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { answered, browser, HOST } from "./guest-lib.mjs";
import { buildRust, hostFor, phone, startJs, startRust } from "./lib.mjs";
import { startModel } from "./model.mjs";

if (!process.argv.includes("--bin-ready")) buildRust();

const forGuest = (body) => String(body.messages[0].content).includes("answering in the channel");

async function walk([first, second]) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "bk-guests-")));
  // The one that is kept in the folder is asked by both hosts, so one server answers them both.
  const model = await startModel((_text, body) => (forGuest(body) ? "We open on Monday at 9." : "Noted."));
  const start = (kind) => kind({ ...HOST, env: { ...HOST.env, BOTKINS_KEY_SOURCE: "none" }, folder: root });
  let host, back, guest;
  try {
    host = await start(first);
    const h = await hostFor(host, model);
    const bot = await h.raw("addBot", { name: "Pip", role: "Assistant", instructions: "You help." });
    await h.until(() => h.parts.bots?.some((one) => one.id === bot), "the bot");
    const channel = await h.raw("createTopicChannel", [bot], "Shop plans", "Open the bike shop");
    await h.until(async () => (await h.raw("guestLinks", channel)).ready, "an address for guests", 30000);
    const made = await h.raw("createGuestLink", channel, { name: "Maya" });
    const kept = {};

    /** Sends, and gives the view once the bot's answer is in it. */
    const say = async (key, text) => {
      const replies = (view) => view.messages.filter((message) => message.by.kind === "bot").length;
      const before = replies((await guest.call("view")).view);
      await guest.call("send", { key, text });
      for (const end = Date.now() + 60000; ; await new Promise((done) => setTimeout(done, 100))) {
        const { view } = await guest.call("view");
        if (replies(view) > before && !view.working) return view;
        assert.ok(Date.now() < end, "no answer on the " + host.kind + " host");
      }
    };

    guest = browser(made.url, kept);
    await guest.enter("Maya");
    const one = await say("k1", "@Pip what time do you open?");
    const seen = await guest.call("view");
    guest.close();
    h.client.stop();
    await host.stop();

    host = await start(second);
    back = await phone(host, undefined, h.pairing);
    guest = browser(made.url, kept);
    assert.equal(await guest.enter(), null, "asked for a name again");
    const again = await guest.call("view");
    assert.deepEqual(again, seen, "the view changed with the host");
    const two = await say("k2", "@Pip and on Tuesday?");
    assert.deepEqual(two.messages.slice(0, one.messages.length).map((message) => message.id), one.messages.map((message) => message.id), "a message's handle changed");
    await back.client.call("turnOffGuestLink", channel, made.link.id);
    assert.deepEqual(await answered(() => guest.call("view")), { refused: "off" });
    guest.close();
    back.client.stop();
    await host.stop();

    host = await start(first);
    back = await phone(host, undefined, h.pairing);
    const links = await back.client.call("guestLinks", channel);
    assert.deepEqual(links.links.map((link) => [link.id, link.state, link.guests.map((each) => each.name)]), [[made.link.id, "off", ["Maya"]]]);
    guest = browser(made.url, kept);
    assert.deepEqual(await answered(() => guest.enter()), { refused: "off" });
    const { messages } = await back.client.call("link.messages", channel, 1e6, 200);
    assert.deepEqual(messages.filter((message) => message.from?.kind === "guest").map((message) => message.text), ["@Pip what time do you open?", "@Pip and on Tuesday?"]);
    assert.equal(messages.filter((message) => message.toGuest).length, 2);
  } catch (error) {
    throw new Error(error.message + "\n" + (host?.log().slice(-2500) ?? ""), { cause: error });
  } finally {
    guest?.close();
    back?.client.stop();
    await host?.stop();
    await model.close();
    if (!process.env.KEEP) rmSync(root, { recursive: true, force: true });
  }
}

let failed = 0;
for (const [name, order] of [["made on the JavaScript host", [startJs, startRust]], ["made on the Rust host", [startRust, startJs]]]) {
  try {
    await walk(order);
    console.log("goes on: " + name);
  } catch (error) {
    failed++;
    console.log("FAIL " + name + "\n" + error.message);
  }
}
process.exit(failed ? 1 : 0);
