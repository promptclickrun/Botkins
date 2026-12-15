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

function skillSource(bot, name) {
  if (bot.learnedSkills?.some(skill => skill.name === name && skill.measure?.status !== "retired")) return "learned";
  if (bot.bundle?.skills?.some(skill => skill.name === name)) return "template";
  if (bot.catalogSkills?.some(skill => skill.name === name)) return "market";
  return "shared";
}

// skillsOff is the switch for the visible copy, as older clients expect. Only disabled
// copies hidden by another source need a second, host-only switch.
function hiddenIndex(state, bot, name, source) {
  return state.newBotOff?.hiddenSkillsOff?.findIndex(s => s.botId === bot.id && s.name === name && s.source === source) ?? -1;
}

function setHiddenOff(state, bot, name, source, off) {
  const index = hiddenIndex(state, bot, name, source);
  if (off && index < 0) {
    const defaults = state.newBotOff ??= {};
    (defaults.hiddenSkillsOff ??= []).push({ botId: bot.id, name, source });
  } else if (!off && index >= 0) {
    state.newBotOff.hiddenSkillsOff.splice(index, 1);
  }
}

export function forgetBotSwitches(state, botId) {
  const hidden = state.newBotOff?.hiddenSkillsOff;
  if (hidden) state.newBotOff.hiddenSkillsOff = hidden.filter(s => s.botId !== botId);
}

/** Move the visible switch only after the private copy was successfully changed. */
export function changePrivateSkill(state, bot, name, change) {
  const before = skillSource(bot, name);
  change();
  const after = skillSource(bot, name);
  if (before !== after) {
    const off = new Set(bot.skillsOff);
    setHiddenOff(state, bot, name, before, off.delete(name));
    if (hiddenIndex(state, bot, name, after) >= 0) {
      off.add(name);
      setHiddenOff(state, bot, name, after, false);
    }
    if (off.size || bot.skillsOff) bot.skillsOff = [...off];
  }
  if (!bot.learnedSkills?.some(s => s.name === name)) setHiddenOff(state, bot, name, "learned", false);
  if (!bot.catalogSkills?.some(s => s.name === name)) setHiddenOff(state, bot, name, "market", false);
}

export function sharedSkillOff(state, bot, name) {
  return skillSource(bot, name) === "shared" ? !!bot.skillsOff?.includes(name) : hiddenIndex(state, bot, name, "shared") >= 0;
}

function setSwitch(state, bot, field, keys, on) {
  const off = new Set(bot[field]);
  for (const key of keys) {
    if (field === "skillsOff" && skillSource(bot, key) !== "shared") setHiddenOff(state, bot, key, "shared", !on);
    else if (on) off.delete(key);
    else off.add(key);
  }
  if (off.size || bot[field]) bot[field] = [...off];
}

export function renameSharedSkill(state, original, name) {
  if (original === name) return;
  for (const bot of [...state.bots, ...(state.newBotOff ? [state.newBotOff] : [])]) {
    const off = sharedSkillOff(state, bot, original);
    setSwitch(state, bot, "skillsOff", [original], true);
    setSwitch(state, bot, "skillsOff", [name], !off);
  }
}

/** Write the normal per-bot switches before publishing the install. A new bot starts outside an exact selection. */
export function assignInstall(state, field, keys, bots) {
  if (!keys.length) return;
  const selected = bots === "all" ? null : new Set(bots);
  for (const bot of state.bots) setSwitch(state, bot, field, keys, !selected || selected.has(bot.id));
  if (selected || state.newBotOff) setSwitch(state, state.newBotOff ??= {}, field, keys, !selected);
}

export function applyInstallDefaults(state, bot) {
  for (const field of ["skillsOff", "mcpOff"]) {
    const defaults = state.newBotOff?.[field];
    if (defaults?.length) setSwitch(state, bot, field, defaults, false);
  }
}
