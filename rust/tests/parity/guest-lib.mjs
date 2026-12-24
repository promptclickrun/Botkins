// What the guest link scenarios share: a relay of their own on this computer, the guest page's own
// client, and what a guest is shown with everything a host makes up for itself taken out.
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const root = new URL("../../../", import.meta.url);
const { buildSync } = createRequire(new URL("desktop/package.json", root))("esbuild");
const { createRelay } = await import(new URL("mobile/relay/node/server.mjs", root));

// The page's client is written for a bundler, so it is bundled here as the relay's page is.
const bundle = buildSync({ entryPoints: [fileURLToPath(new URL("mobile/relay/guest/client.ts", root))], bundle: true, format: "esm", platform: "neutral", write: false }).outputFiles[0].text;
export const { GuestClient, parseAddress, Refusal, Offline } = await import("data:text/javascript;base64," + Buffer.from(bundle).toString("base64"));

// The relay says who comes and goes, which would bury what differs.
const say = console.log;
console.log = (first, ...rest) => (String(first).startsWith('{"event":') ? undefined : say(first, ...rest));
const relay = createRelay({ limits: false, pushUpstream: "off" });
await new Promise((done) => relay.listen(0, "127.0.0.1", done));
relay.unref();
export const RELAY = "http://127.0.0.1:" + relay.address().port;
/** Both hosts reach this relay, as one a server's owner set up: a trial run stays off any other. */
export const HOST = { env: { BOTKINS_RELAY_URL: RELAY, BOTKINS_RELAY_OWN: "1" } };

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const HANDLE = /^[A-Za-z0-9_-]{22}$/;

/** A guest's browser. `kept` is what it remembers between visits, so another tab of it can be opened. */
export function browser(url, kept = {}) {
  const client = new GuestClient(parseAddress(new URL(url).hash), RELAY, { get: () => kept.visitor ?? null, set: (value) => (kept.visitor = value) });
  // A computer that has only just started may not have reached the relay yet.
  const reach = async (run) => {
    for (let tries = 0; ; tries++) {
      try {
        return await run();
      } catch (error) {
        if (!(error instanceof Offline) || tries > 200) throw error;
        await sleep(50);
      }
    }
  };
  return {
    kept,
    /** Null once in; else what the page shows beside the question for a name. */
    enter: (name) => reach(() => client.enter(name)),
    call: (op, args) => reach(() => client.call(op, args)),
    close: () => client.rest(),
  };
}

/** Whether the host a phone talks to has guest links at all: 0.17.99, which a person can go back to, has none. */
export const knowsGuests = (client, chat) =>
  client.call("guestLinks", chat).then(
    () => true,
    (error) => !/can't be done from a phone/.test(error.message),
  );

/** What a guest was answered, or why not. */
export const answered = async (run) => {
  try {
    return { ok: (await run()) ?? null };
  } catch (error) {
    return error instanceof Refusal ? { refused: error.code, ...(error.message && { message: error.message }) } : { error: error.message };
  }
};

/**
 * A guest's handles are made from the link's random id, and a view's and a message's version from
 * times: a handle is named by where it first appeared, so that the same one is seen to come back.
 */
export function masker() {
  const named = new Map();
  const name = (id) => named.get(id) ?? named.set(id, "<handle " + (named.size + 1) + ">").get(id);
  const mask = (value) => {
    if (Array.isArray(value)) return value.map(mask);
    if (!value || typeof value !== "object") return value;
    return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, key === "id" && typeof inner === "string" && HANDLE.test(inner) ? name(inner) : (key === "rev" || key === "v") && typeof inner === "string" ? "<" + key + ">" : mask(inner)]));
  };
  return mask;
}

/** A link's address by its shape: the secret, the key and the room are each host's own. */
export function shapeOf(url) {
  const address = parseAddress(new URL(url).hash);
  return { at: url.replace(RELAY, "<relay>").replace(/#.*/, "#"), parts: address && Object.fromEntries(Object.entries(address).map(([key, value]) => [key, value.length])) };
}

/** Gives a link's id and this computer's key and room names, so that both hosts call them alike. */
export function known(h, url, name) {
  const address = parseAddress(new URL(url).hash);
  h.known["<link " + name + ">"] = address.link;
  h.known["<computer's key>"] = address.key;
  h.known["<room>"] = address.room;
  return address;
}
