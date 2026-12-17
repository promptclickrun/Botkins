// A bot's profile files on the phone ("bot-profile-files-v1"): the tabs' order and short names, and how a save that met a
// changed file reads. Plain logic, no React Native: tests/profile-files.test.ts runs it.
import type { BotProfileFileName } from "@/link/types";

export const PROFILE_FILES_CAPABILITY = "bot-profile-files-v1";
/** Each file with its tab's short name, in the computer's order (the desktop app's `src/BotProfileFiles.tsx`). */
export const PROFILE_TABS: { value: BotProfileFileName; label: string }[] = [
  { value: "AGENTS.md", label: "Agents" },
  { value: "USER.md", label: "User" },
  { value: "IDENTITY.md", label: "Identity" },
  { value: "PERSONALITY.md", label: "Personality" },
  { value: "TOOLS.md", label: "Tools" },
  { value: "PROACTIVE_PREFERENCES.md", label: "Proactive" },
];
/** A file name from a route, or the first tab. */
export const profileTab = (value: unknown): BotProfileFileName => PROFILE_TABS.find((tab) => tab.value === value)?.value ?? "AGENTS.md";
/** Whether the computer refused a save because the file changed since it was read (desktop/bot-profile-files.mjs PROFILE_CONFLICT). */
export const isProfileConflict = (error: unknown) => /changed since you opened it/i.test(error instanceof Error ? error.message : String(error ?? ""));
/** The plain message a conflict shows: the computer's own sentence. */
export const PROFILE_CONFLICT = "This file changed since you opened it. Reload it to see the new text, then make your change again.";
