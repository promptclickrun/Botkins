// Reads the framed prompts a host stores when a person acts on an A2UI card, so clients can show a quiet
// receipt ("You chose · Approve") instead of the raw JSON the bot receives. Accepts every format hosts
// have written, including older ones without the button label.

const FENCE = "\n```json\n";
const ACTION_HEAD = /^\[A2UI action (?:"([^"\n]*)" )?from surface "[^"\n]*"(?:: ([^\n]*))?\]$/;

function parse(text) {
  if (typeof text !== "string") return null;
  const trimmed = text.trim();
  const isAction = trimmed.startsWith("[A2UI action ");
  const isFunction = trimmed.startsWith("[A2UI callAgentFunction ");
  if (!isAction && !isFunction) return null;
  const fenceAt = trimmed.indexOf(FENCE);
  if (fenceAt < 0 || !trimmed.endsWith("\n```")) return null;
  let payload;
  try {
    payload = JSON.parse(trimmed.slice(fenceAt + FENCE.length, -"\n```".length));
  } catch {
    return null;
  }
  if (!payload || typeof payload !== "object" || payload.version !== "1.0") return null;
  if (isAction && payload.action && typeof payload.action === "object") {
    return { kind: "action", head: trimmed.slice(0, trimmed.indexOf("\n")), action: payload.action };
  }
  if (isFunction && payload.callAgentFunction && typeof payload.callAgentFunction === "object") return { kind: "function" };
  return null;
}

/** "action" for a card click or form submit, "function" for a card's call to the bot, otherwise null. */
export function a2uiPromptKind(text) {
  return parse(text)?.kind ?? null;
}

const humanize = (name) => {
  const words = String(name ?? "").replace(/[._-]+/g, " ").replace(/([a-z])([A-Z])/g, "$1 $2").trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : "";
};

/** What the person chose, for a card action prompt: the button label or summary, else the action's name. */
export function a2uiActionPromptLabel(text) {
  const parsed = parse(text);
  if (parsed?.kind !== "action") return null;
  const userMessage = typeof parsed.action.userMessage === "string" ? parsed.action.userMessage.trim() : "";
  if (userMessage) return userMessage;
  const head = ACTION_HEAD.exec(parsed.head);
  if (head?.[2]?.trim()) return head[2].trim();
  return humanize(parsed.action.name ?? head?.[1]);
}
