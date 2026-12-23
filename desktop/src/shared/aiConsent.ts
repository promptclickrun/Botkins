// The AI sharing choice, asked once before anything else at the first launch, on the phone and on the
// computer. The words are shared so both ask the same thing. Plain, with no React or native imports.

export type AIChoice = "allow" | "deny";

export const AI_CONSENT_TITLE = "Allow AI sharing in Botkins?";
export const AI_CONSENT_LEAD = "To answer you, the AI providers you choose can receive:";
/** What can be sent. On the phone, tool results include what a source in Device access gives a bot. */
export const AI_CONSENT_ITEMS = [
  { id: "messages", text: "Your messages and the files you select" },
  { id: "tools", text: "Results from the tools your bots use" },
  { id: "live", text: "Your voice and your shared screen, when you use them" },
] as const;
export const AI_CONSENT_SCOPE = "This covers all models and paired computers.";
export const AI_CONSENT_CHANGE = "Change it any time in Settings › Device access.";
export const AI_CONSENT_ALLOW = "Allow";
export const AI_CONSENT_DENY = "Don’t allow";
export const AI_CONSENT_UNSAVED = "Botkins couldn’t save your choice. Try again.";
export const PRIVACY_POLICY_URL = "https://botkins.app/privacy";

/** The quiet line where a message would be sent, and its button. */
export const AI_OFF_LINE = "AI sharing is off. Your draft is kept.";
export const AI_OFF_ACTION = "Review";
