// Keep the demo and the desktop in sync on whom to ask in a topic channel.
export const GROUP_MAX = 6;

export function validateTopicChannel(botIds, title, purpose) {
  if (!Array.isArray(botIds) || botIds.length < 1 || botIds.length > GROUP_MAX)
    throw new Error("Choose 1 to 6 agents for this channel.");
  if (new Set(botIds).size !== botIds.length) throw new Error("Choose each agent once.");
  if (typeof title !== "string" || !title.trim() || title.trim().length > 120)
    throw new Error("Give the channel a name of up to 120 characters.");
  if (typeof purpose !== "string" || purpose.trim().length > 500)
    throw new Error("Keep the channel purpose to 500 characters or fewer.");
}

// Choose locally, without a second model call. Only take a turn away from the Lead
// when one agent's name or role matches a clear specialty in this message.
const specialties = [
  [/\b(research|researcher)\b/i, /\b(research|sources|compare prices|price comparison|literature review|look up|charge for)\b/i],
  [/\b(code|coding|developer|programmer|engineer|engineering)\b/i, /\b(code|coding|debug|refactor|bugs?|pull request)\b/i],
  [/\b(design|designer|ux|ui)\b/i, /\b(design|mockups?|wireframes?|layout|ux|ui)\b/i],
  [/\b(qa|tester|testing)\b/i, /\b(qa|test cases?|tests?|testing|regressions?)\b/i],
  [/\b(finances?|financial|accounting|accountant)\b/i, /\b(budget|expenses|taxes|invoices?|accounting)\b/i],
  [/\b(writer|writing|editor|copywriter)\b/i, /\b(proofread|rewrite|copywriting|draft|edit)\b/i],
];

function topicResponder(members, text) {
  const lead = members[0];
  if (members.length <= 1) return lead;
  const matches = members.filter((bot) => {
    const description = bot.name + " " + bot.role;
    return specialties.some(([role, request]) => role.test(description) && request.test(text));
  });
  return matches.length === 1 ? matches[0] : lead;
}

/**
 * A channel gets one answer from a named member, a specialist or the Lead.
 * For ordinary groups, "@everyone" or "@all" asks every member. Named mentions ask those bots,
 * in the order they are mentioned. Without a mention, every member answers in order.
 */
export function responders(chat, bots, text) {
  const members = chat.botIds.map((id) => bots.find((b) => b.id === id)).filter(Boolean);
  const named = mentioned(chat, bots, text);
  if (chat.topicChannel) return [named[0] ?? topicResponder(members, text)].filter(Boolean);
  return named.length ? named : members;
}

/**
 * The members a message names, in the order it names them: "@everyone" or "@all" names them all,
 * else each "@Name". Empty when it names nobody (then every member answers, uncalled).
 */
export function mentioned(chat, bots, text) {
  const members = (chat.botIds ?? []).map((id) => bots.find((b) => b.id === id)).filter(Boolean);
  const said = String(text ?? "");
  const broadcast = /(^|\s)@(everyone|all)\b/i.test(said);
  if (broadcast && !chat.topicChannel) return members;
  const lower = said.toLowerCase();
  const found = [];
  for (const bot of [...members].sort((a, b) => b.name.length - a.name.length)) {
    const name = "@" + bot.name.toLowerCase();
    let at = lower.indexOf(name);
    // Skip email addresses and longer handles when looking for a channel member.
    while (chat.topicChannel && at >= 0 &&
        (/[\p{L}\p{N}_.+-]/u.test(lower[at - 1] ?? "") || /[\p{L}\p{N}_]/u.test(lower[at + name.length] ?? "")))
      at = lower.indexOf(name, at + 1);
    if (at < 0) continue;
    const after = lower[at + bot.name.length + 1];
    if (after && /[\p{L}\p{N}_]/u.test(after)) continue;
    found.push([at, bot]);
  }
  if (broadcast && !found.length) return members.slice(0, 1);
  return found.sort((a, b) => a[0] - b[0]).map(([, b]) => b);
}
