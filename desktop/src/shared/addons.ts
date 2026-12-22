// Marketplace › Added: everything the person added, each told the same way on both apps (Face spec
// page 34): what it adds, which bots get it, how it stands, and how to change or remove it.
// Presentation only, read from what the computer already keeps. The types name just the fields used,
// so the desktop's and the phone's own types both fit. No React, DOM or native imports.

export type AddonKind = "bot" | "skill" | "app" | "plugin" | "flow";
export type AddonTone = "ok" | "wait" | "warn" | "bad" | "off";
/** The one step that gets an item working again. */
export type AddonFix = {
  kind: "sign-in" | "waiting" | "keys" | "settings" | "update" | "check";
  label: string;
  /** The tool server a sign-in is for. */
  serverId?: string;
};
export type Addon = {
  /** Unique in the list: its kind and its own ID. */
  key: string;
  kind: AddonKind;
  id: string;
  name: string;
  adds: string;
  who: string;
  state: string;
  tone: AddonTone;
  /** Absent for an item with no switch of its own. */
  on?: boolean;
  fix?: AddonFix;
  /** What removing it does, for the question. Absent when it can't be removed here: `keep` says why. */
  remove?: string;
  keep?: string;
};

export const ADDON_KINDS: { id: AddonKind; label: string }[] = [
  { id: "bot", label: "Bots" },
  { id: "skill", label: "Skills" },
  { id: "app", label: "Apps" },
  { id: "plugin", label: "Plugins" },
  { id: "flow", label: "Flows" },
];

/** `rawId`: the ID on its own computer, when the list joins several. A plugin names bots by it. */
type AddonBot = { id: string; rawId?: string; name: string; role?: string; hidden?: boolean; skillsOff?: readonly string[]; mcpOff?: readonly string[] };
type AddonServer = {
  id: string; name: string; type: string; enabled: boolean; command?: string; url?: string; needs?: readonly string[];
  auth?: { type: string; signedIn?: boolean; needsSignIn?: boolean; signingIn?: boolean };
};
type AddonSkill = { name: string; description?: string; origin?: string; enabled: boolean; unavailable?: string };
type AddonPlugin = {
  id: string; name: string; description?: string; enabled: boolean; bots: "all" | readonly string[]; status: string; detail?: string; updateAvailable?: boolean; repair?: string;
  contents: { skills: readonly unknown[]; agents: readonly unknown[]; commands: readonly unknown[]; hooks: readonly unknown[]; mcpServers: readonly object[] };
};
type AddonFlow = { id: string; name: string; description?: string; enabled: boolean; mode?: string; githubRevoked?: unknown; nodes: readonly { kind: string; config?: Record<string, any> }[] };

/** What a check or a sign-in answered in this visit. The computer keeps neither. */
export type AddonCheck = { tools?: number; error?: string; signIn?: boolean };

const plural = (n: number, one: string, many = one + "s") => n + " " + (n === 1 ? one : many);
const list = (words: readonly string[]) => (words.length < 2 ? words.join("") : words.slice(0, -1).join(", ") + " and " + words[words.length - 1]);

/** "All bots", "Violet and Bay", "4 of 9 bots" or "No bots". */
export function whoGets(bots: readonly AddonBot[], has: (bot: AddonBot) => boolean): string {
  const shown = bots.filter((bot) => !bot.hidden);
  const given = shown.filter(has);
  if (!given.length) return "No bots";
  if (given.length === shown.length) return shown.length === 1 ? given[0].name : "All bots";
  return given.length <= 2 ? list(given.map((bot) => bot.name)) : given.length + " of " + shown.length + " bots";
}

/**
 * Where a browser sign-in stands, or nothing when it is done. What the computer says comes first: a
 * failure here is old news once the person signed in from another page, chat or device.
 */
function signInStep(auth: NonNullable<AddonServer["auth"]>, serverId: string, check?: AddonCheck): Pick<Addon, "state" | "tone" | "fix"> | undefined {
  if (auth.signingIn) return { state: "Waiting for you to sign in", tone: "wait", fix: { kind: "waiting", label: "Open sign-in again", serverId } };
  if (auth.signedIn && !auth.needsSignIn) return undefined;
  if (check?.signIn && check.error) return { state: "Sign-in didn't finish. " + check.error, tone: "bad", fix: { kind: "sign-in", label: "Resume sign-in", serverId } };
  if (auth.needsSignIn) return { state: "Sign-in ended", tone: "warn", fix: { kind: "sign-in", label: "Sign in again", serverId } };
  return { state: "Sign-in isn't finished", tone: "warn", fix: { kind: "sign-in", label: "Resume sign-in", serverId } };
}

/** A tool server: an app from the catalog, or one added by hand. */
export function serverAddon(server: AddonServer, bots: readonly AddonBot[], check?: AddonCheck): Addon {
  const auth = server.auth?.type === "oauth" ? server.auth : undefined;
  const base = {
    key: "app:" + server.id, kind: "app" as const, id: server.id, name: server.name, on: server.enabled,
    adds: check?.tools ? plural(check.tools, "tool") : server.type === "stdio" ? "Tools from a program on the computer" : "Tools from an online service",
    who: whoGets(bots, (bot) => !bot.mcpOff?.includes(server.id)),
    remove: "Bots lose its tools, and its saved sign-in and keys are deleted from the computer.",
  };
  if (!server.enabled) return { ...base, state: "Off", tone: "off" };
  const step = auth && signInStep(auth, server.id, check);
  if (step) return { ...base, ...step };
  // Names only. A credential's value never reaches either app.
  if (server.needs?.length) return { ...base, state: "Needs " + list(server.needs), tone: "warn", fix: { kind: "keys", label: "Enter again" } };
  if (check?.error && !check.signIn) return { ...base, state: "Couldn't connect. " + check.error, tone: "bad", fix: { kind: "check", label: "Try again" } };
  return { ...base, state: check?.tools !== undefined ? "Connected" : auth ? "Signed in" : "On", tone: "ok" };
}

export function skillAddon(skill: AddonSkill, bots: readonly AddonBot[]): Addon {
  return {
    key: "skill:" + skill.name, kind: "skill", id: skill.name, name: skill.name, on: skill.enabled,
    adds: skill.description || "Instructions for a kind of work",
    who: whoGets(bots, (bot) => !bot.skillsOff?.includes(skill.name)),
    ...(skill.unavailable ? { state: skill.unavailable, tone: "warn" as const } : skill.enabled ? { state: "On", tone: "ok" as const } : { state: "Off", tone: "off" as const }),
    ...(skill.origin === "built-in" ? { keep: "It comes with Botkins. Turn it off to stop bots using it." }
      : skill.origin === "folder" ? { keep: "It comes from a linked folder. Unlink the folder in Settings › Skills." }
      : { remove: "Its instructions and files are deleted from the computer." }),
  };
}

function pluginAdds(plugin: AddonPlugin): string {
  const { skills, agents, commands, hooks, mcpServers } = plugin.contents;
  const parts = [
    skills.length && plural(skills.length, "skill"), mcpServers.length && plural(mcpServers.length, "tool server"),
    commands.length && plural(commands.length, "command"), hooks.length && plural(hooks.length, "hook"), agents.length && plural(agents.length, "helper"),
  ].filter(Boolean) as string[];
  return parts.length ? list(parts) : plugin.description || "Nothing a bot can use yet";
}

export function pluginAddon(plugin: AddonPlugin, bots: readonly AddonBot[], { servers = [], checks = {} }: Pick<AddonSource, "servers" | "checks"> = {}): Addon {
  // The tool whose sign-in is open: a plugin can have several, some already signed in.
  const signIns = plugin.contents.mcpServers.flatMap((tool) => ("serverId" in tool && typeof tool.serverId === "string" ? [tool.serverId] : []));
  const authOf = (id: string) => servers.find((server) => server.id === id)?.auth;
  const serverId = signIns.find((id) => !authOf(id)?.signedIn || authOf(id)?.needsSignIn) ?? signIns[0];
  const base = {
    key: "plugin:" + plugin.id, kind: "plugin" as const, id: plugin.id, name: plugin.name, on: plugin.enabled, adds: pluginAdds(plugin),
    who: plugin.bots === "all" ? "All bots" : whoGets(bots, (bot) => plugin.bots.includes(bot.rawId ?? bot.id)),
    remove: "Its files, settings and tools are deleted from the computer.",
  };
  // One that is off and broken can't be turned on: its update comes first.
  if (plugin.status === "error") return { ...base, on: plugin.enabled || undefined, state: plugin.detail || "Couldn't load", tone: "bad", fix: plugin.repair ? { kind: "update", label: "Review update" } : { kind: "settings", label: "See why" } };
  if (!plugin.enabled) return { ...base, state: plugin.detail || "Off", tone: "off" };
  if (plugin.status === "needs-sign-in") {
    const step = serverId && signInStep(authOf(serverId) ?? { type: "oauth" }, serverId, checks[serverId]);
    return { ...base, ...(step || { state: "Sign-in isn't finished", tone: "warn" as const, fix: { kind: "settings" as const, label: "Resume sign-in" } }) };
  }
  if (plugin.status === "needs-config") return { ...base, state: "Needs settings", tone: "warn", fix: { kind: "settings", label: "Finish setup" } };
  if (plugin.updateAvailable) return { ...base, state: "Update available", tone: "ok", fix: { kind: "update", label: "Review update" } };
  return { ...base, state: "On", tone: "ok" };
}

export function flowAddon(flow: AddonFlow, bots: readonly AddonBot[]): Addon {
  const ids = [...new Set(flow.nodes.map((node) => node.config?.botId).filter((id): id is string => typeof id === "string" && !!id))];
  const names = ids.map((id) => bots.find((bot) => bot.id === id)?.name).filter((name): name is string => !!name);
  const missing = ids.length > names.length;
  return {
    key: "flow:" + flow.id, kind: "flow", id: flow.id, name: flow.name, on: flow.enabled,
    adds: flow.description || plural(flow.nodes.length, "step"),
    who: names.length ? list(names) : missing ? "Its bot was removed" : "No bot needed",
    ...(flow.githubRevoked ? { state: "GitHub access ended", tone: "bad" as const, fix: { kind: "settings" as const, label: "Reconnect" } }
      : missing ? { state: "Choose a bot", tone: "warn" as const, fix: { kind: "settings" as const, label: "Choose a bot" } }
      : flow.enabled ? { state: "On", tone: "ok" as const } : { state: "Paused", tone: "off" as const }),
    remove: "It stops running and its steps are deleted. Results it already gave stay in their chats.",
  };
}

export function botAddon(bot: AddonBot): Addon {
  return {
    key: "bot:" + bot.id, kind: "bot", id: bot.id, name: bot.name, adds: bot.role || "A bot to talk to", who: "Its own chats",
    ...(bot.hidden ? { state: "Hidden", tone: "off" as const } : { state: "Ready", tone: "ok" as const }),
    keep: "Remove it from its own page, where its chats and memory are.",
  };
}

export type AddonSource = {
  bots: readonly AddonBot[];
  servers?: readonly AddonServer[];
  skills?: readonly AddonSkill[];
  plugins?: readonly AddonPlugin[];
  flows?: readonly AddonFlow[];
  checks?: Readonly<Record<string, AddonCheck | undefined>>;
};

/** Everything added, what needs the person first, then by kind and name. */
export function addonsOf({ bots, servers = [], skills = [], plugins = [], flows = [], checks = {} }: AddonSource): Addon[] {
  const rank = (item: Addon) => (needsPerson(item) ? 0 : 1) * 10 + ADDON_KINDS.findIndex((kind) => kind.id === item.kind);
  return [
    ...bots.map(botAddon),
    // A plugin's own tool servers are part of the plugin.
    ...servers.filter((server) => !server.id.startsWith("plugin-")).map((server) => serverAddon(server, bots, checks[server.id])),
    ...skills.map((skill) => skillAddon(skill, bots)),
    ...plugins.map((plugin) => pluginAddon(plugin, bots, { servers, checks })),
    ...flows.filter((flow) => flow.mode !== "pipeline").map((flow) => flowAddon(flow, bots)),
  ].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
}

/** Whether an item is stuck until the person does something. */
export const needsPerson = (item: Addon) => item.tone === "wait" || item.tone === "warn" || item.tone === "bad";
