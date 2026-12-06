// The window's calls that this computer answers itself while another computer is in use, because the person
// is here: a file dialog (remote-dialogs.mjs), a live voice call (remote-live.mjs), and a skill file the person
// picked, which goes to the computer it was picked for or nowhere. Returns `undefined` for any other call,
// which then goes on as before (desktop/main.mjs).
import { DIALOG_CALLS, ownerArgs } from "./owner-calls.mjs";
import { remoteDialogs } from "./remote-dialogs.mjs";
import { PENDING_GONE, SWITCHED, remoteLive } from "./remote-live.mjs";

const LIVE = new Set(["beginLiveVoice", "startLiveVoice", "liveVoiceTranscript", "liveVoiceTool", "endLiveVoice"]);
export const LOCAL_LIVE = "local";
export const DICTATION_SWITCHED = "You switched computers, so the recording wasn't sent. Try again.";
export const PICKED_ELSEWHERE = "You switched computers, so nothing was sent. Choose the file again.";
const NOT_MINE = Symbol("not answered here");

/**
 * `remote` is the RemoteHosts; `host` gives `dialogs`, `paths.documents()`, `pdf(html)`, `fetch` (this computer's own,
 * for the voice provider) and `window.peerToPeer(on)` and `window.send(channel, message)`;
 * `local(name, args)` runs a call on this computer.
 */
export function remoteWindow({ remote, host, local }) {
  // A call that ends here (a switch, a new call) tells the window, which closes its microphone and connection.
  const live = remoteLive({
    bind: () => remote.bind(),
    ended: (sessionId, reason) => {
      host.window.peerToPeer(false);
      host.window.send?.("live-voice", { sessionId, type: "ended", reason });
    },
    fetch: host.fetch ?? globalThis.fetch,
  });
  const dialogs = remoteDialogs({ bind: () => remote.bind(), dialogs: host.dialogs, documents: () => host.paths.documents(), pdf: (html) => host.pdf(html) });
  // The computer each pending call was begun on: "local" for this one, else the computer's id. A call started on one
  // computer is never started, ended or told about on another.
  const begunOn = new Map();
  const dictations = new Map();
  async function answer(name, args) {
    const using = remote.inUse();
    if (using && Object.hasOwn(DIALOG_CALLS, name)) return dialogs[name](args);
    // Before the window opens the microphone it binds the call: to the computer shown now, the chat and the chosen provider.
    if (name === "beginLiveVoice") {
      if (!using) {
        const handle = "local:" + crypto.randomUUID();
        begunOn.set(handle, LOCAL_LIVE);
        return { handle };
      }
      const begun = live.begin(args[0], args[1] ?? {});
      begunOn.set(begun.handle, using.id);
      return begun;
    }
    // A recording is bound when it starts (beginDictation): sent to the computer shown then, with that computer's chosen
    // speech service, or nowhere. A switch in between means it is not sent at all.
    if (name === "beginDictation") {
      const handle = (using ? "remote:" : "local:") + crypto.randomUUID();
      const bound = using ? remote.bind() : null;
      dictations.set(handle, { hostId: using?.id ?? LOCAL_LIVE, bound, provider: String(args[0]?.provider ?? "") });
      if (bound) {
        const stop = bound.onChange(() => {
          if (!bound.still()) {
            stop();
            dictations.delete(handle);
          }
        });
        dictations.get(handle).stop = stop;
      }
      return { handle };
    }
    if (name === "endDictation") {
      dictations.get(args[0])?.stop?.();
      dictations.delete(args[0]);
      return undefined;
    }
    if (name === "transcribe" && args[3]?.handle !== undefined) {
      const entry = dictations.get(args[3].handle);
      dictations.delete(args[3].handle);
      entry?.stop?.();
      if (!entry) throw new Error(DICTATION_SWITCHED);
      const values = args.slice(0, 3);
      if (entry.hostId === LOCAL_LIVE) {
        if (using) throw new Error(DICTATION_SWITCHED);
        return local(name, values);
      }
      if (!entry.bound.still()) throw new Error(DICTATION_SWITCHED);
      // The speech service there must still be the one chosen when the recording started.
      if (entry.bound.sttProvider() !== entry.provider) throw new Error(DICTATION_SWITCHED);
      return entry.bound.call("link.voice.transcribe", ownerArgs("transcribe", values));
    }
    const handle = name === "startLiveVoice" ? args[1]?.handle : undefined;
    if (name === "startLiveVoice" && !args[1]?.prepare) {
      const where = begunOn.get(handle);
      begunOn.delete(handle);
      if (!where) throw new Error(PENDING_GONE);
      // Begun on this computer: it goes on here only while this computer is still the one shown.
      if (where === LOCAL_LIVE) {
        if (using) throw new Error(SWITCHED);
        const { handle: _handle, ...rest } = args[1];
        return local(name, [args[0], rest]);
      }
      if (!using || using.id !== where) throw new Error(SWITCHED);
    }
    if (name === "endLiveVoice" && begunOn.has(args[0])) {
      const where = begunOn.get(args[0]);
      begunOn.delete(args[0]);
      if (where !== LOCAL_LIVE) return live.end(args[0]);
      return undefined;
    }
    if (using && LIVE.has(name)) {
      if (name === "startLiveVoice") {
        if (args[1]?.prepare) return void host.window.peerToPeer(true);
        try {
          return await live.start(args[0], args[1] ?? {});
        } catch (error) {
          host.window.peerToPeer(false);
          throw error;
        }
      }
      if (name === "liveVoiceTranscript") return live.has(args[0]) ? live.transcript(args[0], args[1], args[2], args[3] ?? {}) : undefined;
      if (name === "liveVoiceTool") return live.tool(args[0], args[1], args[2]);
      host.window.peerToPeer(false);
      return live.end(args[0]);
    }
    // A skill file holds the computer it was picked on ("local" for this one): its upload and replace step go there or nowhere.
    if (name === "skills.upload" && args[0] && typeof args[0] === "object" && "hostId" in args[0]) {
      const { hostId: picked, ...file } = args[0];
      if ((using?.id ?? "local") !== picked) throw new Error(PICKED_ELSEWHERE);
      return picked === "local" ? local(name, [file]) : remote.call(name, [file]);
    }
    if (name === "pickSkillUpload" && !using) {
      const file = await local(name, args);
      return file && { ...file, hostId: "local" };
    }
    return NOT_MINE;
  }
  return {
    /** `{ handled: true, value }` when this computer answered the call, `{ handled: false }` otherwise. */
    async call(name, args) {
      const value = await answer(name, args);
      return value === NOT_MINE ? { handled: false } : { handled: true, value };
    },
  };
}
