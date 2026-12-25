// A chat's Connect card in words, for both apps: a bot asked the person to connect a Composio app
// (desktop/connects.mjs). A card closed before it was connected settles to one quiet line. Its real
// state comes in `closed` over the Link, with a `status` that older apps draw without a button, and in
// `status` in the computer's own window. A state this app doesn't know never offers Connect.

export type ConnectClosed = "dismissed" | "withdrawn";
export type ConnectOpen = "needed" | "waiting" | "connected" | "failed" | "expired" | "sign_in" | "unavailable";
type Card = { name: string; status: ConnectOpen | ConnectClosed; closed?: ConnectClosed; note?: string };

/** What the card says under the app's name, and its button, for each state. */
const WORDS: Record<ConnectOpen, { line: (name: string) => string; button?: string }> = {
  needed: { line: (name) => "Connect your " + name + " account so the bot can go on.", button: "Connect" },
  waiting: { line: (name) => "Finish signing in to " + name + " in your browser.", button: "Open page again" },
  connected: { line: () => "Connected" },
  failed: { line: (name) => "Connecting " + name + " didn't finish.", button: "Try again" },
  expired: { line: () => "The sign-in page expired.", button: "Try again" },
  sign_in: { line: () => "Sign in with Composio in Marketplace › Apps first.", button: "Check again" },
  unavailable: { line: () => "This bot can't use Composio in this chat any more." },
};

export type ConnectView = {
  state: ConnectOpen | ConnectClosed;
  title: string;
  line: string;
  /** Starts, retries or looks again. On a dismissed card it connects after all. */
  button?: string;
  /** Whether the person can still say Not now: every state before connected. */
  dismiss: boolean;
};

export const NOT_NOW = "Not now";

/** `member` is a person of the team who isn't the computer's owner. The account is the owner's, so only the owner connects or dismisses. */
export function connectView(card: Card, member = false): ConnectView {
  const view = ownerView(card);
  if (!member) return view;
  const { button, ...shown } = view;
  return { ...shown, dismiss: false, ...(button && view.dismiss && { line: "Waiting for the computer's owner to connect " + card.name + "." }) };
}

function ownerView(card: Card): ConnectView {
  const { name } = card;
  const state = card.closed ?? card.status;
  if (state === "dismissed") return { state, title: name, line: "Dismissed", button: "Connect after all", dismiss: false };
  if (state === "withdrawn") return { state, title: name, line: card.note || "No longer needed", dismiss: false };
  const known = Object.hasOwn(WORDS, state) ? state : "unavailable";
  const words = WORDS[known];
  return { state: known, title: known === "connected" ? name : "Connect " + name, line: card.note || words.line(name), ...(words.button && { button: words.button }), dismiss: known !== "connected" };
}
