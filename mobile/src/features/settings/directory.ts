import { controlFor, controlsOn } from "./controls";
import { CATALOG_CAPABILITY } from "../market/catalog";
import type { Href } from "expo-router";
import { matchesSetting } from "./search";

export type Access = {
  hostedDemo?: boolean;
  owner: boolean; agents: boolean; manage: boolean; chat: boolean; tools: boolean; skills: boolean;
  ios: boolean; quiet: boolean; access: boolean; capabilities: readonly string[];
};

export const modelScopes = [
  { scope: "routines", title: "Routines model", field: "routineModel", capabilities: ["routine-models-v1"], inherit: "Bot's model" },
  { scope: "subagents", title: "Subagents model", field: "subagentModel", capabilities: ["subagent-models-v1"], inherit: "Parent chat's model" },
  { scope: "computerUse", title: "Computer use model", field: "computerUseModel", capabilities: ["computer-use-model-v1"], inherit: "Current chat's model" },
  // Bot Studio's drawing model: the computer must also have generated avatars.
  { scope: "avatar", title: "Avatar generation", field: "avatarModel", capabilities: ["avatar-generation-v2", "generated-avatars-v1"], inherit: "Automatic" },
  { scope: "compaction", title: "Compaction model", field: "compactionModel", capabilities: ["compaction-models-v1"], inherit: "Chat's model" },
  { scope: "upkeep", title: "Upkeep model", field: "upkeepModel", capabilities: ["upkeep-v1"], inherit: "Bot's low-cost model" },
  { scope: "backup", title: "Backup model", field: "backupModel", capabilities: ["model-failover-v1"], inherit: "Off" },
] as const;

/** Model defaults only the computer's owner may see and change. */
export const ownerScopes: readonly string[] = ["upkeep", "computerUse", "avatar"];

/** Whether this computer offers a default's picker to this person: its capabilities, and the owner for owner-only ones. */
export function offersScope(entry: typeof modelScopes[number], capabilities: readonly string[], owner: boolean) {
  return entry.capabilities.every(name => capabilities.includes(name)) && (!ownerScopes.includes(entry.scope) || owner);
}

export function modelPicker(scope: "global" | typeof modelScopes[number]["scope"]) {
  return { pathname: "/chat/model", params: { scope } } as const;
}

/** `controls`: the settings on the page that this person sees, for search. `more`: a search named one of them, so the page opens with its More unfolded. */
export type Destination = { key: string; title: string; href: Href; words: string; controls: readonly string[]; subtitle?: string; more?: boolean };
export type Section = { label: string; rows: Destination[]; home?: boolean };

/** Hidden destinations never enter the search index. Only home sections appear outside search. */
export function directory(a: Access): Section[] {
  const { owner } = a;
  const has = (cap: string) => a.capabilities.includes(cap);
  const voice = owner && has("voice-v1");
  const permissions = owner && a.access && has("permissions-v1");
  const sections: Section[] = [];
  function group(label: string, home = false) {
    const rows: Destination[] = [];
    sections.push({ label, rows, home });
    return (key: string, title: string, href: Href, words = "", allowed = true) => {
      if (!allowed) return;
      const controls = controlsOn(key, a);
      rows.push({ key, title, href, controls, words: [words, ...controls].join(" ") });
    };
  }
  const account = group("Account", true);
  account("profile", "Your profile", "/profile", "botkins account name picture photo sign in identity", !a.hostedDemo);
  account("usage", "Usage", "/settings/usage", "tokens cost history spend budget", owner);
  account("limits", "Plans & limits", "/settings/limits", "subscription quota banked credits resets", owner);

  const general = group("General", true);
  general("notifications", "Notifications", "/settings/notifications", "alerts push replies requests live activities reminders mute silence", !a.hostedDemo);
  general("appearance", "Appearance", "/settings/appearance", "app icon logo home screen start primary chat faces bots list black white theme accent dark light mode color backdrop background grid mesh font text size bigger larger smaller controls buttons motion animations avatar accessibility bubbles");
  general("chat", "Chat", "/settings/chat", "conversations header avatar label messages emoji reactions steps thinking thoughts work updates tool calls rich cards markdown streaming default project new message typing return sends keep keyboard open after send composer style compressed full width timestamps show model used under each turn router", a.chat);
  general("voice", "Voice", "/settings/voice", "speech microphone speak sound engine", owner);
  general("haptics", "Haptics", "/settings", "vibration");

  const apps = group("Apps", true);
  apps("connectApps", "Connect apps", "/market/apps", "catalog connections integrations", a.tools && has(CATALOG_CAPABILITY));
  apps("connections", "Apps & skills", "/settings/connections", "connections integrations", owner || a.tools || a.skills);

  const intelligence = group("Intelligence", true);
  intelligence("models", "Models & thinking", "/settings/general", "general default reasoning effort slider fast", a.agents);
  intelligence("providers", "Model providers", "/models", "sign in api key copilot chatgpt claude codex openrouter refresh update cli", a.agents);
  const together = group("Bots and people", true);
  together("peopleHub", "Team & people", "/settings/people", "agents bots");
  together("security", "Permissions", "/settings/safety", "safety privacy");
  const system = group("System", true);
  system("devices", "Devices", "/settings/devices", "phone");
  system("advanced", "Advanced", "/settings/advanced", "");
  system("history", "Recent changes", "/settings/history", "undo");

  const models = group("Models & thinking");
  models("global", "Default model", modelPicker("global"), "global team default model reasoning effort", a.agents && a.manage);
  models("defaults", "Model defaults", "/settings/defaults", "overrides inheritance compaction retention floor", a.agents);
  for (const entry of modelScopes) {
    const { scope, title } = entry;
    const words = scope === "backup" ? "fallback failover" : scope === "computerUse" ? "default screen apps vision real-time live stream" : scope === "avatar" ? "model bot studio avatar drawing generate automatic" : "default";
    models(scope, title, modelPicker(scope), words, a.agents && a.manage && offersScope(entry, a.capabilities, owner));
  }
  models("holds", "On hold", "/models/holds", "limits", owner && has("model-failover-v1"));
  models("orchestration", "Orchestration rules", "/models/orchestration", "delegation delegated subagents tasks teammates reasoning effort thinking allowed", owner && a.manage && has("orchestration-rules-v1"));
  models("router", "Botkins Router", "/models/router", "automatic routing pool tier decision", owner && has("model-router-v1"));
  const routing = group("Botkins Router");
  routing("pool", "Model pool", "/models/router-pool", "routing tier", owner && has("model-router-v1"));
  routing("decision", "Decision model", "/models/decision", "project coordinator classifier sensitivity", owner && a.manage && has("decision-routing-v1"));
  const look = group("Appearance");
  look("style", "Thinking style", "/settings/thinking-style", "coast current orbit slider");
  look("window", "Computer window", "/settings/window", "theme text", owner);
  group("Notifications")("quiet", "Quiet hours", "/settings/quiet-hours", "schedule silence notifications do not disturb", !a.hostedDemo && owner && a.quiet);
  const speech = group("Voice");
  speech("dictation", "Dictation", "/settings/voice/dictation", "transcribe speech language voice typing", voice);
  speech("reading", "Reading aloud", "/settings/voice/reading", "read aloud playback speed", voice);
  speech("live", "Live voice", "/settings/voice/live", "push to talk conversation", voice);
  speech("keys", "Keys and servers", "/settings/voice/keys", "voice providers", voice);
  speech("local", "Local voice models", "/settings/voice/models", "speech downloads", voice && has("local-voice-models-v1"));
  const team = group("Team & people");
  team("team", "Team", "/settings/team", "members invite requests roles groups admin mode external agents inbox principals templates revoke", owner && has("teams-v1"));
  team("people", "People", "/people", "groups relationships aliases closeness contacts family", owner);
  team("teamwork", "Teamwork", "/settings/teamwork", "handoff delegate help other computer", owner);
  team("personalities", "Personalities", "/settings/personalities", "personality tone style voice bot profile library", owner && has("personalities-v1"));
  const connections = group("Apps & skills");
  connections("added", "Added from the Marketplace", "/market/added", "marketplace plugins installed remove uninstall sign in resume", a.agents);
  connections("tools", "MCP servers", "/tools", "apps tools", a.tools);
  connections("skills", "Skills", "/skills", "skill scripts commands plugins", a.skills);
  // A hook runs a command on the computer: the owner's, on a computer that keeps them ("hooks-v1").
  connections("hooks", "Hooks", "/hooks", "hook hooks lifecycle pre tool post tool formatter lint prettier event command automation", owner && has("hooks-v1"));
  connections("channels", "Channels", "/settings/channels", "hooks slack telegram discord imessage pairing allowlist publish", owner);
  connections("github", "GitHub", "/settings/github", "app botkins-agent mention repo install webhook pull request issue", owner);
  connections("wiki", "Wiki", "/wiki", "pages notes knowledge", owner);
  const safety = group("Permissions");
  safety("approvals", "Approvals", "/settings/approvals", "ask first allow approve all yolo tools", owner);
  safety("access", "Bot access", "/settings/access", "permissions projects folders files access", owner && a.access);
  safety("credentials", "Credential Vault", "/credentials", "credentials keys secrets passwords vault 1password bitwarden proton grants audit totp autofill", owner && has("credentials-v1"));
  safety("device", "Device access", "/tools/device", "calendar contacts health location photos music mail apple home homekit reminders", !a.hostedDemo);
  const scopes = group("Bot access");
  for (const section of ["bots", "routines", "spaces", "recipients", "codes"]) {
    scopes("permissions-" + section, section === "codes" ? "Verification codes" : section[0].toUpperCase() + section.slice(1), { pathname: "/settings/permissions/[section]", params: { section } }, "permissions scopes", permissions);
  }
  const devices = group("Devices");
  devices("computers", "Computers", "/settings/computers", "hosts teams pair connect join switch unified updates control screen remote devices phones gadgets forget unpair", !a.hostedDemo);
  devices("location", "Location", "/settings/location", "timezone time zone home work geofence geofences places arrival departure", !a.hostedDemo);
  devices("watch", "Apple Watch", "/settings/watch", "watchos wrist voice primary agent bot session chat widget face complication", a.ios && !a.hostedDemo);
  devices("storage", "Storage", "/settings/storage", "cache data clean up prune trim delete old runs saved menus", owner);
  const advanced = group("Advanced");
  advanced("harness", "Tools and context", "/settings/harness", "harness runtime tool loading deferred always on demand prompt cache keep longer tool timeout", owner);
  advanced("runtime", "Running", "/settings/runtime", "background startup computer use built-in browser native headless node host", owner);
  advanced("images", "Image generation", "/settings/images", "pictures", owner);
  advanced("experimental", "Experimental", "/settings/experimental", "proactive beta", owner && has("proactive-agent-v2"));
  advanced("about", "About", "/settings/about", "version update energy battery diagnostics");
  advanced("feedback", "Send feedback", "/settings/feedback", "bug issue report feature");
  group("Tools and context")("artifacts", "Claude artifacts", "/settings/claude-artifacts", "", owner && has("claude-artifacts-v1"));
  const about = group("About");
  about("diagnostics", "Diagnostics", "/settings/diagnostics", "push keys live activity");
  about("energy", "Energy readout", "/settings/energy", "battery");
  return sections;
}

/** Where a row leads. */
export function hrefOf({ href, more }: Destination): Href {
  if (!more) return href;
  const { pathname, params } = typeof href === "object" ? href : { pathname: href, params: undefined };
  return { pathname, params: { ...(params as object | undefined), more: "1" } } as Href;
}

export function destinations(pages: Section[], key: string) {
  const label = pages.flatMap(page => page.rows).find(row => row.key === key)?.title;
  return pages.find(page => page.label === label)?.rows ?? [];
}

/** Pushed children inherit the parent gate, including on a cold deep link. */
export function allowsRoute(access: Access, name: string, scope?: string) {
  const rows = directory(access).flatMap(page => page.rows);
  const visible = (key: string) => rows.some(row => row.key === key);
  if (name === "chat/model") return rows.some(row => typeof row.href === "object" && row.href.pathname === "/chat/model" && row.key === (scope || "global"));
  if (name.startsWith("settings/permissions/")) return visible("access") && access.capabilities.includes("permissions-v1");
  if (name.startsWith("settings/team/")) return visible("team");
  if (name.startsWith("settings/channels/")) return visible("channels");
  if (name.startsWith("settings/voice/models/")) return visible("local");
  if (name.startsWith("settings/usage-")) return visible("usage");
  if (name.startsWith("settings/location-")) return access.owner;
  if (name === "settings/bubble") return visible("window");
  if (name === "models/router-pool") return visible("router");
  if (name === "models/defaults") return visible("defaults");
  if (name === "models/orchestration-rule") return visible("orchestration");
  return rows.some(row => row.href === "/" + name.replace(/\/index$/, ""));
}

export function settingsResults(pages: Section[], query: string): Section[] {
  if (!query.trim()) return pages.filter(page => page.home && page.rows.length);
  const rows = pages.flatMap(page => page.rows.map(row => {
    const control = controlFor(row.controls, query);
    const named = !!control && control !== row.title;
    return { ...row, subtitle: page.label + (named ? " · " + control : ""), ...(named && { more: true }) };
  })).filter(row => matchesSetting(row, query));
  const needle = query.trim().toLowerCase();
  const rank = (row: Destination) => row.title.toLowerCase() === needle ? 0 : row.controls.some(name => name.toLowerCase() === needle) ? 0.5 : row.title.toLowerCase().includes(needle) ? 1 : 2;
  return rows.length ? [{ label: "Results", rows: rows.sort((a, b) => rank(a) - rank(b)) }] : [];
}
