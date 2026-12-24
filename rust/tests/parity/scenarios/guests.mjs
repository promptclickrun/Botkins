// Guest links ("channel-guests-v1") through a real relay, with the guest page's own client: the
// owner's calls, what a guest reads and writes, a bot's answer, a question for the owner, and every
// way a link ends.
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { answered, browser, HOST, known, knowsGuests, masker, parseAddress, shapeOf } from "../guest-lib.mjs";
import { deviceOf, memberPhone, ownerPhone, scene } from "../team-lib.mjs";

const DAY = 24 * 60 * 60_000;
const LOOK = { "\\.look\\.head$": "the first look of a bot is picked by a hash of its random id" };
const TIMES = { ...LOOK, "\\.(durationMs|firstTokenMs)$": "a measured time" };
const CAPS = { "meta\\.capabilities\\[": "features one host does not have are not offered (base area)" };

const contentOf = (message) => (typeof message.content === "string" ? message.content : (message.content ?? []).map((part) => part.text ?? "").join(""));
const isTitle = (text) => text.startsWith("<conversation>") && text.endsWith("Reply with the title.");
const forGuest = (body) => contentOf(body.messages[0]).includes("answering in the channel");
/** The newest thing said in the conversation a bot is given to answer a guest. */
const newest = (prompt) => prompt.slice(0, prompt.lastIndexOf("\n</conversation>")).split("\n\n").at(-1);
const model = (text, body) => {
  if (isTitle(text)) return "A title";
  if (!forGuest(body)) return "Noted.";
  if (newest(text).includes("book a table")) return "I have passed that on.\n[[owner: book a table for Friday]]";
  if (newest(text).includes("count slowly")) return { text: "one two three four five six seven eight nine ten ".repeat(30), pace: 100 };
  return "We open on **Monday** at 9. The sign is in /Users/owner/Shop/sign.png. See [the plan](/Users/owner/My Shop/plan.md) and C:\\Users\\owner\\Shop\\floor.pdf.";
};

/** The invite as the phone's client takes it: the relay of this test is this computer's own, and speaks http. */
const joinable = (invite) => ({ ...invite, link: invite.link.replace(/^http:/, "https:") });
const b64 = (value) => Buffer.from(value).toString("base64");
const messagesOf = async (h, id) => (await h.raw("link.messages", id, 1e6, 200)).messages;
/**
 * The names a host makes up: a guest's upload folder and the start of an uploaded file's name. (The Rust host keeps
 * a phone's uploads in data/uploads, the JavaScript one in data/link/uploads; both keep the whole path in the message.)
 */
const paths = (value) => JSON.parse(JSON.stringify(value)
  .replace(/(guests\/[^/"]+\/)[0-9a-f]{16}\//g, "$1<folder>/")
  .replace(/data\/(link\/)?uploads\//g, "data/<uploads>/")
  .replace(/[A-Za-z0-9_-]{12}-floor-plan/g, "<n>-floor-plan"));

const bots = async (h) => {
  const ids = {};
  for (const [name, role] of [["Pip", "Assistant"], ["Scout", "Researcher"]]) {
    ids[name] = await h.raw("addBot", { name, role, instructions: "You help." });
    await h.until(() => h.parts.bots?.some((one) => one.id === ids[name]), "bot " + name);
  }
  return ids;
};
const reachable = (h, channel) => h.until(async () => (await h.raw("guestLinks", channel)).ready, "an address for guests", 30000);
/** The link a run leaves behind, and what its guest's browser remembers: for takeover.mjs. */
const left = {};
/** A new link. Its address holds the secret, so only its shape is kept. */
const make = async (h, name, channel, input) => {
  const made = await h.raw("createGuestLink", channel, ...(input ? [input] : []));
  known(h, made.url, name);
  h.keep("made " + name, { link: made.link, url: shapeOf(made.url) });
  return made;
};
/** An address with one of its four parts changed: 1 is the secret, 2 this computer's key. */
const tampered = (url, at) => {
  const [base, hash] = url.split("#");
  const parts = hash.split(".");
  parts[at] = (parts[at][0] === "A" ? "B" : "A") + parts[at].slice(1);
  return base + "#" + parts.join(".");
};
/** What is kept on disk, which either host goes on from. No secret is in it. */
const onDisk = (h, urls) => {
  const text = readFileSync(join(h.host.root, "data/guest-links.json"), "utf8");
  const kept = JSON.parse(text);
  const hashes = urls.map((url) => createHash("sha256").update("botkins-guest-v1\0" + parseAddress(new URL(url).hash).secret).digest("base64url"));
  return {
    secrets: urls.filter((url) => text.includes(parseAddress(new URL(url).hash).secret)).length,
    v: kept.v,
    address: kept.address && Object.keys(kept.address),
    links: kept.links.map((link) => Object.fromEntries(Object.entries(link).map(([key, value]) => [key, key === "hash" ? hashes.indexOf(value) : key === "room" ? typeof value : key === "pending" ? value.length : key === "guests" ? value.map((guest) => Object.fromEntries(Object.entries(guest).map(([name, inner]) => [name, name === "key" ? inner.length : inner]))) : value]))),
  };
};
/** The files under a link's folder. */
const filesOf = (h, id) => {
  try {
    return readdirSync(join(h.host.root, "data/guests", id), { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => entry.name).sort();
  } catch {
    return [];
  }
};
const keys = () => {
  const { publicKey, privateKey } = generateKeyPairSync("x25519");
  return { publicKey: publicKey.export({ format: "jwk" }).x, secretKey: privateKey.export({ format: "jwk" }).d };
};

export default [
  {
    name: "the owner's links: made, refused, changed, moved, and who may touch them",
    host: HOST,
    ignore: { ...LOOK, ...CAPS },
    run: scene(async (h) => {
      const ids = await bots(h);
      const channel = await h.call("createTopicChannel", [ids.Pip, ids.Scout], "Shop plans", "Open the bike shop");
      await reachable(h, channel);
      await h.try("guestLinks", channel);
      const unknown = "A".repeat(16);
      for (const [method, ...args] of [
        ["guestLinks"], ["guestLinks", ""], ["guestLinks", "x".repeat(201)], ["guestLinks", 5], ["guestLinks", "nowhere"], ["createGuestLink"], ["createGuestLink", "nowhere"], ["previewGuests", "nowhere"],
        ["createGuestLink", channel, "x"], ["createGuestLink", channel, []], ["createGuestLink", channel, { name: 5 }], ["createGuestLink", channel, { name: "x".repeat(201) }],
        ["createGuestLink", channel, { access: "admin" }], ["createGuestLink", channel, { expiresAt: "tomorrow" }], ["createGuestLink", channel, { expiresAt: 5 }], ["createGuestLink", channel, { expiresAt: Date.now() + 100 * DAY }],
        ["updateGuestLink", channel, "short", {}], ["updateGuestLink", channel, unknown, {}], ["renewGuestLink", channel, unknown], ["turnOffGuestLink", channel, 5], ["turnOffGuestLink", "nowhere", unknown],
      ]) await h.try(method, ...args);

      const maya = await make(h, "maya", channel, { name: "  Maya\u200b  Lee\n" + "x".repeat(60), access: "read" });
      const second = await make(h, "second", channel);
      await h.try("updateGuestLink", channel, maya.link.id, { name: "Maya", access: "write", expiresAt: Date.now() + 2 * DAY, extra: 1 });
      await h.try("updateGuestLink", channel, maya.link.id, { expiresAt: Date.now() - 1 });
      await h.try("updateGuestLink", channel, maya.link.id);
      const renewed = await h.raw("renewGuestLink", channel, maya.link.id);
      h.keep("renewed", { link: renewed.link, url: shapeOf(renewed.url), another: renewed.url !== maya.url });
      await h.try("turnOffGuestLink", channel, second.link.id);
      await h.try("updateGuestLink", channel, second.link.id, { name: "x" });
      await h.try("turnOffGuestLink", channel, second.link.id);
      await h.try("guestLinks", channel);
      const back = await h.raw("renewGuestLink", channel, second.link.id);
      h.keep("back on", { link: back.link, url: shapeOf(back.url) });
      h.keep("preview", masker()(await h.raw("previewGuests", channel)));
      h.keep("on disk", onDisk(h, [renewed.url, back.url]));

      // The owner's other phone may; a member and a gadget may not.
      const other = await ownerPhone(h, "Second");
      await other.try("guestLinks", channel);
      const invite = await h.call("link.team.createInvite", { maxUses: 5 });
      const member = await memberPhone(h, joinable(invite), "Member");
      const gadgetKeys = keys();
      const added = await h.raw("link.gadgets.add", { publicKey: gadgetKeys.publicKey, name: "Kitchen" });
      const gadget = deviceOf(h, { serverId: h.parts.meta.serverId, serverKey: h.pairing.serverKey, deviceId: added.deviceId, secretKey: gadgetKeys.secretKey, hosts: ["127.0.0.1:" + h.host.port], name: "Kitchen" }, "Gadget");
      for (const who of [member, gadget]) {
        for (const args of [["guestLinks", channel], ["previewGuests", channel], ["createGuestLink", channel, {}], ["updateGuestLink", channel, maya.link.id, { access: "write" }], ["renewGuestLink", channel, maya.link.id], ["turnOffGuestLink", channel, maya.link.id]]) await who.try(...args);
      }
      await h.try("guestLinks", channel);

      // Twenty links that work, and no more.
      for (let n = 0; n < 18; n++) await h.raw("createGuestLink", channel);
      await h.try("createGuestLink", channel);
      await h.try("turnOffGuestLink", channel, maya.link.id);
      const last = await h.raw("createGuestLink", channel);
      h.keep("one more after one was turned off", last.link.state);

      // The relay off, then a new room: links made before open nothing until they are renewed.
      await h.raw("link.host.setRelay", false);
      await h.until(async () => !(await h.raw("guestLinks", channel)).ready, "no address", 30000);
      await h.try("createGuestLink", channel);
      await h.try("renewGuestLink", channel, back.link.id);
      await h.raw("link.host.setRelay", true);
      await reachable(h, channel);
      await h.raw("link.host.resetRelay");
      await h.until(async () => (await h.raw("guestLinks", channel)).links.some((link) => link.moved), "the new address", 30000);
      h.keep("moved", (await h.raw("guestLinks", channel)).links.filter((link) => link.moved).length);
      const moved = await h.raw("renewGuestLink", channel, back.link.id);
      h.keep("renewed where it moved", { moved: !!moved.link.moved, room: parseAddress(new URL(moved.url).hash).room !== parseAddress(new URL(back.url).hash).room });
    }),
  },
  {
    name: "a guest reads, waits, uploads, writes and is answered",
    host: HOST,
    model,
    ignore: { ...TIMES, ...CAPS },
    // takeover.mjs: the other host, and then the first again, show the same guest the same view, by the same handles.
    async reads(client, parts) {
      if (!(await knowsGuests(client, parts.chats[0].id))) return {};
      const guest = browser(left.url, left.kept);
      try {
        const said = { entered: await answered(() => guest.enter()), view: await answered(() => guest.call("view")) };
        // Two refusals alike would prove nothing.
        assert.ok(said.view.ok?.view?.messages.length, JSON.stringify(said).slice(0, 300));
        return { guest: said };
      } finally {
        guest.close();
      }
    },
    run: scene(async (h) => {
      await bots(h);
      const project = await h.call("createProject", { name: "Bike shop", description: "Everything for opening day." });
      const chat = await h.call("projectChat", project);
      await h.until(() => h.chat(chat), "the project's chat");
      await h.raw("createWikiFolder", { parent: "projects", name: "bike-shop" });
      await h.raw("createWikiPage", { folder: "projects", title: "Bike shop" });
      const plan = await h.raw("createWikiPage", { folder: "projects/bike-shop", title: "Opening plan" });
      const before = await h.raw("wikiPage", plan);
      await h.raw("saveWikiPage", plan, "---\ntitle: Opening plan\nsummary: Who does what before Monday\n---\n\n# Opening plan\n\n1. Hang the sign from /Users/owner/Shop/sign.png\n2. Set out 12 bikes\n3. Photos are `file:///Users/owner/Shop/photos.zip` and ~/Shop/My Notes/list.md, 3/4 done, and/or `a/b`\n\nSee [the map](https://example.com/map).\n", before.base);
      await h.raw("saveProjectNote", project, { kind: "decision", text: "Open on Monday at 9" });
      await h.raw("saveProjectNote", project, { kind: "finding", text: "Art is in /Users/owner/Shop, and an old link was http://127.0.0.1:1/g#abc.def" });
      const uploaded = await h.raw("link.upload", { name: "floor-plan.txt", data: b64("Counter by the door") });
      await h.turn(chat, "Here is the floor plan.", { attachments: [{ path: uploaded.path, name: uploaded.name }] });
      await reachable(h, project);

      const made = await make(h, "maya", project, { name: "Maya" });
      const mask = masker();
      const kept = {};
      const maya = browser(made.url, kept);
      Object.assign(left, { url: made.url, kept });
      const keep = async (label, run) => {
        const said = await answered(run);
        h.keep(label, paths(mask(said)));
        return said.ok;
      };
      await keep("asked for a name", () => maya.enter());
      await keep("a wrong secret", () => browser(tampered(made.url, 1)).enter("Eve"));
      await keep("a wrong key", () => browser(tampered(made.url, 2)).enter("Eve"));
      await keep("a name of nothing", () => maya.enter("  \u200b "));
      await keep("a bot's name", () => maya.enter("Pip"));
      await keep("the owner's name", () => maya.enter("Owner"));
      await keep("in", () => maya.enter("Maya"));
      h.keep("remembered", !!kept.visitor);
      const second = browser(made.url);
      await keep("asked for a name, the second time", () => second.enter());
      await keep("a taken name", () => second.enter("Maya"));

      const first = await keep("view", () => maya.call("view"));
      const view = first.view;
      await keep("page", () => maya.call("page", { id: view.wiki.find((page) => page.title === "Opening plan").id }));
      await keep("no such page", () => maya.call("page", { id: "A".repeat(22) }));
      await keep("a path is no handle", () => maya.call("page", { id: "projects/bike-shop/opening-plan.md" }));
      await keep("file", () => maya.call("file", { id: view.files[0].id }));
      await keep("past the end", () => maya.call("file", { id: view.files[0].id, offset: 1000 }));
      await keep("a page is no file", () => maya.call("file", { id: view.wiki[0].id }));
      await keep("an id of the computer is no file", () => maya.call("file", { id: uploaded.path }));
      await keep("no such thing to do", () => maya.call("state"));
      await keep("the same view", () => maya.call("view", { rev: first.rev }));
      const have = Object.fromEntries(view.messages.map((message) => [message.id, message.v]));
      await keep("what it has not", () => maya.call("view", { have }));

      // Waiting for news: nothing comes until something changes.
      const began = Date.now();
      let came = false;
      const waiting = answered(() => maya.call("view", { wait: true, rev: first.rev, have })).finally(() => (came = true));
      await h.sleep(1500);
      h.keep("still waiting", !came);
      await h.raw("updateProject", project, { description: "Everything for opening day. The keys are with Sam." });
      h.keep("woken", paths(mask(await waiting)));
      h.keep("woken before the wait ran out", Date.now() - began < 20000);

      const data = Buffer.from("A list of parts\n".repeat(20000));
      const piece = await keep("first piece", () => maya.call("upload", { name: "../parts list.txt", type: "text/plain", data: data.subarray(0, 200000).toString("base64") }));
      const rest = { id: piece.id, data: data.subarray(200000).toString("base64"), at: 200000, last: true };
      await keep("last piece", () => maya.call("upload", rest));
      await keep("the same piece again", () => maya.call("upload", rest));
      await keep("a piece out of place", () => maya.call("upload", { ...rest, at: 5 }));
      await keep("an empty file", () => maya.call("upload", { name: "nothing.txt", data: "" }));
      await keep("not base64", () => maya.call("upload", { name: "x.txt", data: "!!" }));
      await keep("too big a piece", () => maya.call("upload", { name: "x.txt", data: "A".repeat(368000) }));

      const said = { key: "k1", text: "@Pip what time do you open?", files: [piece.id], quote: "Open on Monday at 9" };
      await keep("sent", () => maya.call("send", said));
      await keep("sent again", () => maya.call("send", said));
      await keep("nothing to send", () => maya.call("send", { key: "k2", text: "  " }));
      await keep("too long", () => maya.call("send", { key: "k3", text: "x".repeat(8001) }));
      await keep("six files", () => maya.call("send", { key: "k4", text: "hi", files: ["a", "b", "c", "d", "e", "f"] }));
      await keep("a file that was sent", () => maya.call("send", { key: "k5", text: "hi", files: [piece.id] }));
      const answeredBy = async (count) => {
        await h.until(async () => (await messagesOf(h, chat)).filter((one) => one.role === "assistant").length >= count, "answer " + count, 60000);
        await h.idle(chat);
      };
      await answeredBy(2);
      await keep("the answer", () => maya.call("view"));
      h.keep("the owner sees", paths(await messagesOf(h, chat)));
      h.keep("the file is kept", filesOf(h, made.link.id));

      // What a guest asks to have done waits for the owner.
      const invite = await h.call("link.team.createInvite", { maxUses: 5 });
      const member = await memberPhone(h, joinable(invite), "Member");
      const card = () => h.parts.live?.requests?.find((one) => one.chatId === chat);
      const closed = (id) => h.until(() => !h.parts.live?.requests?.some((one) => one.id === id), "the question to close", 30000);
      await maya.call("send", { key: "k6", text: "@Pip please book a table for Friday" });
      const asked = await h.until(card, "the question", 60000);
      await answeredBy(3);
      h.keep("the question", asked);
      await member.try("respond", asked.id, { action: "answer", value: "Go ahead" });
      await h.try("respond", asked.id, { action: "answer", value: "Not now" });
      await closed(asked.id);
      h.keep("after not now", (await messagesOf(h, chat)).length);
      await maya.call("send", { key: "k7", text: "@Pip please book a table, it matters" });
      const again = await h.until(card, "the question again", 60000);
      await answeredBy(4);
      await h.try("respond", again.id, { action: "answer", value: "Go ahead" });
      await closed(again.id);
      await answeredBy(5);
      h.keep("after go ahead", paths((await messagesOf(h, chat)).slice(-2)));
      await keep("what the guest sees of it", () => maya.call("view"));

      // What a bot was given to answer a guest with: the view, and nothing else.
      h.keep("asked for a guest", paths(h.model.asked.filter(({ body }) => forGuest(body)).map(({ body, last }) => ({ system: contentOf(body.messages[0]), prompt: last, messages: body.messages.length, tools: (body.tools ?? []).map((tool) => tool.function.name) }))));
      h.keep("on disk", onDisk(h, [made.url]));
      maya.close();
      second.close();
    }),
  },
  {
    name: "read only, and every way a link ends",
    host: HOST,
    model,
    ignore: { ...TIMES, ...CAPS },
    run: scene(async (h) => {
      const ids = await bots(h);
      const channel = await h.call("createTopicChannel", [ids.Pip, ids.Scout], "Shop plans", "Open the bike shop");
      await h.turn(channel, "@Pip say hello");
      await reachable(h, channel);
      const mask = masker();
      const keep = async (label, run) => {
        const said = await answered(run);
        h.keep(label, mask(said));
        return said.ok;
      };
      /** A request that is left waiting, and how it ends. */
      const waits = async (label, guest, rev, end) => {
        const began = Date.now();
        const waiting = answered(() => guest.call("view", { wait: true, rev }));
        await h.sleep(500);
        await end();
        h.keep(label, mask(await waiting));
        h.keep(label + ", at once", Date.now() - began < 15000);
      };

      const made = await make(h, "reader", channel, { name: "Ari", access: "read" });
      const kept = {};
      const reader = browser(made.url, kept);
      await keep("in", () => reader.enter("Ari"));
      const view = await keep("view", () => reader.call("view"));
      await keep("may not send", () => reader.call("send", { key: "k", text: "hi" }));
      await keep("may not upload", () => reader.call("upload", { name: "a.txt", data: b64("a") }));
      await waits("changed by the owner", reader, view.rev, () => h.raw("updateGuestLink", channel, made.link.id, { access: "write" }));
      await keep("may send now", () => reader.call("send", { key: "k", text: "Hello from outside" }));
      await h.until(async () => (await messagesOf(h, channel)).filter((one) => one.role === "assistant").length >= 2, "the answer", 60000);
      await h.idle(channel);

      let now = await keep("view again", () => reader.call("view"));
      let renewed;
      await waits("renewed while waiting", reader, now.rev, async () => (renewed = await h.raw("renewGuestLink", channel, made.link.id)));
      await keep("the old session", () => reader.call("view"));
      await keep("the old address", () => browser(made.url, kept).enter("Ari"));
      const next = browser(renewed.url, kept);
      await keep("the new address, no name asked", () => next.enter());
      now = await keep("view after renewing", () => next.call("view"));
      await waits("turned off while waiting", next, now.rev, () => h.raw("turnOffGuestLink", channel, made.link.id));
      await keep("off", () => next.call("view"));
      await keep("off at the door", () => next.enter());

      // A link turned off takes its unsent file, its waiting message and its running answer with it.
      const busy = await make(h, "busy", channel, { name: "Bea" });
      const bea = browser(busy.url);
      await bea.enter("Bea");
      await bea.call("upload", { name: "unsent.txt", data: b64("never sent"), last: true });
      h.keep("a file waits", filesOf(h, busy.link.id));
      const working = () => h.parts.runs?.some((run) => run.chatId === channel && run.status === "Working");
      await bea.call("send", { key: "k1", text: "@Pip count slowly" });
      await h.until(() => h.model.asked.some(({ body, last }) => forGuest(body) && newest(last).includes("count slowly")), "the slow answer", 60000);
      await keep("queued behind it", () => bea.call("send", { key: "k2", text: "@Pip and another thing" }));
      await keep("what waits is shown to its sender", () => bea.call("view"));
      await h.raw("turnOffGuestLink", channel, busy.link.id);
      await h.until(() => !working(), "the answer to stop", 30000);
      await h.sleep(2000);
      h.keep("no file is left", filesOf(h, busy.link.id));
      h.keep("messages after it was turned off", paths(await messagesOf(h, channel)));
      h.keep("runs after it was turned off", h.parts.runs.filter((run) => run.chatId === channel).map((run) => run.status));
      h.keep("asked after it was turned off", h.model.asked.filter(({ body }) => forGuest(body)).length);

      const short = await make(h, "short", channel, { name: "Cy", expiresAt: Date.now() + 4000 });
      const cy = browser(short.url);
      await keep("in before it expires", () => cy.enter("Cy"));
      const soon = await keep("view before it expires", () => cy.call("view"));
      await keep("expired while waiting", () => cy.call("view", { wait: true, rev: soon.rev }));
      await keep("expired", () => cy.call("view"));
      await keep("expired at the door", () => cy.enter());
      await h.try("guestLinks", channel);

      const put = await make(h, "put", channel, { name: "Di" });
      const di = browser(put.url);
      await di.enter("Di");
      const open = await keep("view before the archive", () => di.call("view"));
      await waits("archived while waiting", di, open.rev, () => h.raw("setChatFlags", channel, { archived: true }));
      await keep("archived", () => di.call("view"));
      await keep("archived at the door", () => di.enter());
      await h.try("createGuestLink", channel);
      await h.try("renewGuestLink", channel, put.link.id);
      await h.raw("setChatFlags", channel, { archived: false });
      await keep("out of the archive", () => di.enter());
      await keep("and open again", () => di.call("view"));
      await h.raw("deleteChat", channel);
      await keep("gone", () => di.call("view"));
      await keep("gone at the door", () => di.enter());
      await h.try("guestLinks", channel);
      h.keep("on disk", onDisk(h, [renewed.url, busy.url, short.url, put.url]));
      for (const guest of [reader, next, bea, cy, di]) guest.close();
    }),
  },
];
