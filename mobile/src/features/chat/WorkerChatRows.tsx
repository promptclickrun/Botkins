// The rows of a worker's own chat (WorkerThread.tsx; "worker-message-v1"), drawn as the parent
// chat draws them: a message with its speaker, the person's bubble, a stretch of work folded into
// the chat's own line (FoldRow.tsx's trail, by the Work in chat setting), Ripple beside the action
// under way, and the message box that steers a subagent or continues it.
import { ArrowUp, ChevronDown, ChevronRight, Clock, CornerUpRight } from "lucide-react-native";
import { type ReactNode, useMemo, useState } from "react";
import { MessageEditor } from "./MessageEditor";
import { StyleSheet, View } from "react-native";
import { type StoreApi } from "zustand";
import type { Step } from "@/link/types";
import { useChatPrefs } from "@/state/chatPrefs";
import { Glass, Label, Markdown, space, T, Tap, useTheme } from "@/ui";
import { workLine } from "../../../../desktop/src/shared/workStory";
import { activeThoughtHeadline, storySteps } from "./activityStory";
import { workWidth } from "./bits";
import { previewWords, workerComposerWords, type ChildWorkRow, type ChildWorkStepView, type WorkerChatItem } from "./childWork";
import { Shimmer } from "@/ui/Shimmer";
import { ChatMotion } from "@/ui/chatMotion";
import { type FoldEntry, foldStory, WORK_LINE } from "./fold";
import { flipFold, TrailList, useFoldOpen } from "./FoldRow";
import { LiveThought } from "./LiveThought";
import { Ripple } from "./Ripple";

type Work = Extract<WorkerChatItem, { kind: "work" }>;

export function toStep(step: ChildWorkStepView): Step {
  return {
    id: step.id,
    name: step.name ?? step.label,
    ...(step.source && { source: step.source }),
    label: step.label,
    status: (step.status as Step["status"]) ?? "Done",
    started: step.started ?? 0,
    ...(step.finished && { finished: step.finished }),
    ...(step.more && { more: true }),
  };
}

/** A message with its speaker above it: the task the parent gave, or what the worker said. */
export function WorkerSaid({ speaker, mark, text }: { speaker: string; mark?: ReactNode; text: string }) {
  return (
    <View style={{ gap: space.xs }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
        {mark}
        <Label>{speaker}</Label>
      </View>
      <Markdown text={text} />
    </View>
  );
}

/** What a person wrote to the worker: their bubble at the right, as in a chat. */
export function WorkerPerson({ text, note }: { text: string; note?: string }) {
  const { colors } = useTheme();
  const markdown = useChatPrefs(p => p.markdown);
  return (
    <View style={{ alignItems: "flex-end", gap: 4, paddingLeft: "16%" }} accessible accessibilityLabel={(note ? note + ". " : "") + text}>
      <View style={{ backgroundColor: colors.bubble, borderRadius: 20, borderBottomRightRadius: 6, paddingHorizontal: 15, paddingVertical: 10 }}>
        <Markdown text={text} user plain={!markdown} color={colors.onBubble} />
      </View>
      {!!note && (
        <T variant="caption" color="muted">
          {note}
        </T>
      )}
    </View>
  );
}

/** A message that waits for the worker's turn to end. */
export function WorkerQueued({ text, by }: { text: string; by?: string }) {
  const { colors } = useTheme();
  return (
    <View style={{ flexDirection: "row", alignItems: "flex-start", gap: space.sm }} accessible accessibilityLabel={"Queued" + (by ? " by " + by : "") + ": " + text}>
      <Clock size={14} color={colors.muted} strokeWidth={2.2} style={{ marginTop: 3 }} />
      <View style={{ flex: 1, gap: 2 }}>
        <T variant="caption" color="muted">
          {by ? "Queued · " + by : "Queued"}
        </T>
        <T variant="callout" color="ink2">
          {text}
        </T>
      </View>
    </View>
  );
}

/** The story of a stretch: its thoughts, its steps and where the person steered, by time. */
function stretchEntries(item: Work, show: { thinking: boolean; tools: boolean }, without?: string): { entries: FoldEntry[]; steps: Step[] } {
  const steps = show.tools ? storySteps(item.steps.map(toStep)).filter((step) => step.id !== without) : [];
  const timed: { at: number; order: number; entry: FoldEntry }[] = [];
  if (show.thinking) for (const thought of item.thoughts) if (/\S/.test(thought.text)) timed.push({ at: thought.started, order: 0, entry: { kind: "thought", key: "r" + thought.id, text: thought.text.trim() } });
  for (const steer of item.steers) timed.push({ at: steer.at, order: 1, entry: { kind: "person", key: "p" + steer.key, text: steer.text } });
  for (const step of steps) timed.push({ at: step.started, order: 2, entry: { kind: "step", key: "s" + step.id, step } });
  timed.sort((a, b) => a.at - b.at || a.order - b.order);
  return { entries: timed.map((one) => one.entry), steps };
}

/** A finished stretch of the worker's work: the chat's quiet line, and its story when opened. */
export function WorkerWork({ row, item }: { row: ChildWorkRow; item: Work }) {
  const { colors } = useTheme();
  const work = useChatPrefs((prefs) => prefs.work);
  const thinking = useChatPrefs((prefs) => prefs.showThinking);
  const tools = useChatPrefs((prefs) => prefs.tools);
  const key = "worker:" + row.id + ":" + item.key;
  const open = useFoldOpen(key, work === "full");
  const { entries, steps } = useMemo(() => stretchEntries(item, { thinking, tools }), [item, thinking, tools]);
  const lines = useMemo(() => (open ? foldStory(entries) : []), [open, entries]);
  const byId = useMemo(() => new Map(steps.map((step) => [step.id, step])), [steps]);
  if (work === "off" || !entries.some((entry) => entry.kind !== "person")) return null;
  const times = [...item.steps.map((step) => step.started), ...item.thoughts.map((thought) => thought.started)].filter((at): at is number => !!at);
  const ends = [...item.steps.map((step) => step.finished), ...item.thoughts.map((thought) => thought.finished)].filter((at): at is number => !!at);
  const took = times.length && ends.length ? Math.max(...ends) - Math.min(...times) : undefined;
  const said = workLine({ took, steps: steps.length, failed: steps.filter((step) => step.status === "Failed").length, onlyThinking: !steps.length });
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <View style={workWidth}>
      <Tap
        onPress={() => flipFold(key, open)}
        feel="select"
        sink={0.99}
        accessibilityRole="button"
        accessibilityLabel={said.spoken.replace(/^Worked /, "Worked for ")}
        accessibilityHint={open ? "Hides the work" : "Shows the work"}
        accessibilityState={{ expanded: open }}
        style={{ alignSelf: "flex-start", minHeight: WORK_LINE, flexDirection: "row", alignItems: "center", gap: 5 }}
      >
        <T variant="subhead" color="muted" numberOfLines={1} style={{ flexShrink: 1, fontSize: 15, lineHeight: 20, fontVariant: ["tabular-nums"] }}>
          {said.lead.replace(/^Worked /, "Worked for ") || said.count || "Show work"}
          {!!said.failed && (
            <T variant="subhead" color="danger" style={{ fontSize: 15, lineHeight: 20 }}>
              {" · " + said.failed}
            </T>
          )}
        </T>
        <Chevron size={14} color={colors.muted} strokeWidth={2.4} />
      </Tap>
      {open && <TrailList chatId={row.chatId} runId={row.runId} lines={lines} steps={byId} rows={[]} />}
    </View>
  );
}

/** The worker's turn under way: its newest thought, then Ripple beside what it does now. A tap opens the turn's work above the dots. */
export function WorkerLive({ row, item, inView }: { row: ChildWorkRow; item: Work; inView: StoreApi<boolean> }) {
  const { colors } = useTheme();
  const thinking = useChatPrefs((prefs) => prefs.showThinking);
  const tools = useChatPrefs((prefs) => prefs.tools);
  const work = useChatPrefs(prefs => prefs.work);
  const key = (work === "full" ? "worker-live-full:" : "worker-live:") + row.id + ":" + item.key;
  const open = useFoldOpen(key, work === "full") && tools && work !== "off";
  const current = item.steps.findLast((step) => step.status === "Running");
  const { entries, steps } = useMemo(() => stretchEntries(item, { thinking: false, tools }, current?.id), [item, tools, current?.id]);
  const lines = useMemo(() => (open ? foldStory(entries) : []), [open, entries]);
  const byId = useMemo(() => new Map(steps.map((step) => [step.id, step])), [steps]);
  const thought = work !== "off" && thinking ? activeThoughtHeadline(item.thoughts.filter((entry) => !entry.finished)) : "";
  const waiting = row.status === "waiting";
  const action = previewWords(row);
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <ChatMotion active={!waiting} inView={inView}>
      <View style={{ gap: space.sm }}>
      {!!thought && <LiveThought text={thought} active={!waiting} />}
      {open && steps.length > 0 && <TrailList chatId={row.chatId} runId={row.runId} lines={lines} steps={byId} rows={[]} />}
      <View style={{ flexDirection: "row", alignItems: "center", gap: 11 }}>
        <Ripple />
        {work !== "off" && <Tap
          onPress={() => flipFold(key, open)}
          disabled={!tools || !steps.length}
          feel="select"
          sink={0.99}
          accessibilityRole="button"
          accessibilityLabel={action}
          accessibilityHint={open ? "Hides the work" : "Shows the work"}
          accessibilityState={{ expanded: open }}
          accessibilityLiveRegion="polite"
          style={{ flexShrink: 1, minHeight: WORK_LINE, flexDirection: "row", alignItems: "center", gap: 6 }}
        >
          <Shimmer on={!waiting} style={{ flexShrink: 1 }} lit={<T variant="subhead" color="ink" numberOfLines={1}>{action}</T>}>
            <T variant="subhead" color={waiting ? "warning" : "ink2"} numberOfLines={1}>{action}</T>
          </Shimmer>
          {tools && steps.length > 0 && <Chevron size={14} color={colors.muted} strokeWidth={2.4} />}
        </Tap>}
      </View>
      </View>
    </ChatMotion>
  );
}

/** What the person was writing to each worker, kept while the app is open: leaving its chat and coming back loses nothing. */
const drafts = new Map<string, string>();

/** The message box of a worker's chat. A message steers it while it works and continues it after. Resolves to whether it went. */
export function WorkerMessageBox({ row, working, send }: { row: ChildWorkRow; working: boolean; send: (text: string) => Promise<boolean> }) {
  const { colors, dark, type } = useTheme();
  const [text, setText] = useState(() => drafts.get(row.id) ?? "");
  const [sending, setSending] = useState(false);
  const change = (next: string) => {
    if (next) drafts.set(row.id, next);
    else drafts.delete(row.id);
    setText(next);
  };
  const ready = !!text.trim() && !sending;
  const submit = async () => {
    if (!ready) return;
    setSending(true);
    const went = await send(text);
    setSending(false);
    if (went && drafts.get(row.id) === text) change("");
  };
  const Icon = working ? CornerUpRight : ArrowUp;
  return (
    <Glass style={{ borderRadius: 27, flexDirection: "row", alignItems: "flex-end", paddingLeft: space.lg, paddingRight: 6, paddingVertical: 6, gap: space.sm }}>
      <View style={{ flex: 1 }}><MessageEditor
        testID="worker-message"
        value={text}
        onChangeText={change}
        placeholder={workerComposerWords(row)}
        placeholderTextColor={colors.faint}
        keyboardAppearance={dark ? "dark" : "light"}
        selectionColor={colors.accent}
        multiline
        maxFontSizeMultiplier={1.3}
        accessibilityLabel={workerComposerWords(row)}
        style={[type.callout, { color: colors.ink, maxHeight: 132, minHeight: 32, paddingTop: 6, paddingBottom: 6 }]}
      /></View>
      <Tap
        onPress={() => void submit()}
        disabled={!ready}
        feel="select"
        hitSlop={8}
        accessibilityRole="button"
        accessibilityLabel={working ? "Guide reply" : "Send message"}
        accessibilityState={{ disabled: !ready, busy: sending }}
        style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}
      >
        <View style={{ width: 30, height: 30, borderRadius: 15, alignItems: "center", justifyContent: "center", backgroundColor: ready ? colors.primary : colors.sunken, borderWidth: ready ? 0 : StyleSheet.hairlineWidth, borderColor: colors.line }}>
          <Icon size={16} color={ready ? colors.onPrimary : sending ? colors.faint : colors.ink} strokeWidth={2.6} />
        </View>
      </Tap>
    </Glass>
  );
}
