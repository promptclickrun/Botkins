/** Match session precedence: learned, template, private Market installs, then shared skills. */
export function botSkillRows(shared, bot, disabled = []) {
  const learned = (bot?.learnedSkills ?? [])
    .filter((skill) => skill?.measure?.status !== "retired")
    .map(({ name, description }) => ({ name, description, enabled: true, shared: null, learned: true }));
  const learnedNames = new Set(learned.map((skill) => skill.name));
  const bundled = (bot?.bundle?.skills ?? []).filter((skill) => !learnedNames.has(skill.name)).map(({ name, description }) => ({ name, description, enabled: true, shared: null }));
  const ownNames = new Set([...learnedNames, ...bundled.map((skill) => skill.name)]);
  const market = (bot?.catalogSkills ?? []).filter(skill => !ownNames.has(skill.name)).map(({ name, description }) => ({ name, description, enabled: true, shared: null, market: true }));
  for (const skill of market) ownNames.add(skill.name);
  return [
    ...learned,
    ...bundled,
    ...market,
    ...shared.filter((skill) => !skill.command && !ownNames.has(skill.name)).map((skill) => ({
      name: skill.name, description: skill.description, enabled: skill.enabled !== false && !disabled.includes(skill.name), shared: skill,
    })),
  ];
}
