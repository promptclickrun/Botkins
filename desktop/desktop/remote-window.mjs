// The window's calls that this computer answers itself while another computer is in use, because the person
// is here: a file dialog (remote-dialogs.mjs), a live voice call (remote-live.mjs), and a skill file the person
// picked, which goes to the computer it was picked for or nowhere. Returns `undefined` for any other call,
// which then goes on as before (desktop/main.mjs).
import { DIALOG_CALLS } from "./owner-calls.mjs";
import { remoteDialogs } from "./remote-dialogs.mjs";
import { remoteLive } from "./remote-live.mjs";

const LIVE = new Set(["startLiveVoice", "liveVoiceTranscript", "liveVoiceTool", "endLiveVoice"]);
export const PICKED_ELSEWHERE = "You switched computers, so nothing was sent. Choose the file again.";
const NOT_MINE = Symbol("not answered here");

/**
 * `remote` is the RemoteHosts; `host` gives `dialogs`, `paths.documents()`, `pdf(html)` and `window.peerToPeer(on)`;
 * `local(name, args)` runs a call on this computer.
 */
export function remoteWindow({ remote, host, local }) {
  const live = remoteLive({ bind: () => remote.bind(), chat: (id) => remote.chatView(String(id)), follow: (id) => remote.follow(String(id)), changed: (fn) => remote.onChange(fn), provider: (botId) => remote.liveProvider(botId) });
  const dialogs = remoteDialogs({ bind: () => remote.bind(), dialogs: host.dialogs, documents: () => host.paths.documents(), pdf: (html) => host.pdf(html) });
  async function answer(name, args) {
    const using = remote.inUse();
    if (using && Object.hasOwn(DIALOG_CALLS, name)) return dialogs[name](args);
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
