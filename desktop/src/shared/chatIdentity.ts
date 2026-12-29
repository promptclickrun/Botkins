// Some starters use the role as the name. Older hosts may omit the role entirely.
export function chatIdentity(bot: { name: string; role?: string }): string {
  const name = bot.name.trim();
  const role = bot.role?.trim();
  if (!role || role.toLowerCase() === name.toLowerCase()) return name;
  return name ? name + " · " + role : role;
}
