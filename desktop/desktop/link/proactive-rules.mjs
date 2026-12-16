// Who may change what of a bot's Proactive agent ("proactive-team-v1"). No imports: the app on the computer
// (desktop/proactive.mjs) and the demo computer (mock-backend.mjs) both check a change with this, so the
// rule is written once. A hidden control is not the rule: this is.
//
// A bot looks out for several people. What they share (how often it checks, the cap, what it watches, its
// rules, look-around, `setUp`, the bot's switch) is the bot's. `people` holds each person's own entry:
// `{ on, notify }`.
//
// - The owner changes anything, and adds or takes out anyone whose role sees the bot.
// - A member changes only their own entry. They add themselves only when their role manages the bot.
// - A member whose role manages the bot may also finish the setup steps and change what the people share,
//   but never look-around (it reads the computer's own accounts), the tasks watch (tasks are the owner's),
//   or turn the bot off or resume one the owner paused.
// - A member whose role doesn't see the bot may do nothing.
//
// Nobody is told of another person's alerts: an entry has no field for that, and the app refuses one.

export const OWNER = "owner";
export const PROACTIVE_HOURS = "proactive-active-hours-v1";
export const defaultActiveHours = { enabled: false, from: "07:00", to: "22:00" };

// Keep old clients' null (automatic), [] (caution) and lists, without a topic vocabulary.
export function normalizeRecordTypes(value) {
  if (value == null || value === "auto") return undefined;
  if (!Array.isArray(value) || value.length > 64 || value.some(item =>
    typeof item !== "string" || !item.trim() || item.length > 200 || /[\u0000-\u001f]/.test(item))) {
    throw new Error("Use up to 64 source hints of 1 to 200 characters each.");
  }
  return [...new Set(value.map(item => item.trim()))];
}
/** What a bot's people share, as a patch may name it. */
export const SHARED_FIELDS = ["enabled", "setUp", "every", "sweepHours", "maxPerDay", "activeHours", "deliver", "watch", "instructions"];

const plain = (value) => !!value && typeof value === "object" && !Array.isArray(value);

/** A window is a single setting. An omitted day list means every opening day, including overnight. */
export function activeHoursField(value) {
  if (!plain(value) || typeof value.enabled !== "boolean" || Object.keys(value).some(k => !["enabled", "from", "to", "days"].includes(k))) {
    throw new Error("Choose active hours with a start and end time.");
  }
  const { enabled, from, to, days } = value;
  const valid = time => typeof time === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(time);
  if (!valid(from) || !valid(to) || from === to) throw new Error("Use different HH:MM times for active hours.");
  if (days !== undefined && (!Array.isArray(days) || !days.length || days.length > 7 ||
      !days.every(day => Number.isInteger(day) && day >= 0 && day <= 6))) {
    throw new Error("Choose at least one day for active hours (0 for Sunday through 6 for Saturday).");
  }
  return { enabled, from, to, ...(days && { days: [...new Set(days)].sort() }) };
}

const roleOf = (team, memberId) => {
  const member = team?.members?.find((item) => item.id === memberId);
  const group = team?.groups?.find((item) => item.id === member?.groupId);
  return member ? team?.roles?.find((item) => item.id === group?.roleId) : undefined;
};
const may = (role, scope, action) => Array.isArray(role?.perms?.[scope]) && role.perms[scope].includes(action);

/** Whether a bot may look out for a person: the owner always, a member while their role sees the bot. */
export function proactiveSees(team, person, botId) {
  if (person === OWNER) return true;
  const role = roleOf(team, person);
  const bots = role?.bots;
  return may(role, "agents", "view") && (bots === "all" || (Array.isArray(bots) && bots.includes(botId)));
}
/** Whether a person may set a bot's agent up and change what its people share: the owner, or a member whose role manages the bot. */
export function proactiveManages(team, person, botId) {
  return person === OWNER || (may(roleOf(team, person), "agents", "manage") && proactiveSees(team, person, botId));
}
/** Whether a person may take an alert's offer: it starts a turn with the bot, which is chatting. */
export function proactiveChats(team, person) {
  return person === OWNER || may(roleOf(team, person), "agents", "chat");
}
/** The people a bot may look out for, for a checklist: the owner first, then each member whose role sees the bot. */
export function proactiveEligible(team, botId, ownerName = "") {
  const owner = team?.people?.find((person) => person?.id === OWNER)?.name || ownerName;
  return [{ id: OWNER, name: owner || "Owner" }, ...(team?.members ?? []).filter((member) => proactiveSees(team, member.id, botId)).map((member) => ({ id: member.id, name: member.name }))];
}

/**
 * Checks a change to a bot's Proactive agent for the person who makes it, and answers the change to apply.
 * `by` is "owner" or a member's id, `start` the bot's entry as it is (or as it would start), `team` the team.
 * Throws with the words the person is shown. The answer is a copy: a member's `watch` keeps the tasks watch
 * as the owner set it.
 */
export function proactivePatch({ patch, start, by, team, botId }) {
  if (!plain(patch)) throw new Error("Invalid Proactive agent setting");
  const member = by !== OWNER;
  if (member && !proactiveSees(team, by, botId)) throw new Error("Your team role can't see this bot.");
  const { people, ...shared } = patch;
  if (Object.hasOwn(shared, "pausedBy")) throw new Error("Unknown Proactive agent setting: pausedBy");
  const named = people === undefined ? undefined : plain(people) ? people : null;
  if (named === null) throw new Error("Choose who this bot looks out for.");
  const had = plain(start?.people) ? start.people : {};
  if (member) {
    const manages = proactiveManages(team, by, botId);
    if (Object.keys(shared).length) {
      if (!manages) throw new Error("Your team role can't change this bot's Proactive settings. You can turn your own alerts on or off.");
      if (shared.enabled === true && start?.pausedBy === OWNER) throw new Error("The owner paused this bot's Proactive agent.");
      if (shared.enabled === false || shared.setUp === false) throw new Error("Only the owner can turn this bot's Proactive agent off. Turn your own alerts off instead.");
      if (shared.sweepHours !== undefined && shared.sweepHours !== (start?.sweepHours ?? 0)) throw new Error("Only the owner can turn on look-around: it reads the computer's own tools and accounts.");
      if (Array.isArray(shared.watch)) shared.watch = [...shared.watch.filter((watch) => watch !== "tasks"), ...(start?.watch?.includes("tasks") ? ["tasks"] : [])];
      if (shared.deliver === "feed" && !may(roleOf(team, by), "today", "view")) throw new Error("Your team role doesn't include Today, so alerts can't go to your Feed.");
    }
    for (const [id, entry] of Object.entries(named ?? {})) {
      if (id !== by) throw new Error("You can change only your own alerts.");
      if (entry !== null && !had[by] && !manages) throw new Error("Your team role can't add you. Ask the owner to add you.");
    }
  } else {
    if (shared.enabled === false) shared.pausedBy = OWNER;
    else if (shared.enabled === true) shared.pausedBy = undefined;
    for (const [id, entry] of Object.entries(named ?? {})) {
      if (id === OWNER || entry === null) continue;
      const who = team?.members?.find((item) => item.id === id);
      if (!who) throw new Error("That person is not on the team.");
      if (!proactiveSees(team, id, botId)) throw new Error((String(who.name ?? "").trim() || "That person") + "'s team role can't see this bot. Change their role in Team settings first.");
    }
  }
  return { ...shared, ...(named && { people: named }) };
}

/** The settings a bot starts from when `by` is the first to change it: one a member sets up never looks around, and tasks are the owner's. */
export function proactiveStart(usual, by) {
  return by === OWNER ? { ...usual } : { ...usual, sweepHours: 0, watch: usual.watch.filter((watch) => watch !== "tasks") };
}
