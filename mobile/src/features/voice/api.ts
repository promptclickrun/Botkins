// What the rest of the app uses from voice: dictation into a field, reading text aloud, and
// opening live voice. The chat composer and the messages call these; the screens are in this folder.
import { router } from "expo-router";
import { showToast } from "@/state/store";
import { useDictationImpl } from "./dictation";
import { canRecognize, canRecord } from "./native";
import { isVoiceHostActive, liveProviderFor, resolveVoiceHost, useBotVoice, useBotVoiceSupported, useSttProvider, useVoiceSettings, useVoiceSupported, voiceSupported } from "./state";
import { speakText, stopSpeech, useSpeakingNow } from "./tts";
import { startLiveCall } from "./liveCall";
import { startTalk } from "./talk";

export type Dictation = {
  /** Dictation can be used: the phone has speech recognition, or the computer has a provider set. */
  available: boolean;
  listening: boolean;
  /** How loud the microphone is, 0 to 1, while listening. */
  level: number;
  /** Starts listening. Asks for the microphone the first time; shows a toast when it is refused. */
  start(): void;
  /** Stops and delivers the last text. */
  stop(): void;
};

/**
 * Dictation into a text field. `onText` gets the words so far while the person speaks (`final`
 * false: replace the last partial text) and the finished text (`final` true: keep it).
 */
export function useDictation(options: { onText(text: string, final: boolean): void }): Dictation {
  return useDictationImpl(options);
}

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

/** The chat's voice button and the voice shortcut use the same mode. */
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
