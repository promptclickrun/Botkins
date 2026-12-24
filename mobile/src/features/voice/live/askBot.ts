// The bot's work as a call on this phone sees it. The voice model is only the bot's voice; real work
// goes to the bot in its chat, as a typed message would. What the voice is told about that work, and
// when, is decided in link-host/voice-call.mjs, the same for every computer and phone. A ChatGPT voice
// needs none of this here: the computer runs its tools. Pure, for the tests.
import { BOT_STATUS, type CallMessage, type CallOptions, type CallSnapshot, type SendKey, STOP_BOT, VoiceCall } from "../../../../link-host/voice-call.mjs";
import type { ToolRunner } from "./types";

export const ASK_BOT = "ask_bot";

/** The chat a call is about, on its own computer (chatAccess.ts). */
export type ChatAccess = {
  /** The bot the voice speaks for. */
  name: string;
  /** What the phone knows of the chat now, or null while its computer can't be reached. */
  read(): CallSnapshot | null;
  /** Sends the person's words by this phone's own busy setting, which it answers with. */
  send(text: string, key: SendKey): Promise<{ delivery: string }>;
  stop(): Promise<unknown>;
  /** Whether this person sent that message. */
  mine(message: CallMessage): boolean;
  /** A mark for a message that has no voice line of its own, where the computer keeps one. */
  tag(): SendKey;
  /** Keeps the chat's messages coming while no screen shows it, and says when anything changed. */
  follow(listener: () => void): () => void;
};

export type ChatCall = { work: VoiceCall; end(): void };

/** Follows the bot's work for one call, from now until `end`. Ending it never stops the bot. */
export function followChat(chat: ChatAccess, options: Pick<CallOptions, "tell" | "aloud" | "drives" | "waitMs" | "takeMs" | "settleMs" | "clock">): ChatCall {
  const work = new VoiceCall({ ...options, name: chat.name, read: chat.read, send: chat.send, stop: chat.stop, mine: chat.mine });
  const unfollow = chat.follow(() => work.changed());
  work.begin();
  return {
    work,
    end() {
      unfollow();
      work.end();
    },
  };
}

/** The runner every transport uses. `keyFor` gives the voice line these words belong to; anything but the three tools is refused. */
export function chatTools(work: VoiceCall, keyFor: (text: string) => SendKey): ToolRunner {
  return async (name, args) => {
    if (name === BOT_STATUS.name) return work.status();
    if (name === STOP_BOT.name) return work.stopWork();
    if (name !== ASK_BOT) return "There is no tool named " + name + ".";
    const text = typeof args.message === "string" ? args.message : "";
    return work.ask(text, () => keyFor(text));
  };
}
