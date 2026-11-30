type NamedSkill = { name: string; description: string };
type SharedSkill = NamedSkill & { enabled: boolean; command?: string };
/** A bundled or learned skill has no shared workspace entry. `learned` marks one the bot's self-improvement wrote. */
export function botSkillRows<T extends SharedSkill>(
  shared: T[],
  bot?: { bundle?: { skills?: NamedSkill[] }; learnedSkills?: NamedSkill[] },
  disabled?: string[],
): (NamedSkill & { enabled: boolean; shared: T | null; learned?: true })[];
