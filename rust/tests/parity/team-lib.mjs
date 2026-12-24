// Phones that are not the owner's: a team member that joins by an invite, and a second phone of the
// owner. Each keeps its calls in the transcript under its own name.
import { across, SLOW } from "./lib.mjs";
import { checkJoin, LinkClient, pair, parseJoinUrl, parsePairingUrl, startJoin } from "../../../desktop/desktop/remote/link-client.mjs";

// Node's HTTP client can fail to set a socket option on a connection the other side has just closed,
// and does so outside of any call. That one error is let by; the call that met it times out or is tried again.
process.on("uncaughtException", (error) => {
  if (error?.syscall === "setTypeOfService") return;
  console.error(error);
  process.exit(1);
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The client of a paired device, with the parts it was sent and calls that are kept under `name`. */
export function deviceOf(h, pairing, name) {
  h.known["<device " + name + ">"] = pairing.deviceId;
  const parts = {};
  const border = h.host.border;
  const client = across(new LinkClient(pairing, { fetch, onParts: (next) => Object.assign(parts, border ? border.here(next) : next), onState() {} }), border);
  client.start();
  const until = async (check, what = "a change", ms = 10000) => {
    for (const end = Date.now() + ms * SLOW; ; await sleep(15)) {
      let value;
      try {
        value = await check();
      } catch {}
      if (value) return value;
      if (Date.now() > end) throw new Error("Timed out waiting for " + what + " on " + name + " (" + h.host.kind + ")");
    }
  };
  const attempt = async (method, args) => {
    if (process.env.TRACE) console.error(h.host.kind, name, method);
    try {
      return { ok: (await client.call(method, ...args)) ?? null };
    } catch (error) {
      return { error: error?.message ?? String(error) };
    }
  };
  const phone = {
    name, client, parts, until, pairing,
    /** Waits for the first parts. */
    ready: (first = "bots") => until(() => parts.meta && parts[first], "the first parts"),
    async call(method, ...args) {
      const said = await attempt(method, args);
      h.keep(name + " " + method, said);
      if (said.error !== undefined) throw new Error(method + ": " + said.error);
      return said.ok;
    },
    async try(method, ...args) {
      const said = await attempt(method, args);
      h.keep(name + " " + method, said);
      return said.ok;
    },
    raw: (method, ...args) => client.call(method, ...args),
    async part(partName, check = (value) => value !== undefined, pick = (value) => value) {
      await until(() => parts[partName] !== undefined && check(parts[partName]), "part " + partName);
      h.keep(name + " part " + partName, pick(parts[partName]));
      return parts[partName];
    },
    /** Waits until nothing more arrives for a moment, then keeps every part this phone holds. */
    async keepParts(label, only) {
      let last = "";
      for (let still = 0, end = Date.now() + 15000; still < 3 && Date.now() < end; await sleep(200)) {
        const now = JSON.stringify(parts);
        still = now === last ? still + 1 : 0;
        last = now;
      }
      const names = Object.keys(parts).filter((part) => !only || only.includes(part)).sort();
      h.keep(name + " " + label, Object.fromEntries(names.map((part) => [part, parts[part]])));
    },
    stop: () => client.stop(),
  };
  (h.phones ??= []).push(phone);
  return phone;
}

/** A scenario's steps, with every phone it paired stopped at the end (a stopped host must not be called). */
export const scene = (run) => async (h) => {
  if (process.env.TRACE) for (const name of ["call", "try", "raw"]) {
    const was = h[name];
    h[name] = (...args) => (console.error(h.host.kind, name, args[0]), was(...args));
  }
  try {
    await run(h);
  } finally {
    for (const phone of h.phones ?? []) phone.stop();
  }
};

/** A second phone of the owner, paired with a new link. */
export async function ownerPhone(h, name, device = { name, platform: "ios" }, first = "bots") {
  const url = (await h.host.call("startPhonePairing")).pairing.url;
  const target = parsePairingUrl(url);
  const pairing = await pair(fetch, { ...target, hosts: ["127.0.0.1:" + h.host.port] }, device);
  const phone = deviceOf(h, pairing, name);
  await phone.ready(first);
  return phone;
}

/**
 * A team member's phone: it asks to join with the invite, the owner approves (or `approve` is false and
 * the request is left pending), and it goes on as that member.
 */
export async function memberPhone(h, invite, name, { device = { name, platform: "ios", kind: "phone" }, approve = true, group } = {}) {
  const parsed = parseJoinUrl(invite.link);
  const target = { hosts: ["127.0.0.1:" + h.host.port], code: parsed.code, serverId: h.parts.meta.serverId, serverKey: parsed.serverKey, name: "the team" };
  const started = await startJoin(fetch, target, device);
  const finish = async () => {
    const result = await checkJoin(fetch, started.attempt);
    if (result.status !== "approved") throw new Error("The join was " + result.status);
    const phone = deviceOf(h, result.pairing, name);
    await phone.ready();
    return phone;
  };
  /** Learns the device's id (so that it is named alike on both hosts) without starting a client for it. */
  const learn = async () => {
    const result = await checkJoin(fetch, started.attempt);
    h.known["<device " + name + ">"] = result.pairing?.deviceId;
  };
  if (!approve) return { started, target, finish, learn };
  if (started.result.status !== "pending") throw new Error("The join was " + started.result.status);
  await h.call("link.team.approve", started.result.requestId, ...(group ? [group] : []));
  const result = await checkJoin(fetch, started.attempt);
  if (result.status !== "approved") throw new Error("The join was " + result.status);
  const phone = deviceOf(h, result.pairing, name);
  await phone.ready();
  return phone;
}

/** A call as this computer's own window: kept under "window <method>". */
export async function own(h, method, ...args) {
  let said;
  if (process.env.TRACE) console.error(h.host.kind, "window", method);
  try {
    said = { ok: (await h.host.call(method, args)) ?? null };
  } catch (error) {
    said = { error: error?.message ?? String(error) };
  }
  h.keep("window " + method, said);
  return said.ok;
}
