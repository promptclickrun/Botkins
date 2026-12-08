// The island (islandModel.ts has the rules and the words; the owner-approved redesign of 2026-12-07,
// mocks/tool-folder/video-match.html). A turn's work under its newest text, in one of two looks:
// - collapsed, the chip (IslandChip.tsx): the step the bot is on, "<Bot> needs you", or once the turn
//   ends "✓ Worked 42s · 9 steps";
// - expanded, the card: the bot's face, name and model, the run's cost when its usage has one, a status
//   badge (Running, Needs you, Finished) and a collapse button; the step it is on now in a gray well
//   with its clock (amber, and what it waits for, while the person is needed; "Finished in 40s" and the
//   receipt once it ends); a progress bar with one segment per step sized by its time; the newest 3
//   finished steps, each opening a floating inspector over the list (Started, Took, Share, State and
//   the step's detail, read only once opened); and a footer with the count and "Log", the turn's full
//   activity. While the person is needed the footer offers Decline and Allow for a plain approval, else
//   "Go to request". Cancel shows only where the message box's Stop already is: never Pause.
// It starts expanded when Steps or Thinking is Open (islandExpandedByDefault), collapsed otherwise; a
// tap flips it for that turn (useOpenIslands). The same choice carries from the live island to the
// finished receipt under the answer (Messages.tsx ReplyFooter draws that one).
//
// Battery: the only timer is the shared 1-second clock (useElapsedClock), and only while the island is
// in view, the chat on screen, the app in front and the turn not waiting. The spinner and the shimmer
// step on the native driver and stop with useMotion. Everything else moves once, by transform and
// opacity, on the UI thread, and follows the phone's Reduce Motion.
import { router } from "expo-router";
import { ArrowUpRight, ChevronsDownUp, Clock, Hand, X } from "lucide-react-native";
import { memo, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { ScrollView, StyleSheet, View } from "react-native";
import Animated, { Easing, FadeIn, ReduceMotion } from "react-native-reanimated";
import { create } from "zustand";
import type { AgentRequest, Bot, Run, Step } from "@/link/types";
import { useChatPrefs } from "@/state/chatPrefs";
import { useCan } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { useApp } from "@/state/store";
import { BotAvatar, haptic, T, Tap, tint, useTheme } from "@/ui";
import { Shimmer } from "@/ui/Shimmer";
import { filterRunForWorkerLedger } from "./childWork";
import { usd } from "./costMeter";
import { spentTime } from "./fold";
import type { FoldHold } from "./FoldRow";
import { type ChipState, IslandChip } from "./IslandChip";
import { type IslandEnding, islandClock, islandExpandedByDefault, islandStatus, type IslandStatus, outcomeFirst, islandLabel, islandOpen, islandSteps, progressSegments, recentSteps, type Segment, stepFacts, thinkingHeading, tookText, turnElapsed } from "./islandModel";
import { looksDangerous } from "./request/logic";
import { focusRequest } from "./request/focus";
import { StepDetailBody } from "./RunActivity";
import type { Item } from "./turn";
import { stepLabel } from "./turn";
import { useElapsedClock } from "./useElapsedClock";
import { useChatWorkers } from "./workers";
import { stepIcon } from "./WorkRows";

const RADIUS = 16;
const PAD = 14;
const STEP_ROW_HEIGHT = 36;
const ease = Easing.bezier(0.22, 1, 0.36, 1);
const grow = FadeIn.duration(260).easing(ease).reduceMotion(ReduceMotion.System);

/**
 * What a person chose for each turn's island, by chat and turn: true open, false closed. Missing: the
 * default (islandExpandedByDefault). The live island and the receipt it becomes share the key.
 */
export const useOpenIslands = create<Record<string, boolean>>(() => ({}));
export const islandKey = (chatId: string, runId: string) => chatId + ":" + runId;
/** The finished receipt's own key: a tap that opened the live card must not hold the receipt open. */
export const receiptKey = (chatId: string, runId: string) => chatId + ":" + runId + ":done";
/** Flip a turn's island from what it shows now (`open`). */
export function flipIsland(key: string, open: boolean) {
  useOpenIslands.setState({ [key]: !open });
}
/** Whether a turn's island is open: the person's choice for it, else the default for these settings. */
export function useIslandOpen(key: string, failed: boolean, done = false): boolean {
  // A finished turn folds to its one-row chip whatever Steps and Thinking say; only a tap on the receipt opens it.
  const byDefault = useChatPrefs((prefs) => !done && islandExpandedByDefault({ steps: prefs.steps, thinking: prefs.thinking, failed }));
  const chosen = useOpenIslands((state) => state[key]);
  return islandOpen(chosen, byDefault);
}

const openActivity = (chatId: string, runId: string, stepId?: string) => router.push({ pathname: "/chat/activity", params: stepId ? { chatId, runId, stepId } : { chatId, runId } });

/** islandStatus's key: running, waiting on the person, finished, or ended without finishing (amber stopped, red failed). */
type Phase = IslandStatus["key"];
const ended = (phase: Phase) => phase === "done" || phase === "stopped" || phase === "failed";

/**
 * The time for a turn's clock: the shared 1-second tick while `on`, held where it was while the turn
 * waits on the person. Only the small parts that show time read it, so a tick redraws them alone.
 */
function useIslandNow(on: boolean, waiting: boolean, finished?: number): number {
  const ticking = useElapsedClock(on && !waiting && finished === undefined);
  const [pausedAt, setPausedAt] = useState<number>();
  useEffect(() => {
    if (waiting && pausedAt === undefined) setPausedAt(ticking);
    if (!waiting && pausedAt !== undefined) setPausedAt(undefined);
  }, [waiting, pausedAt, ticking]);
  return finished ?? (waiting ? (pausedAt ?? ticking) : ticking);
}

/** The turn's clock, "0:07", from the run's own start. */
function TurnClock({ run, on, waiting, color = "muted" }: { run: Pick<Run, "time" | "finished">; on: boolean; waiting: boolean; color?: string }) {
  const now = useIslandNow(on, waiting, run.finished);
  return (
    <T variant="footnote" color={color} style={{ fontVariant: ["tabular-nums"], lineHeight: 20 }}>
      {islandClock(turnElapsed(run, now))}
    </T>
  );
}

/** The run's cost so far, when its usage has a price: "$0.043". */
function costOf(run: Run): string | undefined {
  const value = run.usage?.priced === false ? undefined : (run.usage?.apiCost ?? run.usage?.cost);
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? usd(value) : undefined;
}

function StatusBadge({ phase, label }: { phase: Phase; label: string }) {
  const { colors, dark } = useTheme();
  const fg = phase === "wait" || phase === "stopped" ? colors.warning : phase === "failed" ? colors.danger : phase === "done" ? colors.success : colors.accent;
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 5, paddingHorizontal: 8, height: 22, borderRadius: 6, backgroundColor: tint(fg, dark ? 0.16 : 0.12) }}>
      <View style={{ width: 6, height: 6, borderRadius: 2, backgroundColor: fg }} />
      <T variant="caption" color={fg}>
        {label}
      </T>
    </View>
  );
}

/** A step's icon in a small tile. */
function StepGlyph({ step, color, size = 14 }: { step: Pick<Step, "name" | "source">; color: string; size?: number }) {
  const Icon = stepIcon(step);
  return (
    <View style={{ width: 16, alignItems: "center" }}>
      <Icon size={size} color={color} strokeWidth={2} />
    </View>
  );
}

const SEGMENT_TONE = (colors: ReturnType<typeof useTheme>["colors"], dark: boolean): Record<Segment["tone"], string> => ({
  current: tint(colors.accent, dark ? 0.45 : 0.3),
  waiting: tint(colors.warning, dark ? 0.6 : 0.55),
  done: tint(colors.ink, dark ? 0.4 : 0.3),
  failed: tint(colors.danger, 0.55),
  finished: tint(colors.success, dark ? 0.35 : 0.25),
});

/** One segment per step, each as wide as its time. The running one grows with the clock, so only the bar redraws on a tick. */
function Progress({ steps, waitingStepId, finished, ended: stoppedEarly, on, run }: { steps: Step[]; waitingStepId?: string; finished: boolean; ended: boolean; on: boolean; run: Pick<Run, "time" | "finished"> }) {
  const { colors, dark } = useTheme();
  const over = finished || stoppedEarly;
  const running = !over && steps.some((step) => step.status === "Running");
  const now = useIslandNow(on && running, !!waitingStepId, over ? (run.finished ?? run.time) : undefined);
  const segments = useMemo(() => progressSegments(steps, { now, waitingStepId, finished, ended: stoppedEarly }), [steps, now, waitingStepId, finished, stoppedEarly]);
  if (!segments.length) return null;
  const tones = SEGMENT_TONE(colors, dark);
  return (
    <View accessible={false} importantForAccessibility="no-hide-descendants" style={{ flexDirection: "row", gap: 3, height: 4, marginTop: 12, marginBottom: 8, marginHorizontal: 2 }}>
      {segments.map((segment) => (
        <View key={segment.key} style={{ flexGrow: segment.grow, flexBasis: 0, borderRadius: 3, backgroundColor: tones[segment.tone] }} />
      ))}
    </View>
  );
}

/** The "Now" row: the step it is on with the shimmer and the clock; amber with what it waits for; or how the turn finished. */
function NowRow({ phase, step, label, clock, inView, finishedLine }: { phase: Phase; step?: Step; label: string; clock: ReactNode; inView: boolean; finishedLine?: string }) {
  const { colors, dark } = useTheme();
  const bg = phase === "wait" ? (dark ? tint(colors.warning, 0.14) : colors.warningSoft) : colors.sunken;
  const words = (tone: string) => (
    <T variant="subhead" weight="500" color={tone} numberOfLines={1}>
      {label}
    </T>
  );
  return (
    <View accessible accessibilityLabel={(ended(phase) ? "" : phase === "wait" ? "Waiting for you: " : "Now: ") + label + (finishedLine ? ", " + finishedLine : "")} style={{ marginTop: 10, minHeight: 40, flexDirection: "row", alignItems: "center", gap: 8, paddingLeft: 8, paddingRight: 10, borderRadius: 10, backgroundColor: bg }}>
      {phase === "wait" ? <Hand size={14} color={colors.warning} strokeWidth={2.2} /> : phase === "run" && step ? <StepGlyph step={step} color={colors.ink} /> : null}
      <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 8 }}>
        {phase === "run" ? (
          <View style={{ flexShrink: 1, minWidth: 0 }}>
            <Shimmer on={inView} lit={words("ink")}>
              {words("muted")}
            </Shimmer>
          </View>
        ) : (
          <T variant="subhead" weight="600" color={phase === "wait" || phase === "stopped" ? "warning" : phase === "failed" ? "danger" : "ink"} numberOfLines={1} style={{ flexShrink: 0, maxWidth: "70%" }}>
            {label}
          </T>
        )}
        {!!finishedLine && (
          <T variant="subhead" color="muted" numberOfLines={1} style={{ flexShrink: 1 }}>
            {finishedLine}
          </T>
        )}
      </View>
      {!ended(phase) && (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
          <Clock size={12} color={colors.muted} strokeWidth={2.2} />
          {clock}
        </View>
      )}
    </View>
  );
}

/** The inspector: one step's facts and its detail, covering the card it came from so it never hangs below
 * the chat's end. The X stays put while the detail scrolls. Its detail mounts only here. */
function Inspector({ chatId, run, step, live, onClose, helperName }: { chatId: string; run: Run; step: Step; live: boolean; onClose: () => void; helperName?: string }) {
  const { colors, dark } = useTheme();
  const now = useIslandNow(live, false, run.finished);
  const facts = stepFacts(step, { start: run.time, total: turnElapsed(run, now) });
  const runId = run.id;
  const cells: [string, string][] = [["Started", facts.started], ["Took", facts.took], ["Share", facts.share], ["State", facts.state]];
  const title = (helperName ? helperName + ": " : "") + stepLabel(step);
  return (
    <Animated.View
      entering={FadeIn.duration(220).easing(ease).reduceMotion(ReduceMotion.System)}
      accessibilityViewIsModal
      style={{
        position: "absolute",
        top: 0,
        bottom: 0,
        left: 0,
        right: 0,
        zIndex: 3,
        elevation: 12,
        backgroundColor: colors.raised,
        borderRadius: 14,
        padding: PAD,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: dark ? colors.lineStrong : tint(colors.ink, 0.07),
        ...(!dark && { shadowColor: colors.shadow, shadowOpacity: 0.14, shadowRadius: 14, shadowOffset: { width: 0, height: 8 } }),
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 10 }}>
        <View style={{ width: 28, height: 28, borderRadius: 8, alignItems: "center", justifyContent: "center", borderWidth: StyleSheet.hairlineWidth, borderColor: colors.line }}>
          <StepGlyph step={step} color={colors.ink} />
        </View>
        <View style={{ flex: 1, minWidth: 0 }}>
          <T variant="subhead" weight="600" numberOfLines={2}>
            {title}
          </T>
          <T variant="footnote" color="muted" numberOfLines={1}>
            {step.source || step.name}
          </T>
        </View>
        <Tap onPress={onClose} feel="select" hitSlop={12} accessibilityLabel="Close step details" style={{ padding: 6, margin: -4, borderRadius: 14, backgroundColor: colors.sunken }}>
          <X size={16} color={colors.muted} strokeWidth={2.4} />
        </Tap>
      </View>
      <View style={{ flexDirection: "row", marginTop: 12, marginBottom: 10, borderRadius: 10, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.line }}>
        {cells.map(([name, value], i) => (
          <View key={name} accessible accessibilityLabel={name + ": " + value} style={{ flex: 1, paddingHorizontal: 8, paddingVertical: 6, borderLeftWidth: i ? StyleSheet.hairlineWidth : 0, borderLeftColor: colors.line }}>
            <T variant="caption" weight="400" color="muted">
              {name}
            </T>
            <T variant="footnote" numberOfLines={1} style={{ fontVariant: ["tabular-nums"] }}>
              {value}
            </T>
          </View>
        ))}
      </View>
      <ScrollView nestedScrollEnabled style={{ flex: 1 }} contentContainerStyle={{ gap: 8, paddingBottom: 4 }}>
        <StepDetailBody step={step} chatId={chatId} runId={runId} />
      </ScrollView>
    </Animated.View>
  );
}

/** Decline and Allow for a plain approval this phone can answer in one tap; else nothing (the footer shows "Go to request"). */
function canAnswerInline(request: AgentRequest | undefined): request is AgentRequest {
  return !!request && request.kind === "permission" && !request.review && !request.dispatch && !request.credentialGrant && !request.artifactGrant && !request.nodeJob && !looksDangerous(request);
}

function Footer({ chatId, run, phase, count, total, request, onGoToRequest }: { chatId: string; run: Run; phase: Phase; count: number; total: number; request?: AgentRequest; onGoToRequest: () => void }) {
  const { colors, dark } = useTheme();
  const canChat = useCan("agents", "chat");
  const [busy, setBusy] = useState<string>();
  const answer = async (action: "approve" | "deny") => {
    if (!request || busy) return;
    setBusy(action);
    const done = await attempt(api.respond(request.id, { action }).then(() => true));
    if (done) haptic.success();
    setBusy(undefined);
  };
  const ghost = (label: string, onPress: () => void, hint?: string, icon?: ReactNode) => (
    <Tap key={label} onPress={onPress} feel="select" hitSlop={6} accessibilityLabel={label} accessibilityHint={hint} style={{ flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 8, height: 30, borderRadius: 7 }}>
      {icon}
      <T variant="footnote" weight="500" color="muted">
        {label}
      </T>
    </Tap>
  );
  const inline = phase === "wait" && canChat && canAnswerInline(request);
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 4, marginTop: 6, minHeight: 34 }}>
      {inline ? (
        <>
          {ghost(busy === "deny" ? "Declining…" : "Decline", () => void answer("deny"))}
          <Tap onPress={() => void answer("approve")} feel="select" hitSlop={6} disabled={!!busy} accessibilityLabel="Allow" style={{ paddingHorizontal: 12, height: 30, borderRadius: 7, justifyContent: "center", backgroundColor: dark ? colors.ink : "#111111" }}>
            <T variant="footnote" weight="600" color={dark ? colors.canvas : "#FFFFFF"}>
              {busy === "approve" ? "Allowing…" : "Allow"}
            </T>
          </Tap>
        </>
      ) : phase === "wait" ? (
        ghost("Go to request", onGoToRequest, "Shows the request above the message box")
      ) : phase === "run" && canChat ? (
        // Stop is already the message box's: the card offers the same, nothing more (no Pause).
        ghost("Cancel", () => void attempt(api.stop(chatId)), "Stops this turn", <X size={13} color={colors.muted} strokeWidth={2.2} />)
      ) : null}
      <View style={{ flex: 1 }} />
      <T variant="footnote" color="faint" style={{ fontVariant: ["tabular-nums"], marginRight: 2 }}>
        {count + "/" + total}
      </T>
      {ghost("Log", () => openActivity(chatId, run.id), "Opens this turn's full activity", undefined)}
      <ArrowUpRight size={12} color={colors.muted} strokeWidth={2.2} style={{ marginLeft: -6 }} />
    </View>
  );
}

type CardProps = {
  chatId: string;
  bot?: Bot;
  group: boolean;
  run: Run;
  phase: Phase;
  /** The badge's word: Running, Needs you, Finished, Stopped, Interrupted, Timed out or Failed. */
  status: string;
  steps: Step[];
  inView: boolean;
  label: string;
  request?: AgentRequest;
  receipt?: string;
  onCollapse: () => void;
};

/** The expanded card. */
const IslandCard = memo(function IslandCard({ chatId, bot, group, run, phase, status, steps, inView, label, request, receipt, onCollapse }: CardProps) {
  const { colors, dark } = useTheme();
  const helpers = useMemo(() => new Map(run.agents?.map((agent) => [agent.id, agent.name])), [run.agents]);
  const running = steps.findLast((step) => step.status === "Running");
  const waitingStepId = phase === "wait" ? running?.id : undefined;
  const recent = useMemo(() => recentSteps(steps), [steps]);
  const doneCount = steps.filter((step) => step.status !== "Running").length;
  const [picked, setPicked] = useState<string>();
  const pickedStep = recent.find((step) => step.id === picked);
  useEffect(() => {
    if (picked && !pickedStep) setPicked(undefined);
  }, [picked, pickedStep]);
  const cost = costOf(run);
  const subtitle = [group ? undefined : bot?.role, run.model?.model].filter(Boolean).join(" · ");
  const took = turnElapsed(run, run.finished ?? run.time + (run.usage?.durationMs ?? 0));
  // A finished turn: "Finished in 40s" and its receipt. One that ended early leads with how ("Stopped after 40s").
  const finishedLine = phase === "done" ? receipt : ended(phase) ? receipt?.split(" · ").slice(1).join(" · ") : undefined;
  const nowLabel = phase === "done" ? "Finished in " + spentTime(took) : ended(phase) ? (took > 0 ? status + " after " + spentTime(took) : status) : phase === "wait" ? (request?.title ? "Waiting for you: " + request.title : label) : label;
  // The request is docked above the message box: this unfolds it and moves the screen reader there.
  const goToRequest = () => request && focusRequest(request.id);
  return (
    <Animated.View
      entering={grow}
      collapsable={false}
      style={{
        maxWidth: 452,
        minHeight: pickedStep ? 360 : undefined,
        backgroundColor: colors.raised,
        borderRadius: RADIUS,
        paddingHorizontal: PAD,
        paddingTop: PAD,
        paddingBottom: 8,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: phase === "wait" ? tint(colors.warning, 0.4) : dark ? colors.line : tint(colors.ink, 0.07),
        ...(!dark && { shadowColor: colors.shadow, shadowOpacity: 0.1, shadowRadius: 12, shadowOffset: { width: 0, height: 6 } }),
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
        <View style={{ width: 32, height: 32, alignItems: "center", justifyContent: "center" }}>
          <BotAvatar bot={bot} size={28} state={phase === "wait" ? "waiting" : phase === "done" ? "happy" : ended(phase) ? "idle" : "thinking"} animated={false} />
        </View>
        <View style={{ flex: 1, minWidth: 0 }}>
          <T variant="subhead" weight="600" numberOfLines={1}>
            {group ? "Working" : (bot?.name ?? "Bot")}
          </T>
          {!!subtitle && (
            <T variant="caption" weight="400" color="muted" numberOfLines={1}>
              {subtitle}
            </T>
          )}
        </View>
        {!!cost && (
          <T variant="footnote" style={{ fontVariant: ["tabular-nums"] }}>
            {cost}
          </T>
        )}
        <StatusBadge phase={phase} label={status} />
        <Tap onPress={onCollapse} feel="select" hitSlop={10} accessibilityLabel="Collapse" accessibilityHint="Shows the one-line chip" accessibilityState={{ expanded: true }} style={{ padding: 4, borderRadius: 6 }}>
          <ChevronsDownUp size={14} color={colors.faint} strokeWidth={2.2} />
        </Tap>
      </View>
      <NowRow phase={phase} step={running} label={nowLabel} clock={<TurnClock run={run} on={inView} waiting={phase === "wait"} />} inView={inView && phase === "run"} finishedLine={finishedLine} />
      <Progress steps={steps} waitingStepId={waitingStepId} finished={phase === "done"} ended={phase === "stopped" || phase === "failed"} on={inView} run={run} />
      <View style={{ opacity: phase === "wait" ? 0.7 : 1 }}>
        {recent.map((step) => {
          const helper = step.agentId ? helpers.get(step.agentId) : undefined;
          const text = (helper ? helper + ": " : "") + stepLabel(step);
          const selected = picked === step.id;
          return (
            <Tap
              key={step.id}
              onPress={() => setPicked(selected ? undefined : step.id)}
              feel="select"
              sink={0.99}
              hitSlop={0}
              accessibilityLabel={text + ", " + step.status.toLowerCase()}
              accessibilityHint={selected ? "Closes its details" : "Shows its details"}
              accessibilityState={{ selected }}
            >
              <View
                style={{ height: STEP_ROW_HEIGHT, flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: 8, borderRadius: 8, backgroundColor: selected ? colors.sunken : undefined }}
              >
                <StepGlyph step={step} color={step.status === "Failed" ? colors.danger : phase === "wait" ? colors.muted : colors.ink} />
                <T variant="subhead" color={step.status === "Failed" ? "danger" : phase === "wait" ? "muted" : "ink"} numberOfLines={1} style={{ flex: 1 }}>
                  {text}
                </T>
                {!!step.finished && (
                  <T variant="footnote" color="faint" style={{ fontVariant: ["tabular-nums"] }}>
                    {tookText(step.finished - step.started)}
                  </T>
                )}
              </View>
            </Tap>
          );
        })}
      </View>
      <Footer chatId={chatId} run={run} phase={phase} count={doneCount} total={steps.length} request={request} onGoToRequest={goToRequest} />
      {pickedStep && (
        <Inspector
          key={pickedStep.id}
          chatId={chatId}
          run={run}
          step={pickedStep}
          live={inView && !ended(phase)}
          helperName={pickedStep.agentId ? helpers.get(pickedStep.agentId) : undefined}
          onClose={() => setPicked(undefined)}
        />
      )}
    </Animated.View>
  );
});

/** The turn's steps as the island counts them, without a helper the worker ledger shows on its own. */
function useIslandSteps(chatId: string, run: Run): { view: Run; steps: Step[] } {
  const chatWorkers = useChatWorkers(chatId);
  const ledger = useMemo(() => new Set(chatWorkers.map((w) => w.id)), [chatWorkers]);
  const view = useMemo(() => filterRunForWorkerLedger(run, ledger), [run, ledger]);
  const steps = useMemo(() => islandSteps(view), [view]);
  return { view, steps };
}

type IslandProps = { chatId: string; bot?: Bot; group: boolean; run: Run; inView: boolean; hold?: FoldHold; onHeight?: (height: number) => void };

/** The island while its turn runs. */
function LiveIsland({ chatId, bot, group, run, inView, onHeight }: IslandProps) {
  const thinking = useChatPrefs((prefs) => prefs.thinking);
  const request = useApp((state) => state.parts.live?.requests?.find((entry) => entry.chatId === chatId));
  const waiting = request !== undefined;
  const { steps } = useIslandSteps(chatId, run);
  const failed = steps.some((step) => step.status === "Failed");
  const key = islandKey(chatId, run.id);
  const open = useIslandOpen(key, failed);
  const runningStep = steps.findLast((step) => step.status === "Running");
  // Thinking Hidden: no thoughts here. The label is the running step, else the thought's heading, else "<Bot> is working".
  const heading = thinking === "hide" ? undefined : thinkingHeading({ steps: run.steps, reasoning: run.reasoning });
  const label = islandLabel({ name: group ? undefined : bot?.name, waiting, step: runningStep ? stepLabel(runningStep) : undefined, heading });
  const status = islandStatus({ live: true, waiting });
  const phase: Phase = status.key;
  const toggle = () => flipIsland(key, open);
  return (
    <View collapsable={false} accessibilityLiveRegion="polite" onLayout={onHeight && ((event) => onHeight(event.nativeEvent.layout.height))}>
      {open ? (
        <IslandCard chatId={chatId} bot={bot} group={group} run={run} phase={phase} status={status.label} steps={steps} inView={inView} label={label} request={request} onCollapse={toggle} />
      ) : (
        <IslandChip state={phase === "wait" ? "wait" : "run"} inView={inView} label={label} meta={<TurnClock run={run} on={inView} waiting={waiting} color="faint" />} fresh onPress={toggle} hint="Shows the steps" />
      )}
    </View>
  );
}

/**
 * A finished turn's chip: its state and what a screen reader hears, outcome first. A turn that ended
 * without finishing is never "done": an amber dash for stopped, interrupted or timed out, a red cross
 * for failed. `ending` is the fold item's (turn.ts endingOf); an older item falls back to `run.ending`.
 */
export function receiptChip(run: Pick<Run, "ending">, line: string, ending?: IslandEnding): { state: ChipState; spoken: string; status: IslandStatus } {
  const status = islandStatus({ live: false, waiting: false, ending: ending ?? run.ending });
  const state: ChipState = status.key === "stopped" || status.key === "failed" ? status.key : "done";
  return { state, status, spoken: outcomeFirst(status.label, line) };
}

/** A finished turn whose island stands on its own (no answer to sit under): the done chip, or the finished card. */
function Receipt({ chatId, bot, group, run, line, ending }: { chatId: string; bot?: Bot; group: boolean; run: Run; line: string; ending?: IslandEnding }) {
  const key = receiptKey(chatId, run.id);
  // A turn that ended this session animates into its done chip; one drawn from history is still.
  const fresh = useRef(useApp.getState().running[chatId]?.id === run.id).current;
  const failed = !!run.steps?.some((step) => step.status === "Failed");
  const open = useIslandOpen(key, failed, true);
  const toggle = () => flipIsland(key, open);
  if (open) return <IslandReceiptExpanded chatId={chatId} bot={bot} group={group} run={run} line={line} ending={ending} onClose={toggle} />;
  const chip = receiptChip(run, line, ending);
  return <IslandChip state={chip.state} label={line} spoken={chip.spoken} fresh={fresh} onPress={toggle} hint="Shows the steps" />;
}

/** The finished card, for a receipt in place or under a reply (Messages.tsx). */
export function IslandReceiptExpanded({ chatId, bot, group = false, run, line, ending, onClose }: { chatId: string; bot?: Bot; group?: boolean; run: Run; line: string; ending?: IslandEnding; onClose: () => void }) {
  const { steps } = useIslandSteps(chatId, run);
  const { status } = receiptChip(run, line, ending);
  return (
    <View style={{ marginTop: 6 }}>
      <IslandCard chatId={chatId} bot={bot} group={group} run={run} phase={status.key} status={status.label} steps={steps} inView={false} label={line} receipt={line} onCollapse={onClose} />
    </View>
  );
}

/**
 * The fold row's place with the island on (TurnPrefs.island): the island while the turn runs, its
 * receipt once it ended. `inView`: the row is on screen, so its clock may tick.
 */
export const Island = memo(function Island({ chatId, bot, group, item, inView, hold, onHeight }: { chatId: string; bot?: Bot; bots?: Map<string, Bot>; group: boolean; item: Extract<Item, { kind: "fold" }>; inView: boolean; hold?: FoldHold; /** The live island reports its height, so the screen knows when it is under the message box. */ onHeight?: (height: number) => void }) {
  // The turn under way as it is now (steps and growing thoughts); the row's own copy can be a moment old.
  const latest = useApp((state) => (item.live && state.running[chatId]?.id === item.run.id ? state.running[chatId] : undefined));
  if (item.live) return <LiveIsland chatId={chatId} bot={bot} group={group} run={latest ?? item.run} inView={inView} hold={hold} onHeight={onHeight} />;
  return <Receipt chatId={chatId} bot={bot} group={group} run={item.run} line={item.line} ending={item.ending} />;
});
