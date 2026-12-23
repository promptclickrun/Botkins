// One flow: when it starts, who does it, where its result goes, who hears about it, and every run.
// The routes `/routine/[id]` and `/workflow/[id]`, so a link made before Flows opens the same item.
import { router, useLocalSearchParams } from "expo-router";
import { CalendarClock, CircleAlert, Copy, MessageCircle, Pause, Pencil, Play, Trash2, Zap } from "lucide-react-native";
import { type ReactNode, useMemo, useState } from "react";
import { Alert, View } from "react-native";
import { openChat } from "@/features/chat/navigate";
import { FacePage, leaveFacePage } from "@/features/face/FacePage";
import { useFaceType } from "@/features/face/tokens";
import { describeChoice } from "@/features/models/shared";
import { buildNotifyTargetView, routineNotifyBadge } from "@/features/work/notifyTargets";
import { RoutineRunsTab } from "@/features/work/RoutineRuns";
import { ROUTINE_RUNS_CAP } from "@/features/work/runsModel";
import type { Workflow } from "@/link/types";
import { useBots, usePart, useReady, useSettings, useWorkflowRuns, useWorkflows } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { routineDefault } from "@/state/models";
import { can } from "@/state/team";
import { past, upcoming } from "@/state/time";
import { BotAvatar, Loading, radius, space, T, Tap, useTheme } from "@/ui";
import { changeFlowMessage, findFlow, type Flow, nextWords, runOutcome, triggerLine, workflowAlerts } from "../../../../desktop/src/shared/flows";
import { OUTCOMES } from "../../../../desktop/src/shared/routineRuns";
import { AskBot } from "./AskBot";
import { BotPicker, deleteFlow, flowCan, Heading, Pill, ResultDot, runFlow, toggleFlow, useFlowColors, useFlowHost, useFlows, useHairline } from "./flowKit";
import { RunsView } from "./Runs";

export function FlowDetail({ id }: { id: string }) {
  const flow = findFlow(useFlows(), id);
  const ready = useReady();
  const { runId } = useLocalSearchParams<{ runId?: string }>();
  if (!flow) return <FacePage title={ready ? "This flow isn’t here" : "Flow"}>{ready ? <T color="muted">It was deleted, or your role can’t see it.</T> : <Loading />}</FacePage>;
  return <Detail key={flow.key} flow={flow} runId={runId} />;
}

function Detail({ flow, runId }: { flow: Flow; runId?: string }) {
  const { colors } = useTheme();
  const type = useFaceType();
  const bots = useBots();
  const chats = usePart("chats");
  const allRuns = usePart("runs");
  const phones = usePart("phones");
  const workflows = useWorkflows();
  const workflowRuns = useWorkflowRuns(flow.id);
  const settings = useSettings();
  const host = useFlowHost(flow);
  const { meta, team, online } = host;
  const [busy, setBusy] = useState(false);
  const [copyTo, setCopyTo] = useState<string | null>(null);
  const bot = bots.find((b) => b.id === flow.botIds[0]);
  const { accent, solid, on } = useFlowColors(bot);
  const others = flow.botIds.slice(1).map((b) => bots.find((x) => x.id === b)?.name).filter(Boolean);
  const chat = flow.chatId ? chats?.find((c) => c.id === flow.chatId) : undefined;
  const entry = chat?.schedules?.find((s) => s.id === flow.scheduleId);
  const workflow = flow.kind === "workflow" ? workflows.find((w) => w.id === flow.id) : undefined;
  const targets = useMemo(() => buildNotifyTargetView({ meta, team, phones, settings, botId: chat?.botId ?? null }), [meta, team, phones, settings, chat?.botId]);
  const allow = (action: "use" | "manage" | "delete" | "create") => online && flowCan(host, flow, action);
  const act = async (work: () => Promise<unknown>, done?: string) => {
    setBusy(true);
    const ok = await attempt(work().then(() => true), done);
    setBusy(false);
    return ok;
  };
  const running = flow.status === "running";
  const editable = flow.kind === "workflow" || (flow.kind === "routine" && !flow.managed && !entry?.scriptInput);
  const copies = flow.kind === "routine" && editable && allow("create") ? bots.filter((b) => b.id !== bot?.id && !b.hidden) : [];
  const alerts = flow.kind === "routine" && entry
    ? [routineNotifyBadge(entry, targets) ?? "Alerts everyone", entry.notifyChannels?.length ? entry.notifyChannels.length + (entry.notifyChannels.length === 1 ? " channel" : " channels") : null].filter(Boolean).join(", ")
    : workflow ? workflowAlerts(workflow) : flow.kind === "panel" ? "Quiet" : "When the reply arrives";
  const remove = () => Alert.alert("Delete " + flow.name + "?",
    flow.kind === "routine" ? "It stops, and its chat and runs go with it. You can’t undo this."
      : flow.kind === "workflow" ? "It stops, and its steps and run history go with it. You can’t undo this."
      : flow.kind === "panel" ? "The panel stays and stops refreshing on its own." : "It stops. The chat stays as it is.", [
      { text: "Cancel", style: "cancel" },
      { text: "Delete", style: "destructive", onPress: () => void act(() => deleteFlow(flow), "Flow deleted").then((ok) => { if (ok) leaveFacePage(); }) },
    ]);
  const runs = flow.kind === "routine" ? (allRuns ?? []).filter((r) => r.chatId === flow.id) : [];
  const history = workflow ? (
    <Section title={flow.status === "needs-you" ? "Waiting for you" : "Runs"}>
      <RunsView inline workflow={workflow} runs={workflowRuns} nodes={workflow.nodes} runId={runId} isOwner={meta?.you?.kind !== "member"}
        canUse={allow("use")} canManage={allow("manage")} canApprove={online && can(host, "workflows", "approve")} />
    </Section>
  ) : flow.kind === "routine" ? (
    <Section title="Runs">
      {meta?.capabilities?.includes(ROUTINE_RUNS_CAP) ? <RoutineRunsTab chatId={flow.id} />
        : runs.length ? runs.slice(0, 30).map((r) => <Line key={r.id} title={OUTCOMES[runOutcome(r)].label} note={past(r.time)} onPress={() => openChat(flow.id)} />)
        : <T color="muted">No runs yet.</T>}
    </Section>
  ) : null;

  return (
    <FacePage title={flow.name} accent={accent}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.md }}>
        {bot && <BotAvatar bot={bot} size={60} state={running ? "working" : undefined} badge={false} />}
        <View style={{ flex: 1, minWidth: 0 }}>
          <T style={[type.title, { fontSize: 19, lineHeight: 24, letterSpacing: -0.2 }]}>{triggerLine(flow)}</T>
          <T variant="subhead" color="muted">{[bot && bot.name + (others.length ? " with " + others.join(", ") : ""), flow.statusLabel].filter(Boolean).join(" · ")}</T>
        </View>
      </View>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
        {flow.kind !== "schedule" && allow("use") && <Pill title={running ? "Running" : "Run now"} icon={Zap} solid={solid} on={on} disabled={busy || running} onPress={() => void act(() => runFlow(flow), "Running now")} />}
        {flow.status !== "finished" && allow("manage") && <Pill title={flow.enabled ? "Pause" : "Resume"} icon={flow.enabled ? Pause : Play} disabled={busy} onPress={() => void act(() => toggleFlow(flow))} />}
        {editable && allow("manage") && <Pill title={workflow ? "Edit steps" : "Edit"} icon={Pencil} onPress={() => router.push({ pathname: workflow ? "/workflow/edit" : "/routine/edit", params: { id: flow.id } })} />}
      </View>
      {flow.status === "attention" && (
        <View accessibilityRole="alert" style={{ flexDirection: "row", gap: space.sm, padding: space.md, borderRadius: radius.lg, backgroundColor: colors.ink }}>
          <CircleAlert size={20} color={colors.canvas} />
          <T variant="subhead" color={colors.canvas} style={{ flex: 1 }}>{flow.statusLabel + ". Install it again in Settings, under GitHub."}</T>
        </View>
      )}
      {flow.status === "needs-you" && history}

      <View>
        {flow.starts.length > 1 && <Fact name="Starts">{flow.starts.join("\n")}</Fact>}
        <Fact name="Next">{nextWords(flow, upcoming)}</Fact>
        {!!flow.timezone && <Fact name="Time zone">{flow.timezone.replaceAll("_", " ")}</Fact>}
        <Fact name="Result goes to">{flow.result}</Fact>
        <Fact name="Notifications">{alerts}</Fact>
        <Fact name="Last result" dot={flow.last && <ResultDot tone={flow.last.tone} />}>{flow.last ? flow.last.label + " · " + past(flow.last.at) : "No runs yet"}</Fact>
        {flow.kind === "routine" && !!chat && (!entry?.script || entry.followUp) && <Fact name="Model">{describeChoice(chat.model ?? routineDefault(settings, bot), undefined).label}</Fact>}
        {entry?.deleteAfterRun && <Fact name="After it runs">Deletes itself</Fact>}
        {entry?.lightContext && <Fact name="Context">Light, without the bot’s memory</Fact>}
      </View>
      {flow.managed && bot && <Line title={"Change it on " + bot.name + "’s page"} note={"Botkins keeps this one so " + bot.name + " can look out for you."} onPress={() => router.push({ pathname: "/bot/[id]", params: { id: bot.id } })} />}

      {workflow && <Steps workflow={workflow} name={(botId) => bots.find((b) => b.id === botId)?.name} />}
      {!!entry?.script && (
        <Section title="Script">
          {entry.scriptInput && <T variant="footnote" color="muted">{"Botkins sends the response to this script, not the saved API key. To change it, ask " + (bot?.name ?? "the bot") + " in a private chat."}</T>}
          <View style={{ padding: space.md, borderRadius: radius.lg, backgroundColor: colors.sunken }}>
            <T variant="mono" selectable>{(entry.scriptInput ? "GET " + entry.scriptInput.url + "\n" + (entry.scriptInput.header ?? "Authorization: Bearer") + "\n\n" : "") + entry.script}</T>
          </View>
        </Section>
      )}
      {flow.kind === "routine" && !!entry?.prompt && (!entry.script || entry.followUp) && <Section title={entry.script ? "Then" : "What it does"}><T selectable>{entry.prompt}</T></Section>}
      {flow.status !== "needs-you" && history}

      {editable && bot && allow("manage") && can(host, "agents", "chat") && (
        <Section title="Change it by asking">
          <AskBot bot={bot} placeholder={"Tell " + bot.name + " what to change"} message={(text) => changeFlowMessage(flow, text)} />
        </Section>
      )}
      <View>
        {flow.kind === "panel" && <Line icon={CalendarClock} title="Open the panel" onPress={() => router.push("/today")} />}
        {!!chat && <Line icon={MessageCircle} title="Open chat" onPress={() => openChat(chat.id)} />}
        {copies.length > 0 && <Line icon={Copy} title="Copy to another bot" onPress={() => setCopyTo(copyTo === null ? copies[0]!.id : null)} />}
        {copyTo !== null && (
          <View style={{ alignItems: "flex-start", gap: space.md, paddingBottom: space.lg }}>
            <BotPicker bots={copies} value={copyTo} onChange={setCopyTo} label="Copy to" />
            <Pill title="Copy" solid={solid} on={on} disabled={busy} onPress={() => void act(() => api.duplicateRoutine(flow.id, copyTo), "Copied").then((ok) => { if (ok) setCopyTo(null); })} />
          </View>
        )}
        {allow("delete") && <Line icon={Trash2} title="Delete flow" danger disabled={busy || running} onPress={remove} />}
      </View>
    </FacePage>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return <View style={{ gap: space.md }}><Heading>{title}</Heading>{children}</View>;
}

function Fact({ name, dot, children }: { name: string; dot?: ReactNode; children: string }) {
  const line = useHairline();
  return (
    <View accessible accessibilityLabel={name + ": " + children} style={[line, { flexDirection: "row", flexWrap: "wrap", justifyContent: "space-between", columnGap: space.lg, paddingVertical: space.md }]}>
      <T variant="subhead" color="muted">{name}</T>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 1 }}>{dot}<T variant="subhead" weight="600" style={{ flexShrink: 1 }}>{children}</T></View>
    </View>
  );
}

function Line({ icon: Icon, title, note, danger, disabled, onPress }: { icon?: typeof Copy; title: string; note?: string; danger?: boolean; disabled?: boolean; onPress: () => void }) {
  const { colors } = useTheme();
  const line = useHairline();
  return (
    <Tap onPress={onPress} disabled={disabled} accessibilityRole="button" accessibilityLabel={[title, note].filter(Boolean).join(". ")}
      style={[line, { minHeight: 56, flexDirection: "row", alignItems: "center", gap: space.md, paddingVertical: space.sm, opacity: disabled ? 0.5 : 1 }]}>
      {Icon && <Icon size={20} color={danger ? colors.danger : colors.ink} />}
      <View style={{ flex: 1 }}>
        <T weight="600" color={danger ? "danger" : "ink"}>{title}</T>
        {!!note && <T variant="footnote" color="muted">{note}</T>}
      </View>
    </Tap>
  );
}

const STEP_WORDS: Record<string, string> = { agent: "Ask a bot", model: "Ask a model", condition: "Check a condition", approval: "Wait for approval", output: "Send a result" };
function Steps({ workflow, name }: { workflow: Workflow; name: (botId?: string) => string | undefined }) {
  const line = useHairline();
  return (
    <Section title="What it does">
      {!!workflow.description && <T>{workflow.description}</T>}
      <View>
        {workflow.nodes.filter((n) => n.kind !== "trigger").map((node, i) => (
          <View key={node.id} style={[line, { flexDirection: "row", gap: space.md, paddingVertical: space.md }]}>
            <T color="muted" style={{ minWidth: 18 }}>{String(i + 1)}</T>
            <View style={{ flex: 1 }}>
              <T weight="600">{node.label}</T>
              <T variant="footnote" color="muted">{node.kind === "agent" && name(node.config?.botId) ? "Ask " + name(node.config?.botId) : STEP_WORDS[node.kind]}</T>
            </View>
          </View>
        ))}
      </View>
    </Section>
  );
}
