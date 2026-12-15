/** The wire format is IDs only. Names are resolved on the installing computer by the CLI. */
export function installBots(state, selection) {
  if (selection === "all") return selection;
  if (!Array.isArray(selection) || !selection.length || selection.length > 200)
    throw new Error("Choose at least one bot or All bots. Update the app if you don't see that choice.");
  const known = new Set(state.bots.map(bot => bot.id));
  const ids = [...new Set(selection)];
  if (ids.some(id => typeof id !== "string" || !id.trim() || !known.has(id))) throw new Error("Choose bots on this computer. A selected bot is no longer available.");
  return ids;
}

function hasOwnSkill(bot, name) {
  return bot.bundle?.skills?.some(skill => skill.name === name) || bot.catalogSkills?.some(skill => skill.name === name) ||
    bot.learnedSkills?.some(skill => skill.name === name && skill.measure?.status !== "retired");
}

/** Write the normal per-bot switches before publishing the install. A new bot starts outside an exact selection. */
export function assignInstall(state, field, keys, bots) {
  if (!keys.length) return;
  const selected = bots === "all" ? null : new Set(bots);
  const apply = (bot, on) => {
    const off = new Set(bot[field]);
    for (const key of keys) {
      if (field === "skillsOff" && hasOwnSkill(bot, key)) continue;
      if (on) off.delete(key);
      else off.add(key);
    }
    if (off.size || bot[field]) bot[field] = [...off];
  };
  for (const bot of state.bots) apply(bot, !selected || selected.has(bot.id));
  if (selected || state.newBotOff) apply(state.newBotOff ??= {}, !selected);
}

export function applyInstallDefaults(state, bot) {
  for (const field of ["skillsOff", "mcpOff"]) {
    const defaults = state.newBotOff?.[field];
    if (defaults?.length) bot[field] = [...new Set([...(bot[field] ?? []), ...defaults.filter(key => field !== "skillsOff" || !hasOwnSkill(bot, key))])];
  }
}
