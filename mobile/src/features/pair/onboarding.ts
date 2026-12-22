// Pure data and helpers for phone onboarding and QR pairing screens.
// Kept React-Native-free so unit tests can import and verify it directly.

export type QrHelpStep = {
  step: number;
  text: string;
};

export const QR_HELP_TITLE = "Where is the QR code?";

export const QR_HELP_STEPS: readonly QrHelpStep[] = [
  { step: 1, text: "Open Botkins on your computer." },
  { step: 2, text: "Open Settings, then Devices › Phone." },
  { step: 3, text: "Choose Pair a phone: the code shows there." },
];

export const SETUP_WELCOME_SUBTITLE = "On your Mac, Windows or Linux computer";
export const ADVANCED_SETUP_LABEL = "Advanced setup";
