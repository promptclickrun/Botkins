import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { REMOTE_METHODS, WORKSPACE_CALLS } from "../link/methods.mjs";
import { handSpaceEvents } from "./space-events.mjs";

/**
 * The capabilities that are a promise about the workspace's own code, not only a list of calls it
 * answers. "plugin-starts-v1" (desktop/plugins.mjs): what the workspace says a plugin starts is
 * what it starts. The link tells such a name only while the workspace that made the promise
 * answers: a look or a call that cannot reach it drops the name, and only a later answer that
 * carries the whole list brings it back.
 *
 * What this cannot close: a workspace container swapped for an older image faster than one look
 * (it is reached every time, so nothing is dropped), and a call that arrives after the swap and
 * before the next look. Each description of a plugin therefore carries its own mark (`starts: 1`),
 * which is never saved and which an older workspace cannot make. The name stays for the sentence
 * "update the app on your computer", which has no description to carry a mark.
 */
export const PROMISES = ["plugin-starts-v1", "screen-tab-v1", "screen-tab-recovery-v1"];

// What the socket client (desktop/headless/transport.mjs) raises when its own timer runs out. It has no code.
const TRANSPORT_TIMEOUT = "The workspace did not answer.";
// What the workspace says to an action that it does not know, which only an older workspace does for an action this link asks for (desktop/headless/workspace.mjs).
const UNKNOWN_ACTION = "Unknown workspace action.";
// The two actions for which a current workspace can say that too, with no cut or no spaces (see `request`).
const ANSWERED_BY_CURRENT = new Set(["team", "spaces", "guests"]);

/**
 * True when the workspace could not be reached, false when it answered, also with an error.
 * - An error with any code is a failed connection (`ENOENT`, `ECONNRESET`, `EACCES`, ...): an answer
 *   of the workspace's own, also a refusal, is rebuilt by `workspaceRequest` from its text and has no code.
 * - A body that is not JSON: `jsonBody` in transport.mjs lets the `SyntaxError` of `JSON.parse` go on as it is.
 *   That is half an answer, from something that is not a healthy workspace, so it counts as not reached.
 * - The client's own timer, by its message.
 */
function unreached(error) {
  if (typeof error?.code === "string") return true;
  if (error instanceof SyntaxError) return true;
  return error?.message === TRANSPORT_TIMEOUT;
}

/**
 * What a call that names no person, or one that cannot be read, is answered with. The link always
 * names who called, so such a call means the two containers do not fit each other, most likely
 * because they are from two versions. It is refused: taken as the owner's it would have the
 * owner's limits, and marked as someone else's it would leave that mark in the owner's own chats.
 */
export const NO_PERSON = "This computer's two Botkins containers are not the same version. Update both.";

/**
 * Who called, as it crosses from the link's container to the workspace's: the link's own words
 * for a person, and nothing else a caller could add. Both sides cut it the same way, and both
 * refuse a call with no person they can read.
 */
export function callContext(context) {
  const principal = context?.principal;
  if (principal?.kind === 'owner') return { principal: { kind: 'owner' },
    ...(typeof context.resumeDevice === 'string' && context.resumeDevice.length <= 200 && { resumeDevice: context.resumeDevice }) };
  // (No member is called "owner": the link never makes that id, and a rule that reads a person's id would take it for the owner.)
  if (principal?.kind === "member" && typeof principal.memberId === "string" && principal.memberId && principal.memberId !== "owner")
    return { principal: { kind: "member", memberId: principal.memberId.slice(0, 200), name: typeof principal.name === "string" ? principal.name.slice(0, 200) : "", ...(typeof principal.groupId === "string" && { groupId: principal.groupId.slice(0, 200) }) } };
  throw new Error(NO_PERSON);
}

/**
 * `spaceEvent` is called with each event that a person's note or change made in the workspace (host.mjs hands it to the
 * link). `team` answers the cut of the team that the workspace is told, with its revision ({ cut, rev },
 * desktop/headless/team-cut.mjs), or null when there is none to tell. The revision goes with every
 * call and every look, and the whole cut is sent whenever the workspace does not hold that one.
 */
export function headlessBackend(rawRequest, version, { team = () => null, log = (line) => console.error(line), clock = () => performance.now(), spaceEvent, loginNames } = {}) {
  const changes = new EventEmitter();
  // The revision the workspace last said it holds.
  let held = null;
  let telling;
  // A workspace from before this takes no cut, and knows nothing of spaces. It is not asked again until it starts anew.
  let deaf = false;
  let noSpaces = false;
  // A cut that the workspace refused is not sent again at every look: later each time, up to a minute.
  let refused = null;
  let saidWhy = "";
  // A member who was removed while the workspace could not be reached: said again at each look until it is heard.
  const toRelease = new Set();
  /**
   * The team as it is now, read anew each time: never one from before a wait. A team that cannot
   * be cut (a name or a list over its limit) gives no cut. Members then get the narrowest limits,
   * the owner's calls go on as they are, and the log says why once.
   */
  function current() {
    try {
      return team();
    } catch (error) {
      const why = String(error?.message ?? error);
      if (why !== saidWhy) log("The workspace is told nothing about the team (" + why + "). Team members get the narrowest limits until that is put right.");
      saidWhy = why;
      return null;
    }
  }
  /**
   * Sends the cut when the workspace does not hold the one the link has now, one at a time. It
   * carries no cut across a wait: after each wait it reads the team again, so a cut from before a
   * change is never sent after the one from after it. A workspace that cannot take the cut holds
   * none, and its members get the narrowest limits.
   */
  async function tell() {
    for (let tries = 0; tries < 4; tries++) {
      while (telling) await telling;
      const now = current();
      if (!now || deaf || held === now.rev) return;
      if (refused?.rev === now.rev && clock() < refused.until) return;
      telling = request("team", [now.cut, now.rev])
        .then(
          (rev) => {
            held = rev === now.rev ? rev : null;
            refused = null;
          },
          (error) => {
            held = null;
            if (/Unknown workspace action/.test(String(error?.message))) deaf = true;
            else {
              const times = refused?.rev === now.rev ? refused.times + 1 : 1;
              refused = { rev: now.rev, times, until: clock() + Math.min(60_000, 750 * 2 ** times) };
            }
          },
        )
        .finally(() => { telling = undefined; });
      await telling;
    }
  }
  /** One of the app's own three for Spaces. A workspace from before spaces is not asked again while it runs. */
  async function spaces(name, ...args) {
    if (noSpaces) throw new Error("This computer's app doesn't support that yet.");
    try {
      return await request("spaces", [name, ...args]);
    } catch (error) {
      if (/Unknown workspace action/.test(String(error?.message))) noSpaces = true;
      throw error;
    }
  }
  /** A member who left: what they made passes to the owner and what they set stops. Kept and said again until the workspace has heard it. */
  async function release(person) {
    toRelease.add(person);
    await spaces("release", person);
    toRelease.delete(person);
  }
  let snapshot = { bots: [], chats: [], runs: [], settings: {} };
  let revision = null;
  let available = false;
  let hasVideo = false;
  let superKey = false;
  let hasPointer = false;
  let hasGeofence = false;
  // Set when the list of capabilities was dropped: the next look asks for a whole answer, so a
  // workspace that comes back with the same epoch still sends its list.
  let needList = false;
  // Counts the drops of the list, so that a look that was asked before one is not taken as an answer after it.
  let drops = 0;
  let reading;
  /** Drops the names that are a promise about the workspace's code. True when there was one. */
  function dropPromises() {
    const kept = backend.capabilities.filter((name) => !PROMISES.includes(name));
    const had = kept.length !== backend.capabilities.length;
    backend.capabilities = kept;
    needList = true;
    drops++;
    return had;
  }
  /**
   * A request to the workspace. When it cannot be reached, or it does not know an action that this
   * link asks for (an older workspace), the promise is dropped and the same error goes on. No other refusal does that.
   * Two actions are left out of the second rule: `team` and `spaces`. A current workspace says
   * "Unknown workspace action." to them too (desktop/headless/workspace.mjs: `team` when it has no
   * team cut, `spaces` when it has no spaces or is asked for a call it does not have). Those two are
   * the only actions that throw it for a reason other than "this action does not exist": `dispatch`
   * throws it for a name it has no entry for, which every current workspace has for the rest. `tell`
   * and `spaces` read the refusal themselves (`deaf`, `noSpaces`).
   */
  async function request(...args) {
    try {
      return await rawRequest(...args);
    } catch (error) {
      const olderWorkspace = error?.message === UNKNOWN_ACTION && !ANSWERED_BY_CURRENT.has(args[0]);
      if ((unreached(error) || olderWorkspace) && dropPromises()) changes.emit("change");
      throw error;
    }
  }
  async function openWorkspaceVideo({ signal, ...options }) {
    const id = randomUUID();
    let seq = 0;
    let closed = false;
    function close() {
      if (closed) return;
      closed = true;
      signal.removeEventListener("abort", close);
      void request("videoClose", [id]).catch(() => {});
    }
    signal.throwIfAborted();
    signal.addEventListener("abort", close, { once: true });
    try {
      const { mimeType } = await request("videoOpen", [id, options]);
      signal.throwIfAborted();
      return { mimeType, close, read: async () => Buffer.from(await request("videoRead", [id, seq++]), "base64") };
    } catch (error) {
      close();
      throw error;
    }
  }
  // ScreenTab gives us a UUID string, not its session object.
  const tabIds = new Map();
  let controller;
  let tabGeneration = 0;
  const workingTab = {
    paused: false,
    async request(action, token, options = {}) {
      if (action !== "stop" && options.recovery === true && !backend.capabilities.includes("screen-tab-recovery-v1")) {
        throw new Error("Update the workspace before recovering browser control.");
      }
      if (action === "show" && backend.capabilities.includes("screen-tab-v1") && !tabIds.has(token)) tabIds.set(token, randomUUID());
      const id = tabIds.get(token);
      if (!id || (action !== "stop" && !backend.capabilities.includes("screen-tab-v1"))) {
        throw new Error("Reconnect to a workspace with browser viewing enabled.");
      }
      const generation = ++tabGeneration;
      if (action === "take") {
        workingTab.paused = true;
        await workingTab.onPause?.();
      }
      let opened = false;
      try {
        const reply = await request("workingTab", [action, id, options]);
        // Retain the original association after disconnect. A chat resume
        // may arrive on a later conditional state read, without a viewer.
        if (action === 'take') controller = { id, token };
        if (action === 'back' && reply.paused === false) controller = null;
        if (generation === tabGeneration) workingTab.paused = reply.paused === true;
        opened = true;
        return reply.result;
      } finally {
        if ((action === "stop" || (action === "show" && !opened)) && tabIds.get(token) === id) tabIds.delete(token);
      }
    },
  };
  const backend = {
    workingTab,
    headless: true,
    capabilities: [],
    info: () => ({ app: "botkins", version, platform: "linux" }),
    displayStatus: () => available ? { available: true, kind: "xvfb" } : { available: false, note: "The virtual display is unavailable." },
    snapshot: () => snapshot,
    chat: (id) => (snapshot?.chats ?? []).find((chat) => chat.id === id) ?? null,
    chats: () => snapshot?.chats ?? [],
    bot: (id) => (snapshot?.bots ?? []).find((bot) => bot.id === id) ?? null,
    bots: () => snapshot?.bots ?? [],
    subscribe(listener) {
      changes.on("change", listener);
      return () => changes.off("change", listener);
    },
    // `context` says who called ({ principal } from the link). It goes with the call. The
    // workspace marks a member's chat and message as theirs, and holds their turn to a member's limits.
    async call(method, args, context) {
      if (!REMOTE_METHODS.has(method) && !WORKSPACE_CALLS.has(method)) throw new Error("Unknown workspace call.");
      const who = callContext(context);
      // The workspace hears of a change to the team before the call that follows it: a member who
      // was removed, or moved to a smaller role, does not get one more turn under the old one.
      await tell();
      // The revision is read after that wait, and the call follows it with no wait in between.
      const value = await request("call", [method, args, who, current()?.rev ?? null]);
      await refresh();
      return value;
    },
    // What a guest's browser asked (desktop/link/guests.mjs).
    guests: (action, ...args) => request("guests", [action, ...args]),
    // The app's own half of Spaces, for the link itself and never for a device (desktop/link/SPACES.md).
    spaces: {
      ensure: (person) => spaces("ensure", person),
      release,
      snapshot: (id, options) => spaces("snapshot", id, options),
    },
    stepDetail: (chatId, runId, stepId) => request("stepDetail", [chatId, runId, stepId]),
    async setLook(...args) { await request("setLook", args); await refresh(); },
    frames: { page: (id) => request("framePage", [id]), chatFor: (id) => request("frameChat", [id]) },
    extras: {
      screenAssist: (...args) => request("screenAssist", args),
      adoptMcpSignIn: (...args) => request("adoptMcpSignIn", args),
      startMcpSignIn: (...args) => request("startMcpSignIn", args),
      finishMcpSignIn: (...args) => request("finishMcpSignIn", args),
    },
    get onGeofence() {
      return hasGeofence ? (payload, meta) => request("geofence", [payload, meta]) : undefined;
    },
    screen: {
      get superKey() { return available && superKey; },
      get openVideo() { return available && hasVideo ? openWorkspaceVideo : undefined; },
      displays: () => request("displays"),
      permissions: () => request("permissions"),
      get pointer() { return available && hasPointer ? () => request("pointer") : undefined; },
      async capture(options) {
        const shot = await request("capture", [options]);
        return { ...shot, jpeg: Buffer.from(shot.jpeg, "base64") };
      },
    },
  };
  // LinkHost takes a synchronous snapshot. One conditional read covers all
  // connected phones. A new Electron process has a new revision namespace.
  function refresh() {
    reading ??= (async () => {
      // The look has its own handling below, so it goes to the workspace without the one in `request`.
      const dropsBefore = drops;
      const beforeTab = tabGeneration;
      try {
        const next = await rawRequest("state", [needList ? null : revision, current()?.rev ?? null]);
        if (controller && next.tabResumed?.controller === controller.id) {
          const active = [...tabIds].find(([, id]) => id === next.tabResumed.active)?.[0];
          if (active) tabIds.delete(active);
          workingTab.onChatResume?.(controller.token, active);
          controller = null;
        }
        if (beforeTab === tabGeneration && typeof next.tabPaused === "boolean") workingTab.paused = next.tabPaused;
        const newEpoch = String(next.version).split("/")[0] !== String(revision).split("/")[0];
        // A workspace that started again holds no cut, and says so here.
        if (newEpoch) {
          deaf = false;
          noSpaces = false;
          refused = null;
        }
        // What the workspace holds is what it said just now. The team may have changed during that
        // wait, so it is read again (in `tell`), never taken from before the wait.
        if (!telling) held = typeof next.team === "string" ? next.team : null;
        await tell();
        for (const person of [...toRelease]) await release(person).catch(() => {});
        const changed = revision !== next.version || available !== next.display || hasGeofence !== (next.geofence === true);
        if (next.snapshot) {
          snapshot = next.snapshot;
          // Only an answer that carries the whole list sets it. One that was asked before a drop
          // (a call failed while it was on its way) is not that: it cannot bring a promise back.
          const list = Array.isArray(next.capabilities) ? next.capabilities : [];
          const stale = drops !== dropsBefore;
          backend.capabilities = stale ? list.filter((name) => !PROMISES.includes(name)) : list;
          needList = stale;
        } else if (newEpoch) {
          // The list is a promise about the workspace's own code. This is another start of it, so the
          // old list is not told (it always sends a new one here; this is only for a reply that does not).
          backend.capabilities = [];
          needList = true;
        }
        revision = next.version;
        available = next.display === true;
        hasVideo = next.video === true;
        superKey = next.superKey === true;
        hasPointer = next.pointer === true;
        hasGeofence = next.geofence === true;
        // What people did in a space since the last look (a workspace from before this sends none). The snapshot above is already
        // the one that holds it. Handed over before the change is told, so that nothing that listens there can lose it.
        handSpaceEvents(next.spaceEvents, spaceEvent);
        if (changed) changes.emit("change");
        // A workspace from before vault lookup asks for nothing. Each new request
        // gets one answer. A missed reply can be repeated on the next refresh.
        if (loginNames && Array.isArray(next.loginLookups))
          await Promise.allSettled(next.loginLookups.slice(0, 8).map(async ({ id, chatId, origin }) => {
            if (typeof id === "string" && typeof chatId === "string")
              await rawRequest("loginNames", [id, await loginNames(chatId, origin)]);
          }));
      } catch {
        // The workspace may come back from an older image. A name that is a promise about the
        // workspace's own code is therefore not told while it cannot be reached. The other names
        // stay: without them a phone would say "update the app" for a computer that only cannot
        // be reached. The next look asks for a whole answer, and that answer replaces the list.
        const hadPromise = dropPromises();
        if (available || hadPromise || hasGeofence) {
          available = false;
          hasGeofence = false;
          changes.emit("change");
        }
      }
    })().finally(() => { reading = undefined; });
    return reading;
  }
  return { backend, refresh, screenInput: (job) => request("input", [job]) };
}
