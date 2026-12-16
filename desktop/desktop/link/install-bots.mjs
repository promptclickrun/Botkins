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

/** An existing shared copy can be granted without changing its other users or its future defaults. */
export function grantSharedSkill(state, bot, name) {
  setSwitch(state, bot, "skillsOff", [name], true);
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
  const grants = state.newBotOff?.allSkills;
  if (grants) state.newBotOff.allSkills = grants.filter(key => key !== name).map(key => key === original ? name : key);
  for (const bot of [...state.bots, ...(state.newBotOff ? [state.newBotOff] : [])]) {
    const off = sharedSkillOff(state, bot, original);
    setSwitch(state, bot, "skillsOff", [original], true);
    setSwitch(state, bot, "skillsOff", [name], !off);
  }
}

// Missing exclusions used to mean both an old unscoped install and an explicit
// All bots choice. Only the latter includes bots created later.
function futureGrant(defaults, field, keys, all) {
  const grant = field === "skillsOff" ? "allSkills" : "allMcp";
  const allowed = new Set(defaults[grant]);
  for (const key of keys) {
    if (all) allowed.add(key);
    else allowed.delete(key);
  }
  if (allowed.size) defaults[grant] = [...allowed];
  else delete defaults[grant];
}

/** Write the normal per-bot switches before publishing the install. */
export function assignInstall(state, field, keys, bots, { preserveSelected = false } = {}) {
  if (!keys.length) return;
  const selected = bots === "all" ? null : new Set(bots);
  for (const bot of state.bots) {
    const on = !selected || selected.has(bot.id);
    if (!on || !preserveSelected) setSwitch(state, bot, field, keys, on);
  }
  const defaults = state.newBotOff ??= {};
  setSwitch(state, defaults, field, keys, !selected);
  futureGrant(defaults, field, keys, bots === "all");
}

export function forgetInstall(state, field, keys) {
  if (!keys.length) return;
  for (const bot of state.bots) setSwitch(state, bot, field, keys, true);
  if (!state.newBotOff) return;
  setSwitch(state, state.newBotOff, field, keys, true);
  futureGrant(state.newBotOff, field, keys, false);
}

export function applyInstallDefaults(state, bots, skills) {
  const defaults = state.newBotOff;
  const allSkills = new Set(defaults?.allSkills);
  const allMcp = new Set(defaults?.allMcp);
  const skillsOff = new Set(defaults?.skillsOff);
  for (const skill of skills) {
    if (skill.command || skill.origin === "built-in") continue;
    // Earlier hosts recorded explicit folder selections, including All bots.
    const all = skill.folderId ? defaults?.folders?.[skill.folderId]?.bots === "all" : allSkills.has(skill.name);
    if (!all) skillsOff.add(skill.name);
  }
  const mcpOff = new Set(defaults?.mcpOff);
  for (const server of state.mcpServers ?? []) if (!allMcp.has(server.id)) mcpOff.add(server.id);
  for (const bot of bots) {
    setSwitch(state, bot, "skillsOff", skillsOff, false);
    setSwitch(state, bot, "mcpOff", mcpOff, false);
  }
}
