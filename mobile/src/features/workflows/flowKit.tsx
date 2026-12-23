// What every Flows page on the phone shares: the flows this person may see, what they may do to one,
// and Face's small parts (a heading, a pill, bots as faces). The words and the order come from
// desktop/src/shared/flows.ts, so both apps say the same thing about the same flow.
import type { LucideIcon } from "lucide-react-native";
import { type ReactNode, useMemo } from "react";
import { StyleSheet, View } from "react-native";
import { colorOf, lookOf } from "@/data/botLook";
import { openChat } from "@/features/chat/navigate";
import { FACE_TOUCH, useFaceType } from "@/features/face/tokens";
import type { Bot } from "@/link/types";
import { useBots, useCan, useChats, usePart, useWorkflowRuns, useWorkflows } from "@/state/hooks";
import { requireAI } from "@/state/aiPermit";
import { api, hostView, startBotThread } from "@/state/link";
import { useApp } from "@/state/store";
import { can } from "@/state/team";
import { hostOfId } from "@/state/unified";
import { BotAvatar, space, T, Tap, useTheme } from "@/ui";
import { faceColors } from "../../../../desktop/src/shared/face";
import { type Flow, flowsOf } from "../../../../desktop/src/shared/flows";
import type { RunTone } from "../../../../desktop/src/shared/routineRuns";

/** Every flow this person may see, in the list's order. */
export function useFlows(): Flow[] {
  const bots = useBots();
  const chats = useChats();
  const panels = usePart("panels");
  const runs = usePart("runs");
  const workflows = useWorkflows();
  const workflowRuns = useWorkflowRuns();
  const routinesOn = useCan("routines", "view");
  const workflowsOn = useCan("workflows", "view");
  return useMemo(
    () => flowsOf({ bots, chats, panels, runs, workflows, workflowRuns, can: { routines: routinesOn, workflows: workflowsOn } }),
    [bots, chats, panels, runs, workflows, workflowRuns, routinesOn, workflowsOn],
  );
}

type Access = Pick<ReturnType<typeof useApp.getState>["parts"], "meta" | "team">;
/** What this person may do to one flow, by the role on the computer that keeps it, and for a routine that it is theirs. */
export function flowCan(parts: Access, flow: Pick<Flow, "kind" | "createdBy">, action: "use" | "manage" | "delete" | "create"): boolean {
  if (flow.kind === "workflow") return can(parts, "workflows", action);
  if (flow.kind === "panel") return can(parts, "today", action === "use" ? "use" : "manage");
  const you = parts.meta?.you;
  const theirs = you?.kind === "member" && !!parts.meta?.capabilities?.includes("routine-owner-v1") && flow.createdBy !== you.memberId;
  return !theirs && can(parts, "routines", action);
}
/** The parts of the computer a flow lives on. With several computers together, the merged role can belong to another one. */
export function useFlowHost(flow: Pick<Flow, "id" | "chatId"> | undefined) {
  const host = useApp((state) => state.unified && flow ? hostOfId(flow.chatId ?? flow.id, state.pairing?.serverId ?? null) : null);
  const meta = useApp((state) => (host ? hostView(host).parts : state.parts).meta);
  const team = useApp((state) => (host ? hostView(host).parts : state.parts).team);
  const online = useApp((state) => host ? hostView(host).link === "online" : state.synced && state.link === "online");
  return { meta, team, online };
}

/** Pauses a flow, or turns it back on, with the call its own engine answers. */
export function toggleFlow(flow: Flow): Promise<unknown> {
  const on = !flow.enabled;
  if (flow.kind === "routine") return api.setRoutineEnabled(flow.id, on);
  if (flow.kind === "workflow") return on ? api.workflowResume(flow.id) : api.workflowPause(flow.id);
  if (flow.kind === "panel") return api.routine(flow.id, { action: on ? "resume" : "pause" });
  return api.changeSchedule(flow.chatId!, flow.scheduleId!, on ? "resume" : "pause");
}
export function runFlow(flow: Flow): Promise<unknown> {
  return flow.kind === "workflow" ? api.workflowRun(flow.id) : flow.kind === "panel" ? api.refreshPanel(flow.id) : api.runRoutine(flow.id);
}
export function deleteFlow(flow: Flow): Promise<unknown> {
  if (flow.kind === "routine") return api.deleteRoutine(flow.id);
  if (flow.kind === "workflow") return api.workflowDelete(flow.id);
  if (flow.kind === "panel") return api.routine(flow.id, { action: "remove" });
  return api.changeSchedule(flow.chatId!, flow.scheduleId!, "delete");
}

/** A flow's page: the route its ID always had. A chat schedule and a panel refresh go by their key. */
export const flowRoute = (flow: Flow) =>
  flow.kind === "workflow" ? { pathname: "/workflow/[id]" as const, params: { id: flow.id } }
    : { pathname: "/routine/[id]" as const, params: { id: flow.kind === "routine" ? flow.id : flow.key } };

/** Sends a message to a bot's Main chat and opens it, so the person sees the answer. */
export async function askBot(botId: string, text: string) {
  await requireAI();
  const main = !!useApp.getState().parts.meta?.capabilities.includes("main-chat-v1");
  const chatId = await (main ? api.mainChat(botId) : startBotThread(botId));
  await api.send(chatId, text);
  openChat(chatId, undefined, { main });
}

/** The bot's Face color for the page and its main button; the theme's own without a bot. */
export function useFlowColors(bot?: Bot) {
  const { colors } = useTheme();
  return useMemo(() => {
    const face = bot && faceColors(lookOf(bot), colorOf(bot));
    return { accent: face?.fill, solid: face?.fill ?? colors.primary, on: face?.ink ?? colors.onPrimary };
  }, [bot, colors]);
}

export function Heading({ children }: { children: string }) {
  const type = useFaceType();
  return <T accessibilityRole="header" style={[type.title, { fontSize: 21, lineHeight: 26, letterSpacing: -0.4 }]}>{children}</T>;
}

export function Pill({ title, icon: Icon, onPress, disabled, solid, on, busy }: {
  title: string; icon?: LucideIcon; onPress: () => void; disabled?: boolean; busy?: boolean;
  /** Fills it with the page's color, for the one thing the page is mostly for. */
  solid?: string; on?: string;
}) {
  const { colors } = useTheme();
  const type = useFaceType();
  const color = on ?? colors.ink;
  const off = disabled || busy;
  return (
    <Tap onPress={onPress} disabled={off} accessibilityRole="button" accessibilityLabel={title} accessibilityState={{ disabled: !!off, busy: !!busy }}
      style={{ minHeight: FACE_TOUCH, paddingHorizontal: 18, borderRadius: 99, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6, backgroundColor: solid ?? colors.sunken, opacity: off ? 0.5 : 1 }}>
      {Icon && <Icon size={17} color={color} strokeWidth={2.3} />}
      <T style={[type.label, { color }]}>{title}</T>
    </Tap>
  );
}

/** The bots as faces with their names, one chosen. They wrap, so none hides past the edge. */
export function BotPicker({ bots, value, onChange, all, label }: { bots: Bot[]; value: string; onChange: (id: string) => void; all?: boolean; label: string }) {
  const { colors } = useTheme();
  const type = useFaceType();
  const pick = (id: string, name: string, face?: ReactNode) => {
    const chosen = value === id;
    return (
      <Tap key={id || "all"} onPress={() => onChange(id)} accessibilityRole="button" accessibilityLabel={name} accessibilityState={{ selected: chosen }}
        style={{ minHeight: FACE_TOUCH, paddingLeft: face ? 8 : 16, paddingRight: 16, borderRadius: 99, flexDirection: "row", alignItems: "center", gap: 6, backgroundColor: chosen ? colors.ink : colors.sunken }}>
        {face}
        <T style={[type.label, { color: chosen ? colors.canvas : colors.ink }]}>{name}</T>
      </Tap>
    );
  };
  return (
    <View accessibilityLabel={label} style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
      {all && pick("", "All")}
      {bots.map((bot) => pick(bot.id, bot.name, <BotAvatar bot={bot} size={28} badge={false} still />))}
    </View>
  );
}

export function useDotColor() {
  const { colors } = useTheme();
  return (tone: RunTone) => ({ working: colors.info, ok: colors.success, quiet: colors.faint, warning: colors.warning, failed: colors.danger })[tone];
}
export function ResultDot({ tone }: { tone: RunTone }) {
  return <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: useDotColor()(tone) }} />;
}
export function useHairline() {
  const { colors } = useTheme();
  return { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.lineStrong } as const;
}
