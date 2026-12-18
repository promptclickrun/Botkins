/** 0 means no limit. A person may cap replies at once at 2 or more (a turn can wait on another turn, a teammate on this computer, or a helper). */
export const UNLIMITED = 0;
export const REPLY_LIMIT = { min: 2, max: 9999, env: "BOTKINS_REPLIES_MAX", what: "replies at once" };

const valid = (value) => value === UNLIMITED || (Number.isInteger(value) && value >= REPLY_LIMIT.min && value <= REPLY_LIMIT.max);

/** A setting's value as saved: 0 (no limit) or a whole number in range, or null to clear it. Anything else is refused. */
export function replyLimitField(value) {
  if (value === null) return null;
  if (!valid(value)) throw new Error("Choose 0 (no limit) or " + REPLY_LIMIT.min + " to " + REPLY_LIMIT.max + " " + REPLY_LIMIT.what + ".");
  return value;
}

/** An environment value: 0 or "unlimited" for no limit, a whole number (at least 2), or null when it is neither. */
function fromEnv(env) {
  const raw = env?.[REPLY_LIMIT.env];
  if (typeof raw !== "string") return null;
  if (/^\s*(unlimited|none)\s*$/i.test(raw)) return UNLIMITED;
  if (!/^\s*-?\d{1,6}\s*$/.test(raw)) return null;
  const n = Number(raw);
  return n <= 0 ? UNLIMITED : Math.max(REPLY_LIMIT.min, Math.min(REPLY_LIMIT.max, n));
}

/**
 * The limit in force and what it would be without the person's setting, each 0 for none:
 * `{ repliesMax, defaults: { repliesMax } }`. Precedence: the setting, else the environment, else no limit.
 */
export function replyLimits(settings, env = process.env) {
  const fallback = fromEnv(env) ?? UNLIMITED;
  const saved = settings?.repliesMax;
  return { repliesMax: valid(saved) ? saved : fallback, defaults: { repliesMax: fallback } };
}
