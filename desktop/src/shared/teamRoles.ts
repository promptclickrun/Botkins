// Both role editors and member views use the same vocabulary. team-grants.test.ts
// compares the complete list with the link host's policy.
const standard = ["view", "use", "create", "manage", "delete"] as const;
export const SCOPE_ACTIONS = {
  agents: ["view", "chat", "create", "manage", "delete"],
  chats: ["view", "create", "invite", "control", "manage", "delete", "export", "upload", "voice"],
  today: standard,
  routines: standard,
  workflows: ["view", "use", "approve", "create", "manage", "delete"],
  projects: ["view", "contribute", "deleteTodo", "files"],
  tasks: ["view", "create", "review"],
  wiki: ["view", "manage"],
  skills: ["read", "use", "create", "manage", "delete"],
  mcp: standard,
  plugins: ["view", "use", "install", "manage", "uninstall"],
  settings: ["view", "manage"],
} as const;
export type Scope = keyof typeof SCOPE_ACTIONS;
type Permissions = Partial<Record<Scope, string[]>>;
type Role = { name: string; perms: Permissions; bots: "all" | string[]; projects?: string[]; pages?: "all" | string[]; workflows?: "all" | string[]; isolated?: boolean };
const labels: Record<Scope, string> = {
  agents: "Bots", chats: "Chats", today: "Spaces", routines: "Own flows", workflows: "Shared flows",
  projects: "Projects", tasks: "Tasks", wiki: "Wiki", skills: "Skills", mcp: "Tools", plugins: "Plugins", settings: "Settings",
};
export const scopeHelp: Record<Scope, string> = {
  agents: "Chat lets people send messages and answer questions.",
  chats: "Only chats they start or join. Sending also needs Chat under Bots.",
  today: "Each space keeps its own sharing rules.",
  routines: "Members run and change only the flows they made.",
  workflows: "Flows you share. They can act on connected services.",
  projects: "Only selected projects. Folders and private chats stay separate.",
  tasks: "Only tasks in selected projects. The owner starts proposed work.",
  wiki: "Share all pages or choose specific pages.",
  skills: "Use lets bots use skills on this person's turns.",
  mcp: "Use lets bots call tools on this person's turns.",
  plugins: "Installing a plugin can run programs on your computer.",
  settings: "Manage changes shared display preferences only.",
};
const names: Record<string, string> = {
  view: "View", read: "Read", use: "Use", create: "Create", manage: "Manage", delete: "Delete",
  chat: "Chat", install: "Install", uninstall: "Uninstall", approve: "Approve runs",
};
const special: Partial<Record<Scope, Record<string, string>>> = {
  chats: { create: "Start and fork", invite: "Invite people", control: "Stop and retry", manage: "Manage own chats", delete: "Delete own chats", export: "Export", upload: "Attach files", voice: "Use voice" },
  projects: { contribute: "Edit checklist", deleteTodo: "Delete items", files: "Read attached files" },
  tasks: { create: "Propose tasks", review: "Review results" },
  wiki: { manage: "Edit pages" },
  workflows: { use: "Run and retry" }, routines: { use: "Run" },
};
export const actionLabel = (scope: Scope, action: string) => special[scope]?.[action] ?? names[action] ?? action;
export const ownerOnly = "Only the owner can manage the team, accounts, credentials, devices, channels, payments and computer access.";
export const deviceEnrollmentLabel = "May enroll own computers";
export function deviceEnrollmentPrompt(name: string, allow: boolean) {
  return allow ? {
    title: "Allow " + name + " to enroll computers?",
    body: "They can register their own computers. On a supported Mac, they can let bots in their role request Calendar events in private chats. They approve each addition. No other tools or role changes are included.",
    confirm: "Allow",
  } : {
    title: "Revoke enrollment for " + name + "?",
    body: "This clears their desktop enrollments and stops new Calendar requests. They can still sign in and use the team.",
    confirm: "Revoke",
  };
}
export const roleScopes = (extended: boolean, spaces = true) =>
  (Object.keys(SCOPE_ACTIONS) as Scope[])
    .filter((id) => extended || ["agents", "today", "skills", "mcp", "plugins", "settings"].includes(id))
    .map((id) => ({ id, label: id === "today" && !spaces ? "Today" : labels[id], actions: SCOPE_ACTIONS[id] }));

export function allowed(perms: Permissions | undefined, scope: Scope, action: string): boolean {
  if (!perms) return false;
  // Old hosts have the original six scopes. Never infer anything from an explicit empty list.
  if (!perms[scope]) {
    if (scope === "routines" || scope === "workflows") return allowed(perms, "today", action === "approve" ? "use" : action);
    if (scope === "chats") return allowed(perms, "agents", action === "view" || action === "export" ? "view" : "chat");
    return false;
  }
  const actions: readonly string[] = SCOPE_ACTIONS[scope];
  const granted = perms[scope]!;
  if (scope === "chats" && !allowed(perms, "agents", action === "view" || action === "export" ? "view" : "chat")) return false;
  if (scope === "tasks" && !allowed(perms, "projects", "view")) return false;
  if (scope === "agents" && action === "chat" && perms.chats && !perms.chats.includes("view")) return false;
  return granted.includes(action) || (action === actions[0] && granted.some((item) => actions.includes(item)));
}

export function toggleRoleAction<T extends Permissions>(perms: T, scope: Scope, action: string, enabled: boolean): T {
  const actions: readonly string[] = SCOPE_ACTIONS[scope];
  const before = new Set(perms[scope] ?? []);
  if (enabled) {
    before.add(actions[0]!);
    before.add(action);
  } else if (action === actions[0]) before.clear();
  else before.delete(action);
  const next = { ...perms, [scope]: actions.filter((item) => before.has(item)) };
  // The first grant in a dependent section also checks its visible prerequisite.
  if (enabled && scope === "tasks" && !perms.projects?.includes("view")) next.projects = ["view"];
  if (enabled && scope === "chats" && !perms.agents?.includes("view")) next.agents = ["view"];
  if (enabled && scope === "agents" && action === "chat" && perms.chats && !perms.chats.includes("view")) next.chats = ["view"];
  return next;
}

export function roleGuidance({ bots, perms, projects, pages, workflows }: Role) {
  const notes: string[] = [];
  if (perms.agents?.includes("view") && !bots.length) notes.push("Choose at least one bot to share chats.");
  if (perms.chats?.length && !perms.agents?.includes("view")) notes.push("Chats require View under Bots.");
  else if (perms.chats?.some((a) => a !== "view" && a !== "export") && !perms.agents?.includes("chat"))
    notes.push("Chat actions other than reading and export require Chat under Bots.");
  if (perms.agents?.includes("chat") && perms.chats && !perms.chats.includes("view")) notes.push("Sending requires View under Chats.");
  if (perms.tasks?.length && !perms.projects?.includes("view")) notes.push("Tasks require View under Projects.");
  if (perms.projects?.includes("view") && !projects?.length) notes.push("Select a shared project to make its work visible.");
  if (perms.wiki?.length && Array.isArray(pages) && !pages.length) notes.push("Select at least one wiki page to share.");
  if (perms.workflows?.length && Array.isArray(workflows)) {
    if (!workflows.length) notes.push("Select at least one flow to share.");
    if (perms.workflows.includes("create")) notes.push("Creating a shared flow requires access to all shared flows.");
  }
  if (perms.wiki?.length && !Array.isArray(pages)) notes.push("The entire wiki is shared, including pages about unselected projects.");
  return notes;
}

export function roleSummary(role?: Role) {
  if (!role) return "No role";
  const { bots, perms } = role;
  const visible = !allowed(perms, "agents", "view") || !bots.length ? "No bots" : bots === "all" ? "All bots" : bots.length + (bots.length === 1 ? " bot" : " bots");
  const chat = visible === "No bots" || !allowed(perms, "chats", "view") ? "No chats" : allowed(perms, "agents", "chat") ? "Can chat" : "Read-only chats";
  const count = allowed(perms, "projects", "view") ? role.projects?.length ?? 0 : 0;
  return [role.name, visible, chat, count ? count + (count === 1 ? " project" : " projects") : "", allowed(perms, "wiki", "view") && (Array.isArray(role.pages) ? role.pages.length + " wiki pages" : "Entire wiki"),
    allowed(perms, "workflows", "view") && (Array.isArray(role.workflows) ? role.workflows.length + " shared flows" : "All shared flows"),
    role.isolated && "Isolated chats"].filter(Boolean).join(" · ");
}

export function accessRows(role: Role) {
  return roleScopes(true).flatMap(({ id, label, actions }) => {
    const granted = actions.filter((action) => allowed(role.perms, id, action));
    return granted.length ? [{ label, detail: granted.map((action) => actionLabel(id, action)).join(", ") }] : [];
  });
}

// Owners can see who will have read-only access before sharing history.
// Members do not receive other people's roles.
export function inviteStatus(team: {
  members: { id: string; groupId: string }[];
  groups: { id: string; roleId: string }[];
  roles: (Role & { id: string })[];
} | undefined, person: string, chat: { botId: string; botIds?: string[]; schedules?: { routine?: boolean }[] }) {
  if (!team || person === "owner") return "";
  const member = team.members.find((item) => item.id === person);
  const group = team.groups.find((item) => item.id === member?.groupId);
  const role = team.roles.find((item) => item.id === group?.roleId);
  if (!role || !allowed(role.perms, "chats", "view")
    || ![chat.botId, ...(chat.botIds ?? [])].every((id) => role.bots === "all" || role.bots.includes(id))
    || (chat.schedules?.some((entry) => entry.routine) && !allowed(role.perms, "routines", "view"))) return "No access";
  return allowed(role.perms, "agents", "chat") ? "Can chat" : "Read only";
}

export const isolationHelp = "Each text turn runs in a fresh Docker container. Needs the runner image and an OpenAI API, OpenRouter or Azure Foundry chat model. Saving clears permissions that don't fit.";
export const reductionHelp = "Reducing access stops affected turns and flows, clears queued messages and pauses schedules that lose permission.";
export const isolatedActions: Permissions = {
  agents: ["view", "chat"], chats: ["view", "create", "export", "control"],
  projects: ["view", "files", "contribute", "deleteTodo"], tasks: ["view", "create", "review"],
  wiki: ["view", "manage"], workflows: ["view"],
};
export const isolate = (perms: Permissions): Permissions =>
  Object.fromEntries(roleScopes(true).map(({ id }) => [id, (perms[id] ?? []).filter(action => isolatedActions[id]?.includes(action))]));

export function changeSelection(ids: string[] | "all" | undefined, id: string, on: boolean): string[] {
  const current = new Set(Array.isArray(ids) ? ids : []);
  if (on) current.add(id);
  else current.delete(id);
  return [...current];
}
