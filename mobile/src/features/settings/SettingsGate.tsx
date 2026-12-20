import { Fragment, type ReactElement, type ReactNode } from "react";
import { Platform, useWindowDimensions } from "react-native";
import { useCan, usePart } from "@/state/hooks";
import { type AppState, useApp } from "@/state/store";
import { activeSettingsHostId } from "@/state/unified";
import { EmptyState, Loading, Page, useShape, useTheme } from "@/ui";
import { WrapRows } from "@/ui/List";
import { type Access, allowsRoute } from "./directory";

export function settingsTarget(state: AppState) {
  return activeSettingsHostId({ unified: state.unified, primaryHostId: state.pairing?.serverId ?? null, settingsHost: state.settingsHostId });
}

// In unified mode another computer can supply the merged parts and keep the link online.
export function settingsOnline(state: AppState) {
  const target = settingsTarget(state);
  if (!state.synced || !target || state.parts.meta?.serverId !== target) return false;
  return state.unified ? state.unifiedHosts.some(h => h.id === target && h.included && h.state === "online") : state.link === "online";
}

export function useSettingsAccess(): Access & { online: boolean } {
  const meta = usePart("meta");
  const settings = usePart("settings");
  const target = useApp(settingsTarget);
  const online = useApp(settingsOnline);
  const hostedDemo = useApp(s => s.hostedDemo);
  const here = !!meta && meta.serverId === target;
  const memberPairing = useApp(s => !!s.pairings.find(p => p.serverId === target)?.member);
  const owner = here && !memberPairing && meta.you?.kind !== "member";
  const agents = useCan("agents", "view");
  const manage = useCan("agents", "manage");
  const settingsVisible = useCan("settings", "view");
  const chat = settingsVisible || (agents && !!meta?.capabilities.includes("main-chat-v1"));
  const tools = useCan("mcp", "view");
  const skills = useCan("skills", "read");
  const access = !!settings?.access;
  const known = here && (!memberPairing || meta.you?.kind === "member");
  return {
    owner, hostedDemo, agents: known && agents, manage: known && manage, chat: known && chat, tools: known && tools, skills: known && skills,
    access, online, ios: Platform.OS === "ios", quiet: online && !!settings?.notifications?.quietHours, capabilities: known ? meta.capabilities : [],
  };
}

// Only Settings' scopes belong to this gate. A chat or bot may live on a different computer.
const itemScopes = ["chat", "bot", "botBackup", "routine", "message"];
const local = new Set([
  "settings/index", "settings/history", "settings/appearance", "settings/tabs", "settings/destinations", "settings/thinking-style", "settings/devices",
  "settings/computers", "settings/host/[id]", "settings/gadget/[id]", "settings/desktop", "settings/about", "settings/feedback",
  "settings/energy", "settings/diagnostics", "settings/advanced", "settings/safety", "settings/people",
  "settings/notifications", "settings/location",
]);

function SettingsGate({ name, scope, children }: { name: string; scope?: string; children: ReactNode }) {
  const access = useSettingsAccess();
  const meta = usePart("meta");
  const target = useApp(settingsTarget);
  if (!meta) return <Page destination={name === "settings/usage"} title="Settings"><Loading /></Page>;
  const needsLive = name === "settings/quiet-hours" || name === "settings/location-timezone";
  if (target !== meta.serverId || (needsLive && !access.online)) return <Page destination={name === "settings/usage"} title="Settings"><EmptyState title="This computer is offline" /></Page>;
  if (!allowsRoute(access, name, scope)) return <Page destination={name === "settings/usage"} title="Settings"><EmptyState title="This setting isn't available" text="Check your role and the app version on your computer." /></Page>;
  return <Fragment key={meta.serverId}>{children}</Fragment>;
}

function SettingsLayout({ children }: { children: ReactNode }) {
  const { width, fontScale } = useWindowDimensions();
  const { type } = useTheme();
  const shape = useShape();
  const content = width - shape.left - shape.right - (shape.margins.marginRight ?? 0);
  return <WrapRows.Provider value={content - 40 < type.callout.fontSize * fontScale * 17}>{children}</WrapRows.Provider>;
}

export function settingsLayout({ route, children }: { route: { name: string; params?: object }; children: ReactElement }) {
  const { name, params } = route;
  const scope = params && "scope" in params && typeof params.scope === "string" ? params.scope : undefined;
  if (name === "chat/model" && scope && itemScopes.includes(scope)) return children;
  if (!name.startsWith("settings/") && !["models/index", "models/defaults", "models/decision", "models/router", "models/router-pool", "models/holds", "models/orchestration", "models/orchestration-rule", "chat/model"].includes(name)) return children;
  return <SettingsLayout>{local.has(name) ? children : <SettingsGate name={name} scope={scope}>{children}</SettingsGate>}</SettingsLayout>;
}
