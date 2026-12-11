// Shared pure avatar expression, emote, emoji-reaction, and activity classification helpers.
// Mirrored byte-for-byte between desktop/desktop/link/ and mobile/link-host/ so the host,
// desktop renderer, and mobile app resolve every animation identically.

export const AVATAR_EXPRESSIONS = Object.freeze([
  "idle",
  "listening",
  "talking",
  "thinking",
  "planning",
  "browsing",
  "coding",
  "working",
  "retrying",
  "needs-input",
  "waiting",
  "pending",
  "sleeping",
  "completed",
  "happy",
  "error",
  "like",
  "love",
  "laugh",
  "sad",
  "wave",
]);

export const AVATAR_EXPRESSION_SET = new Set(AVATAR_EXPRESSIONS);

/** One-shot expressive animations that play once and settle. */
export const ONE_SHOT_EXPRESSIONS = new Set([
  "completed",
  "happy",
  "error",
  "like",
  "love",
  "laugh",
  "sad",
  "wave",
]);

/** After this much quiet time in a chat, an idle avatar gently dozes into "sleeping". */
export const IDLE_SLEEP_MS = 15 * 60 * 1000;

/** Default live TTL for bot-initiated or reaction-triggered emotes on the host. */
export const EMOTE_ONE_SHOT_TTL_MS = 4500;
export const EMOTE_MOOD_TTL_MS = 8000;

const EXPRESSION_ALIASES = Object.freeze({
  // Greetings & waves
  greet: "wave",
  greeting: "wave",
  hello: "wave",
  hi: "wave",
  hey: "wave",
  bye: "wave",
  goodbye: "wave",
  waving: "wave",
  // Positive / celebratory
  celebrate: "completed",
  celebrating: "completed",
  done: "completed",
  success: "completed",
  victory: "completed",
  cheer: "happy",
  cheering: "happy",
  smile: "happy",
  smiling: "happy",
  joy: "happy",
  glad: "happy",
  excited: "happy",
  // Reactions
  thumbsup: "like",
  "thumbs-up": "like",
  thumbs_up: "like",
  approve: "like",
  nod: "like",
  wink: "like",
  cool: "like",
  heart: "love",
  adore: "love",
  loving: "love",
  lol: "laugh",
  haha: "laugh",
  giggle: "laugh",
  chuckle: "laugh",
  laughing: "laugh",
  cry: "sad",
  crying: "sad",
  sorry: "sad",
  frown: "sad",
  disappointed: "sad",
  // Rest / mood / status
  sleep: "sleeping",
  sleepy: "sleeping",
  nap: "sleeping",
  zzz: "sleeping",
  offline: "sleeping",
  away: "sleeping",
  online: "idle",
  ready: "idle",
  calm: "idle",
  question: "needs-input",
  ask: "needs-input",
  input: "needs-input",
  needs_input: "needs-input",
  wait: "waiting",
  hold: "pending",
  queued: "pending",
  // Work activities
  retry: "retrying",
  recover: "retrying",
  recovering: "retrying",
  code: "coding",
  debug: "coding",
  build: "coding",
  browse: "browsing",
  search: "browsing",
  searching: "browsing",
  read: "browsing",
  reading: "browsing",
  plan: "planning",
  schedule: "planning",
  think: "thinking",
  ponder: "thinking",
  curious: "thinking",
  listen: "listening",
  talk: "talking",
  speak: "talking",
  speaking: "talking",
  work: "working",
  busy: "working",
  fail: "error",
  failed: "error",
  oops: "error",
});

/** Normalize any expression name or friendly alias to a canonical AvatarState, or null if unknown. */
export function normalizeAvatarState(raw) {
  if (typeof raw !== "string") return null;
  const key = raw.trim().toLowerCase().replace(/[\s_]+/g, "-");
  if (!key) return null;
  if (AVATAR_EXPRESSION_SET.has(key)) return key;
  const compact = key.replace(/-/g, "");
  return EXPRESSION_ALIASES[key] ?? EXPRESSION_ALIASES[compact] ?? null;
}

/** Map an A2UI BotAvatar's expression, state, or legacy status to a canonical AvatarState. */
export function resolveA2uiAvatarState({ expression, state, status } = {}) {
  const explicit = normalizeAvatarState(expression) ?? normalizeAvatarState(state);
  if (explicit) return explicit;
  if (typeof status === "string") {
    switch (status.trim().toLowerCase()) {
      case "working":
        return "working";
      case "error":
        return "error";
      case "offline":
        return "sleeping";
      case "online":
      case "idle":
        return "idle";
      default: {
        const mapped = normalizeAvatarState(status);
        if (mapped) return mapped;
      }
    }
  }
  return "idle";
}

const EMOJI_EMOTE_MAP = [
  [/👋|🫡|🙋/, "wave"],
  [/❤️|❤|🧡|💛|💚|💙|💜|🩷|🩵|🤍|🥰|😍|😘|🫶|💕|💖|💗|💓|💞|💝|😻/, "love"],
  [/😂|🤣|😆|😄|😅|😹|🤭/, "laugh"],
  [/🎉|🥳|🏆|✅|🚀|🎊/, "completed"],
  [/😊|😁|🙂|🤗|☀️|🌟|🤩|😃|😀/, "happy"],
  [/👍|👏|🙌|🔥|💯|⭐|✨|👌|💪|😎/, "like"],
  [/😢|😭|😞|😔|💔|👎|🙁|☹️|☹|😟|😥|😓|😿/, "sad"],
  [/🤔|🧐|💭/, "thinking"],
  [/😴|💤|🥱/, "sleeping"],
  [/⚠️|⚠|❌|🚨|💥/, "error"],
];

/** Map a chat emoji reaction to an expressive AvatarState, or null when unmapped. */
export function emoteFromEmoji(emoji) {
  if (typeof emoji !== "string") return null;
  const trimmed = emoji.trim();
  if (!trimmed) return null;
  for (const [pattern, state] of EMOJI_EMOTE_MAP) {
    if (pattern.test(trimmed)) return state;
  }
  return null;
}

/** Detect short conversational greetings so a bot can automatically wave back. */
export function isGreetingText(text) {
  if (typeof text !== "string") return false;
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 48) return false;
  if (/^👋+$/.test(trimmed)) return true;
  return /^(?:hi|hey|hello|howdy|yo|sup|heya|hiya|greetings|good\s+(?:morning|afternoon|evening)|morning|afternoon|evening|what'?s\s+up)(?:[\s,]+(?:there|everyone|all|team|botkins|[a-z]{2,18}))?(?:[\s,]+how(?:'s|\s+is|\s+are)\s+(?:it\s+going|you|things))?[!.,?\s👋😊🙂]*$/i.test(trimmed);
}

/** Classify a one-line intent (from a model or active tool step) into a working AvatarState. */
export function busyStateFromIntent(intent) {
  const text = typeof intent === "string" ? intent.trim().toLowerCase() : "";
  if (!text) return "thinking";
  if (/\b(retry\w*|re-?try\w*|recover\w*|reconnect\w*|trying again|backoff|restarting)\b/.test(text)) return "retrying";
  if (/\b(wait\w*|pending|subagent|teammate|delegat\w*|queued|background|monitor\w*|watch\w*|asking\s+\w+\s+(?:to|for)|connecting)\b/.test(text)) return "pending";
  if (/\b(search\w*|brows\w*|look(?:ing)?\s+(?:up|for)|fetch\w*|web|navigat\w*|read(?:ing)?\s+(?:the\s+)?(?:page|site|docs?|wiki|file|mail|email|inbox|calendar|notes?|history|log)|inspect\w*|lookup|query\w*|grep|glob)\b/.test(text)) return "browsing";
  if (/\b(cod(?:e|ing)|edit\w*|patch\w*|run(?:ning)?\s+|command|shell|bash|test\w*|build\w*|debug\w*|commit\w*|refactor\w*|install\w*|compil\w*|lint\w*|git\b|writ\w*\s+(?:the\s+)?(?:file|code|script|patch)|creat\w*\s+(?:the\s+)?(?:file|code|script))\b/.test(text)) return "coding";
  if (/\b(plan\w*|outlin\w*|organi[sz]\w*|to-?do|schedul\w*|break(?:ing)?\s+.*\s+down|workflow|routine|roadmap|design\w*|architect\w*)\b/.test(text)) return "planning";
  if (/\b(think\w*|consider\w*|reason\w*|ponder\w*|analy[sz]\w*|review\w*)\b/.test(text)) return "thinking";
  return "working";
}

/** Derive a concise live intent phrase from an active tool call when the provider doesn't emit assistant.intent. */
export function intentFromToolStep(toolName, label) {
  const raw = `${toolName ?? ""} ${label ?? ""}`.trim().toLowerCase();
  if (!raw) return "";
  if (/retry|reconnect|recover/.test(raw)) return "Retrying";
  if (/\b(ask_teammate|subagent_\w+|read_agent|read_bash|list_agents)\b/.test(raw)) return "Waiting on teammate";
  if (/\b(web_search|web_fetch|exa\w*|browser_\w+|search_\w+|grep|glob|view|wiki_read|wiki_search|session_search|session_read|vault_search|vault_read|vault_list|how_to_botkins|node_read_file|node_search_files|node_list\w*|node_stat\w*|gmail\w*|calendar\w*|mail\w*|outlook\w*|get_events|get_live_context|get_logs|get_history)\b/.test(raw)) {
    return "Searching and reading";
  }
  if (/\b(edit|create|bash|node_exec|node_write_file|node_move_file|node_delete_file|node_mkdir|git|gh|run_command|shell|terminal|script_command\w*)\b/.test(raw)) {
    return "Coding and running commands";
  }
  if (/\b(task_create|task_update|task_interject|task_list|routine_\w+|workflow_\w+|today_routine|sql|update_plan|todo|schedule|calendar_create|calendar_update)\b/.test(raw)) {
    return "Planning tasks";
  }
  return "Working";
}

/** Distinguish interactive user questions/input ("needs-input") from approvals/permissions ("waiting"). */
export function requestAvatarState(requests) {
  if (!Array.isArray(requests) || requests.length === 0) return null;
  for (const r of requests) {
    const kind = typeof r?.kind === "string" ? r.kind.toLowerCase() : "";
    if (kind === "ask" || kind === "question" || kind === "input" || kind === "secure") {
      return "needs-input";
    }
  }
  return "waiting";
}

/** True when a live emote entry is still within its playback window. */
export function activeEmoteState(emote, now = Date.now()) {
  if (!emote || typeof emote.state !== "string") return null;
  const state = normalizeAvatarState(emote.state);
  if (!state) return null;
  const ttl = typeof emote.ttlMs === "number" && emote.ttlMs > 0
    ? emote.ttlMs
    : (ONE_SHOT_EXPRESSIONS.has(state) ? EMOTE_ONE_SHOT_TTL_MS : EMOTE_MOOD_TTL_MS);
  if (typeof emote.at === "number" && now - emote.at > ttl) return null;
  return state;
}
