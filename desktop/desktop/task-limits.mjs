// How many Task Board tasks may run at once (desktop/tasks.mjs, tick): on the whole computer, and for each bot.
// By default there is no limit: every Ready task with a bot starts, each in its own chat and worktree. A person who
// wants to spare their computer can set a cap. Precedence for each limit: the person's setting (Settings › General ›
// Tasks, `botkins preferences set tasksMax`), else the environment variable (for a headless host), else unlimited.
// 0 is "unlimited" everywhere: as a setting (it overrides a cap from the environment), in the environment, and in the
// limits in force. A setting that is cleared (null, or "default" on the command line) falls back to the environment.
export const UNLIMITED = 0;
/** `max` only keeps a typo from becoming a number nobody meant; it is not a cap on the person. */
export const TASK_LIMITS = {
  tasksMax: { min: 1, max: 9999, fallback: UNLIMITED, env: "BOTKINS_TASKS_MAX", what: "tasks at once" },
  tasksPerBot: { min: 1, max: 9999, fallback: UNLIMITED, env: "BOTKINS_TASKS_PER_BOT", what: "tasks at once for each bot" },
};

const valid = (spec, value) => value === UNLIMITED || (Number.isInteger(value) && value >= spec.min && value <= spec.max);

/** A setting's value as saved: 0 (unlimited) or a whole number in its range, or null to clear it. Anything else is refused. */
export function taskLimitField(key, value) {
  const spec = TASK_LIMITS[key];
  if (value === null) return null;
  if (!valid(spec, value)) throw new Error("Choose 0 (unlimited) or " + spec.min + " to " + spec.max + " " + spec.what + ".");
  return value;
}

/** An environment value: 0 or "unlimited" for no limit, a whole number clamped to its range, or null when it is neither. */
function fromEnv(spec, env) {
  const raw = env?.[spec.env];
  if (typeof raw !== "string") return null;
  if (/^\s*(unlimited|none)\s*$/i.test(raw)) return UNLIMITED;
  if (!/^\s*-?\d{1,6}\s*$/.test(raw)) return null;
  const n = Number(raw);
  return n <= 0 ? UNLIMITED : Math.min(spec.max, n);
}

/** Whether `count` tasks already reach a limit (0 never does). */
export const atLimit = (count, limit) => limit !== UNLIMITED && count >= limit;

/**
 * The limits in force: { tasksMax, tasksPerBot, defaults: { tasksMax, tasksPerBot } }, each 0 for unlimited.
 * `defaults` is what each limit is without the person's setting (the environment's, else unlimited).
 */
export function taskLimits(settings, env = process.env) {
  const out = { defaults: {} };
  for (const [key, spec] of Object.entries(TASK_LIMITS)) {
    const fallback = fromEnv(spec, env) ?? spec.fallback;
    const saved = settings?.[key];
    out.defaults[key] = fallback;
    out[key] = valid(spec, saved) ? saved : fallback;
  }
  return out;
}
