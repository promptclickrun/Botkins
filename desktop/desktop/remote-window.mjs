// The window's calls that this computer answers itself while another computer is in use, because the person
// is here: a file dialog (remote-dialogs.mjs), a live voice call (remote-live.mjs), and a skill file the person
// picked, which goes to the computer it was picked for or nowhere. Returns `undefined` for any other call,
// which then goes on as before (desktop/main.mjs).
import { DIALOG_CALLS, ownerArgs, updateHost } from "./owner-calls.mjs";
import { AVATAR_METHODS } from "./link/methods.mjs";
import { AVATAR_MODEL_CAP, requiresAvatarCapability } from "./link/settings-sync.mjs";
import { remoteDialogs } from "./remote-dialogs.mjs";
import { PENDING_GONE, SWITCHED, remoteLive } from "./remote-live.mjs";
import { parseScopedId, routeUnifiedCall } from "./unified-hosts.mjs";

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
    say: (sessionId, text, { runId } = {}) => host.window.send?.("live-voice", { sessionId, type: "say", text, ...(runId && { runId }) }),
    fetch: host.fetch ?? globalThis.fetch,
  });
  const dialogs = remoteDialogs({ bind: () => remote.bind(), dialogs: host.dialogs, documents: () => host.paths.documents(), pdf: (html) => host.pdf(html) });
  // Local dialogs in Unified mode must stay bound to the selected computer.
  const unifiedDialogs = (hostId) =>
    remoteDialogs({ bind: () => remote.bindHost(hostId), dialogs: host.dialogs, documents: () => host.paths.documents(), pdf: (html) => host.pdf(html) });
  // The computer each pending call was begun on: "local" for this one, else the computer's id. A call started on one
  // computer is never started, ended or told about on another.
  const begunOn = new Map();
  const dictations = new Map();
  // WebRTC is prepared in the window. Its later messages have only a session id, not the bot id.
  let preview;
  async function previewVoice(args, settingsHost) {
    const options = args[0] ?? {};
    let session = preview;
    if (options.prepare || (!options.stop && !options.sdp && !options.id)) {
      const route = remote.isUnified() ? routeUnifiedCall("previewLiveVoice", args, { settingsHost }) : null;
      if (route?.kind === "unavailable") throw new Error(route.error);
      const bound = route?.kind === "remote" ? remote.bindHost(route.hostId) : remote.inUse() ? remote.bind() : null;
      session = { call: bound ? bound.call : local, remote: !!bound, botId: route ? route.args[0]?.botId : options.botId };
    }
    if (!session || (options.id && options.id !== session.id)) {
      if (options.stop) return;
      throw new Error("That voice preview is no longer active.");
    }
    if (options.prepare) {
      preview = session;
      if (session.remote) return void host.window.peerToPeer(true);
    }
    const finish = () => {
      if (session !== preview) return;
      preview = undefined;
      if (session.remote) host.window.peerToPeer(false);
    };
    try {
      const request = options.botId ? [{ ...options, botId: session.botId }] : args;
      const result = await session.call("previewLiveVoice", request);
      if (result?.kind === "webrtc") session.id = result.id;
      return result;
    } catch (error) {
      finish();
      throw error;
    } finally {
      if (options.stop) finish();
    }
  }
  /** The view the window saw when the person acted: refused once the window shows another computer or view. */
  const sameView = (selection) => Number.isInteger(selection) && selection === remote.selection;
  async function answer(name, args, settingsHost) {
    const using = remote.inUse();
    // A click on the microphone or Live voice belongs to the view it was made in: the first step names that view, and a
    // switch in the time the window spent reading settings or making a chat refuses it before anything is bound or sent.
    if ((name === "beginLiveVoice" && !sameView(args[1]?.selection)) || (name === "beginDictation" && !sameView(args[0]?.selection))) {
      throw new Error(name === "beginLiveVoice" ? SWITCHED : DICTATION_SWITCHED);
    }
    if (using && Object.hasOwn(DIALOG_CALLS, name)) return dialogs[name](args);
    const target = using?.id ?? (settingsHost && settingsHost !== "local" && remote.isUnified() ? settingsHost : "local");
    if (!using && target !== "local" && (name === "pickSkillUpload" || name === "importMcpServerFile")) return unifiedDialogs(target)[name](args);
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
    // A recording is bound when it starts (beginDictation): to the computer shown then and to where that computer's speech
    // to text sends it then (its provider and address, asked of the computer itself, never read from a cache). The send
    // carries that destination, and the computer refuses it there, before any adapter is picked, if it changed.
    if (name === "beginDictation") {
      const chosen = String(args[0]?.provider ?? "");
      if (!using) {
        const { handle, destination } = await local(name, []);
        if (!destination || destination.provider !== chosen) throw new Error(DICTATION_SWITCHED);
        dictations.set(handle, { hostId: LOCAL_LIVE, destination });
        return { handle };
      }
      const bound = remote.bind();
      // A computer that can't hold a recording to its destination is not sent one ("stt-destination-v1").
      if (!bound.capabilities.includes("stt-destination-v1")) throw new Error(updateHost(bound.name));
      const destination = await bound.call("link.voice.sttDestination", []);
      if (!bound.still()) throw new Error(DICTATION_SWITCHED);
      if (!destination || destination.provider !== chosen) throw new Error(DICTATION_SWITCHED);
      const handle = "remote:" + crypto.randomUUID();
      const stop = bound.onChange(() => {
        if (!bound.still()) {
          stop();
          dictations.delete(handle);
        }
      });
      dictations.set(handle, { hostId: using.id, bound, destination, stop });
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
        return local(name, [...values, { expect: entry.destination }]);
      }
      if (!entry.bound.still()) throw new Error(DICTATION_SWITCHED);
      const [request] = ownerArgs("transcribe", values);
      return entry.bound.call("link.voice.transcribe", [{ ...request, expect: entry.destination }]);
    }
    // A recording with no binding is never sent to another computer: the window always binds one first.
    if (name === "transcribe" && using) throw new Error(DICTATION_SWITCHED);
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
      if (target !== picked) throw new Error(PICKED_ELSEWHERE);
      if (picked === "local") return local(name, [file]);
      return using ? remote.call(name, [file]) : remote.bindHost(picked).call(name, [file]);
    }
    if (name === "pickSkillUpload" && !using) {
      const file = await local(name, args);
      return file && { ...file, hostId: "local" };
    }
    if (name === "pickMemoryImportZip" && !using) {
      const scoped = parseScopedId(args[0]);
      if (scoped) {
        // Unified Mode remote bot: pick the ZIP on this computer and upload chunks directly to that host.
        return unifiedDialogs(scoped.hostId).pickMemoryImportZip([scoped.rawId]);
      }
      const file = await local(name, args);
      return file && { ...file, hostId: "local" };
    }
    if (name === "botMemoryImportParse" && args[1] && typeof args[1] === "object" && "hostId" in args[1]) {
      const { hostId: picked, ...rest } = args[1];
      const scoped = parseScopedId(args[0]);
      if (using) {
        if (using.id !== picked) throw new Error(PICKED_ELSEWHERE);
        return remote.call(name, [args[0], rest]);
      }
      if (scoped) {
        if (scoped.hostId !== picked) throw new Error(PICKED_ELSEWHERE);
        return remote.callHost(scoped.hostId, name, [scoped.rawId, rest]);
      }
      if (picked !== "local") throw new Error(PICKED_ELSEWHERE);
      return local(name, [args[0], rest]);
    }
    return NOT_MINE;
  }
  return {
    /** `{ handled: true, value }` when this computer answered the call, `{ handled: false }` otherwise. */
    async call(name, args, settingsHost) {
      if (AVATAR_METHODS.includes(name)) {
        // A description is free text. Bind it to the bot's computer, never the Settings host.
        const { hostId, ...request } = args[0] ?? {};
        const unified = remote.isUnified();
        if (!hostId || (!unified && hostId !== (remote.inUse()?.id ?? "local"))) throw new Error("The computer changed. Reopen Bot Studio.");
        const bound = hostId === "local" ? null : unified ? remote.bindHost(hostId) : remote.bind();
        if (bound && !bound.capabilities.includes("generated-avatars-v1")) throw new Error(updateHost(bound.name));
        if (bound && requiresAvatarCapability(name, args) && !bound.capabilities.includes(AVATAR_MODEL_CAP)) throw new Error(updateHost(bound.name));
        return { handled: true, value: await (bound ? bound.call(name, [request]) : local(name, [request])) };
      }
      const plan = name === "chat.a2uiAction" && /^plan_(read|save|change|accept)$/.test(args[1]?.name);
      if (plan || name === "artifacts.saveMarkdown" || (name === "artifacts.read" && args.length === 3)) {
        const [id, payload, guard] = args;
        const changed = () => new Error(plan ? "The computer changed. Reopen the plan." : "The computer changed. Reopen the file.");
        const unified = remote.isUnified();
        const using = remote.inUse();
        const scoped = unified && parseScopedId(id);
        const target = scoped ? scoped.hostId : using?.id ?? "local";
        if (args.length !== 3 || !sameView(guard?.selection) || guard.unified !== unified || guard.hostId !== target || (using && using.state !== "online"))
          throw changed();
        const bound = scoped ? remote.bindHost(target) : using ? remote.bind() : null;
        const capability = plan ? "chat-plan-v1" : name === "artifacts.saveMarkdown" ? "markdown-files-v1" : "artifacts-v1";
        if (bound && !bound.capabilities.includes(capability)) throw new Error(updateHost(bound.name));
        const call = [scoped ? scoped.rawId : id, payload];
        const value = await (bound ? bound.call(name, call) : local(name, call));
        if (!sameView(guard.selection) || (bound && !bound.still())) throw changed();
        return { handled: true, value };
      }
      const promotion = name === "goalCreate" && args.length === 2;
      if (name === "inboxTodos" || promotion) {
        // Consume the renderer's guard here. Neither the guard nor a caller-
        // supplied person travels to the handler. No ID scanning of free text.
        const [request, guard] = args;
        const using = remote.inUse();
        const target = using?.id ?? (remote.isUnified() ? settingsHost : "local");
        if (args.length !== 2 || !sameView(guard?.selection) || guard.hostId !== target || (using && using.state !== "online") ||
            (promotion && (remote.isUnified() || using?.member))) {
          throw new Error(promotion ? "The computer changed. Reopen Following up." : "The computer changed. Reopen My to-dos.");
        }
        const bound = using ? remote.bind() : target === "local" ? null : remote.bindHost(target);
        if (bound && !bound.capabilities.includes(promotion ? "continuous-improvement-v1" : "inbox-todos-v1")) throw new Error(updateHost(bound.name));
        const value = await (bound ? bound.call(name, [request]) : local(name, [request]));
        if (!sameView(guard.selection) || (bound && !bound.still())) {
          throw new Error(promotion ? "Check Goals on the original computer." : "Reopen My to-dos on that computer.");
        }
        return { handled: true, value };
      }
      if (name === "speak" && args[1]?.hostId && !remote.isUnified()) {
        const { hostId, ...options } = args[1];
        const using = remote.inUse();
        if (hostId !== (using?.id ?? LOCAL_LIVE)) throw new Error("You switched computers. Play the voice sample again.");
        const request = [args[0], options];
        return { handled: true, value: await (using ? remote.call(name, request) : local(name, request)) };
      }
      if (name === "previewLiveVoice") return { handled: true, value: await previewVoice(args, settingsHost) };
      const value = await answer(name, args, settingsHost);
      return value === NOT_MINE ? { handled: false } : { handled: true, value };
    },
    /** Runs a usage export dialog locally while fetching the export payload from a specific unified remote host. */
    async exportUsageForHost(hostId, name, args) {
      return unifiedDialogs(hostId)[name](args);
    },
  };
}
