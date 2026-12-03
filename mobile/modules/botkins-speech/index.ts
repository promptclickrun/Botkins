// Speech models that run on this iPhone: Phonon reads aloud, Parakeet takes dictation. The native
// half is ios/BotkinsSpeechModule.swift; a build without it (Android, or an older iPhone build) has
// `PhoneSpeech === null`, and the app then runs every model on the computer.
import { type EventSubscription, requireOptionalNativeModule } from "expo-modules-core";

export type PhoneInstallPlan = {
  id: string;
  /** Files fetched one by one, each checked by size and SHA-256. */
  files?: { path: string; url: string; size: number; sha256: string }[];
  /** Or one archive, checked by size and SHA-256, whose `folder` is unpacked and checked against its own file list. */
  archive?: { url: string; size: number; sha256: string; folder: string };
};

export type PhoneModelStatus = { installed: boolean; installing: boolean; bytes: number };

type Native = {
  /** The phone's memory in MB. */
  readonly memoryMB: number;
  status(ids: string[]): Record<string, PhoneModelStatus>;
  /** Resolves once every file is checked and in place. Rejects with "canceled" when cancelled, else with a plain sentence. */
  install(plan: PhoneInstallPlan): Promise<void>;
  cancel(id: string): void;
  remove(id: string): boolean;
  /** Phonon: writes `text` as a WAV to the file URL `output`. */
  speak(options: { model: string; text: string; voice?: string; defaultVoice: string; output: string }): Promise<{ samples: number }>;
  voices(options: { model: string; defaultVoice: string }): Promise<string[]>;
  /** Parakeet: the text of a recording at the file URL `file`. */
  transcribe(options: { model: string; file: string; language?: string }): Promise<string>;
  addListener(name: "progress", listener: (event: { id: string; received: number; total: number }) => void): EventSubscription;
};

export const PhoneSpeech = requireOptionalNativeModule<Native>("BotkinsSpeech");
