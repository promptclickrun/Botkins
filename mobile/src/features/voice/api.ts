// What the rest of the app uses from voice: dictation into a field, reading text aloud, and
// opening live voice. The chat composer and the messages call these; the screens are in this folder.
import { router } from "expo-router";
import { Keyboard } from "react-native";
import { useCan } from "@/state/hooks";
import { showToast } from "@/state/store";
import { usePhoneVoice } from "./prefs";
import { canRecognize, canRecord } from "./native";
import { isVoiceHostActive, liveProviderFor, resolveVoiceHost, useBotVoice, useBotVoiceSupported, useSttProvider, useVoiceSettings, useVoiceSupported, voiceSupported } from "./state";
import { speakText, stopSpeech, useSpeakingNow } from "./tts";
import { endLiveCall, startLiveCall, useLiveCall } from "./liveCall";
import { endTalk, startTalk, useTalk } from "./talk";

export { useDictation } from "./dictation";

export type Speaker = {
  /** The id of what is being read aloud now, or null. */
  speaking: string | null;
  /** Reads `text` aloud (Markdown is cleaned first), stopping what was being read. `id` names it, such as a message's key. */
  speak(id: string, text: string): void;
  stop(): void;
};
export function useSpeaker(): Speaker {
  const speaking = useSpeakingNow((state) => state.id);
  return { speaking, speak: speakText, stop: stopSpeech };
}

// ---- Talking by turns (the voice button, when live voice is off)
export { endTalk, skipToListening, startTalk, useTalk } from "./talk";
export { TalkBar } from "./TalkBar";
/** This build can listen with the chosen dictation, so the voice button can talk by turns. */
export function useTalkReady(botId?: string): boolean {
  const provider = useSttProvider(botId ? { botId } : undefined);
  const tiny = usePhoneVoice(p => p.tiny);
  if (tiny) return true;
  return provider === "device" ? canRecognize() : canRecord();
}

/** Live voice can be opened: the bot's computer supports voice and a live provider is chosen, for this bot or in Settings. */
export function useLiveVoiceReady(botId?: string): boolean {
  const target = botId ? { botId } : undefined;
  const supported = useVoiceSupported(target);
  const voice = useVoiceSettings(target);
  const ownOn = useBotVoiceSupported(target);
  const own = useBotVoice(botId)?.live;
  return supported && !!voice && !!(ownOn && own?.provider ? own.provider : voice.live.provider);
}

/**
 * The call button of a chat, at any time, also while a turn runs. Pressing it starts a call, or ends
 * the one that is on, which never stops the bot's turn. `botId` is left out where nobody can be called.
 */
export function useChatCall(chatId: string, botId?: string): { active: boolean; onPress: () => void } | undefined {
  const liveReady = useLiveVoiceReady(botId);
  const talkReady = useTalkReady(botId);
  const mayTalk = useCan("chats", "voice");
  const talking = useTalk((talk) => talk.chatId === chatId && talk.phase !== "off");
  const calling = useLiveCall((state) => state.call?.chatId === chatId);
  const active = talking || calling;
  // A call that is on can always be ended.
  if (!active && !(mayTalk && botId && (liveReady || talkReady))) return undefined;
  return {
    active,
    onPress: () => {
      Keyboard.dismiss();
      if (calling) endLiveCall();
      if (talking) endTalk();
      if (!active && botId) startChatVoice(chatId, botId);
    },
  };
}

/** The chat's call button and the voice shortcut use the same mode. */
export function startChatVoice(chatId: string, botId: string) {
  const hostId = resolveVoiceHost({ chatId, botId });
  if (!hostId || !isVoiceHostActive(hostId)) {
    showToast("That computer is not connected.", "error");
    return;
  }
  if (liveProviderFor(botId)) openLiveVoice(chatId, botId);
  else startTalk(chatId, botId);
}

/**
 * Starts live voice with a bot, in its chat: the chat's screen then shows the voice dock in place of
 * the message box (VoiceDock.tsx). When live voice isn't set up yet, opens Settings › Voice instead.
 */
export function openLiveVoice(chatId: string, botId: string) {
  const hostId = resolveVoiceHost({ chatId, botId });
  if (!hostId || !isVoiceHostActive(hostId)) {
    showToast("That computer is not connected.", "error");
    return;
  }
  if (!voiceSupported({ hostId }) || !liveProviderFor(botId)) {
    router.push("/settings/voice");
    return;
  }
  startLiveCall(chatId, botId);
}
