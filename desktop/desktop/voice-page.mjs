/**
 * Which of the app's pages a live voice is on. The main window and the dock can each hold a call, and
 * one goes on at a time. A page hears what its call says, and only the page that asked for a WebRTC
 * connection may make one, and only while it needs it.
 *
 * Nothing of Electron or a host is imported: desktop/main.mjs and the Rust host's shell both pass each
 * voice call of a page through `run` and use the rest from their window.
 */
import { AsyncLocalStorage } from "node:async_hooks";

const OPEN = "default_public_interface_only";
const SHUT = "disable_non_proxied_udp";
/** The calls of a page that change whose the voice is, or what the page may connect to. */
const VOICE_CALLS = new Set(["beginLiveVoice", "startLiveVoice", "endLiveVoice", "previewLiveVoice"]);

/**
 * @param options.main  () → the main window's web contents, or null.
 * @param options.end   (id) → ends the live voice of a page that went away: a closed window can't do it itself.
 */
export function createVoicePage({ main, end }) {
  /** @type {{ page: any, id: string } | null} `id` is the call's binding, and its session once it has one. */
  let call = null;
  const open = new Set(), watched = new WeakSet(), asking = new AsyncLocalStorage();
  const there = (page) => !!page && !page.isDestroyed();

  function shut(page) {
    open.delete(page);
    if (there(page)) page.setWebRTCIPHandlingPolicy(SHUT);
  }
  function finish(id) {
    if (id) Promise.resolve().then(() => end(id)).catch(() => {});
  }
  function lost(page) {
    open.delete(page);
    if (call?.page !== page) return;
    const { id } = call;
    call = null;
    finish(id);
  }
  function take(page) {
    const before = call?.page;
    call = { page, id: "" };
    if (before && before !== page) {
      if (there(before)) before.send("live-voice", { sessionId: "", type: "taken" });
      shut(before);
    }
    if (watched.has(page)) return;
    watched.add(page);
    page.once("destroyed", () => lost(page));
    page.on("render-process-gone", () => lost(page));
  }

  return {
    /** The page a call is on, or null. */
    page: () => (there(call?.page) ? call.page : null),
    /** Does a page's call by `act`, and keeps up with what it means for the voice. */
    async run(page, name, args, act) {
      if (!VOICE_CALLS.has(name)) return act();
      const before = call;
      if (name === "beginLiveVoice") take(page);
      const mine = call;
      let failed = true;
      try {
        const answer = await asking.run(page, act);
        failed = false;
        const id = name === "beginLiveVoice" ? answer?.handle : name === "startLiveVoice" ? answer?.id : "";
        // The page went away while its call was still starting.
        if (id && !there(page)) finish(id);
        else if (id && mine?.page === page) mine.id = id;
        return answer;
      } finally {
        const over = name === "endLiveVoice" || (name === "startLiveVoice" && failed) || (name === "previewLiveVoice" && (failed || !!args[0]?.stop));
        if (name === "endLiveVoice" && call && call === before && call.page === page && (!args[0] || !call.id || call.id === args[0])) call = null;
        if (over && (call?.page !== page || failed)) shut(page);
      }
    },
    /** The host says whether its voice needs WebRTC. It is for the page that asked, or the one the call is on. */
    peerToPeer(on) {
      const asked = asking.getStore();
      if (on) {
        const page = [asked, call?.page, main()].find(there);
        if (!page) return;
        open.add(page);
        return page.setWebRTCIPHandlingPolicy(OPEN);
      }
      // What one page ends is never the other's: its late goodbye may come while a new call starts there.
      for (const page of asked ? [asked] : open.has(call?.page) ? [call.page] : [...open]) shut(page);
    },
  };
}
