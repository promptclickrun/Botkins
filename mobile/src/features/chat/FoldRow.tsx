// A finished turn's work as one muted line directly above its final reply: "Completed · 3 actions ·
// 1 update" and a small chevron, "· 1 failed" in the danger colour, "· 2 still running" for work the
// turn started that outlived its reply. A turn that didn't finish leads with "Stopped" or "Needs
// attention", and the calls it stopped on stay in view under the line. No chip, card or background:
// what floats is glass, finished work is text. A tap opens it in place on a hairline: each thought as
// one muted line (two lines, then "more"), what the bot said and where the person steered, one line
// for each group of calls ("Read 3 files, searched files") that opens to the calls themselves, a
// failed call as a line of its own in the danger colour, and a row for each helper, worker and
// background command the turn started. "Log" opens the whole activity. A finished turn starts
// closed unless its live log (LiveSegment.tsx) was opened by hand. Both draw the same rows, and the
// story rule is shared with the desktop app (workStory.ts, via fold.ts).
import { router } from "expo-router";
import { Bot, ChevronDown, ChevronRight, CircleX, CornerDownRight, Lightbulb, MessageSquareText, SquareTerminal, TriangleAlert } from "lucide-react-native";
import { type ComponentRef, memo, type ReactNode, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ScrollView, StyleSheet, View } from "react-native";
import Animated, { FadeIn, ReduceMotion } from "react-native-reanimated";
import { create } from "zustand";
import type { Run, Step } from "@/link/types";
import { space, T, Tap, useTheme } from "@/ui";
import { workWidth } from "./bits";
import { type FoldEntry, foldStory, WORK_LINE } from "./fold";
import { stepHeadline } from "./activityModel";
import { commandSheet, helperSheet } from "./HelperRail";
import { type Item } from "./turn";
import { openWorker, useChatWorkers } from "./workers";
import { mostIcon, StepLine } from "./WorkRows";
import { workCounts, workedLine, type WorkRow, workRows } from "./workTrail";
import type { StoryLine } from "../../../../desktop/src/shared/workStory";

/** The folds a person opened or closed, by chat and turn or task message section. */
export const useOpenFolds = create<Record<string, boolean>>(() => ({}));
export function flipFold(key: string, open: boolean) {
  useOpenFolds.setState({ [key]: !open });
}
/** The person's choice for this fold, otherwise its initial state. */
export const useFoldOpen = (key: string, byDefault: boolean): boolean => useOpenFolds((state) => state[key] ?? byDefault);

/**
 * Where a fold's line was before it opened or closed, and where its line and its end are now, in
 * the window's points. The chat scrolls by this so the line stays where it was tapped, as far as
 * the fold's end stays in view.
 */
export type FoldHold = (where: { was: number; top: number; bottom: number }) => void;

/** The turn's line and each of its rows: 44 points, a whole touch target. */
export const LINE = WORK_LINE;
/** The list's hairline is this far in from the text's edge, and its rows this far right of it. */
const RULE = { left: 6, gap: 13 } as const;
/** A worker started by another worker sits this much further in. */
const NEST = 14;

const activity = (chatId: string, runId: string, stepId?: string) => router.push({ pathname: "/chat/activity", params: stepId ? { chatId, runId, stepId } : { chatId, runId } });

/** A thought (or what the bot said): one muted line clamped to two, then "more", which shows it whole. */
function NoteLine({ line }: { line: Extract<StoryLine, { kind: "thought" | "said" | "person" }> }) {
  const { colors } = useTheme();
  const [whole, setWhole] = useState(false);
  const [cut, setCut] = useState(false);
  const Icon = line.kind === "thought" ? Lightbulb : line.kind === "said" ? MessageSquareText : CornerDownRight;
  const text = line.kind === "person" ? "You: " + line.text : line.text;
  const spoken = (line.kind === "thought" ? "Thought: " : line.kind === "said" ? "Said: " : "") + text;
  return (
    <Tap
      onPress={() => setWhole(!whole)}
      disabled={!cut && !whole}
      feel="select"
      sink={0.99}
      accessibilityLabel={spoken}
      accessibilityHint={cut || whole ? (whole ? "Shows less" : "Shows all of it") : undefined}
      accessibilityState={cut || whole ? { expanded: whole } : undefined}
      style={{ minHeight: LINE, flexDirection: "row", alignItems: "flex-start", gap: 9, paddingVertical: 12 }}
    >
      <View style={{ width: 16, paddingTop: 2, alignItems: "center" }}>
        <Icon size={15} color={colors.muted} strokeWidth={2.1} />
      </View>
      <View style={{ flex: 1, minWidth: 0 }}>
        <T
          variant="subhead"
          color="muted"
          numberOfLines={whole ? undefined : 2}
          style={{ fontSize: 14, lineHeight: 20 }}
          onTextLayout={(event) => {
            if (!whole) setCut(event.nativeEvent.lines.length >= 2 && event.nativeEvent.lines.at(-1)?.text.trimEnd().length !== text.trimEnd().length);
          }}
        >
          {text}
        </T>
        {cut && !whole && (
          <T variant="footnote" weight="500" color="ink2" style={{ marginTop: 2 }}>
            more
          </T>
        )}
      </View>
    </Tap>
  );
}

/**
 * A group of calls, or a failed call: one line, its time at the right. A group opens in place to its
 * calls, each of which opens Activity at itself (its input and output); a failed call opens there directly.
 */
function WorkLineRow({ chatId, runId, line, steps }: { chatId: string; runId: string; line: Extract<StoryLine, { kind: "stretch" | "failed" }>; steps: Map<string, Step> }) {
  const { colors } = useTheme();
  const [open, setOpen] = useState(false);
  const failed = line.kind === "failed";
  const calls = failed ? [] : line.stepIds.map((id) => steps.get(id)).filter((step): step is Step => !!step);
  const Icon = failed ? CircleX : mostIcon(calls);
  const tone = failed ? colors.danger : colors.muted;
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <View>
      <Tap
        onPress={() => (failed ? activity(chatId, runId, line.stepId) : setOpen(!open))}
        feel="select"
        sink={0.99}
        accessibilityRole="button"
        accessibilityLabel={line.spoken}
        accessibilityHint={failed ? "Opens it in Activity" : open ? "Hides the calls" : "Shows the calls"}
        accessibilityState={failed ? undefined : { expanded: open }}
        style={{ minHeight: LINE, justifyContent: "center", paddingVertical: failed && line.error ? 8 : 0 }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 9 }}>
          <View style={{ width: 16, alignItems: "center" }}>
            <Icon size={16} color={tone} strokeWidth={2.1} />
          </View>
          <T variant="subhead" color={failed ? "danger" : "muted"} numberOfLines={1} style={{ flex: 1, fontSize: 14, lineHeight: 19 }}>
            {line.words}
          </T>
          {!!line.time && (
            <T variant="footnote" color={failed ? "danger" : "muted"} style={{ fontSize: 13, fontVariant: ["tabular-nums"] }}>
              {line.time}
            </T>
          )}
          <Chevron size={13} color={tone} strokeWidth={2.4} />
        </View>
        {failed && !!line.error && (
          <T variant="caption" color="danger" numberOfLines={2} style={{ fontFamily: "Menlo", fontSize: 12, lineHeight: 17, marginLeft: 25, marginTop: 2 }}>
            {line.error}
          </T>
        )}
      </Tap>
      {open && (
        <View testID="work-calls" style={{ marginLeft: 25 }}>
          {calls.map((step) => <StepLine key={step.id} chatId={chatId} runId={runId} step={step} height={LINE} />)}
        </View>
      )}
    </View>
  );
}

/** A status at a row's right, in words and colour: running in info blue, waiting in the warning colour with its mark, failed in danger. */
function RowState({ status }: { status: WorkRow["status"] }) {
  const { colors } = useTheme();
  if (status === "waiting") {
    return (
      <View style={{ flexDirection: "row", alignItems: "center", gap: 3 }}>
        <TriangleAlert size={12} color={colors.warning} strokeWidth={2.4} />
        <T variant="footnote" weight="600" color="warning" style={{ fontSize: 12 }}>Needs you</T>
      </View>
    );
  }
  const words = { running: "Running", done: "Done", failed: "Failed", stopped: "Stopped" }[status];
  return (
    <T variant="footnote" color={status === "running" ? "info" : status === "failed" ? "danger" : "muted"} style={{ fontSize: 12 }}>
      {words}
    </T>
  );
}

/**
 * A helper, worker or background command the turn started: its own row, nested under the worker
 * that started it. A tap opens its history (a worker), its activity (a helper) or its terminal with
 * output and Stop (a command).
 */
export function WorkerLine({ chatId, runId, row }: { chatId: string; runId: string; row: WorkRow }) {
  const { colors } = useTheme();
  const Icon = row.kind === "command" ? SquareTerminal : Bot;
  const open = () => {
    if (row.kind === "worker" && row.row) openWorker(row.row);
    else router.push(row.kind === "helper" ? helperSheet(chatId, runId, row.id) : commandSheet(chatId, runId, row.id));
  };
  const status = { running: "running", waiting: "needs you", done: "done", failed: "failed", stopped: "stopped" }[row.status];
  const kind = row.kind === "command" ? "Background command" : row.depth ? "Started by another worker" : "Helper";
  return (
    <Tap
      testID={"work-row-" + row.id}
      onPress={open}
      feel="select"
      sink={0.99}
      accessibilityRole="button"
      accessibilityLabel={[row.label, kind, status, row.detail].filter(Boolean).join(", ")}
      accessibilityHint={row.kind === "command" ? "Opens its output" : "Opens its history"}
      style={{ minHeight: LINE, flexDirection: "row", alignItems: "center", gap: 9, paddingVertical: 4, marginLeft: row.depth * NEST }}
    >
      <View style={{ width: 16, alignItems: "center" }}>
        <Icon size={16} color={row.status === "waiting" ? colors.warning : row.status === "failed" ? colors.danger : colors.muted} strokeWidth={2.1} />
      </View>
      <View style={{ flex: 1, minWidth: 0 }}>
        <T variant="subhead" weight="500" color="ink2" numberOfLines={1} style={{ fontSize: 14, lineHeight: 19 }}>
          {row.label}
        </T>
        <T variant="footnote" color={row.status === "waiting" ? "warning" : "muted"} numberOfLines={1} style={{ fontSize: 12, lineHeight: 16 }}>
          {row.detail || kind}
        </T>
      </View>
      <RowState status={row.status} />
      <ChevronRight size={13} color={colors.muted} strokeWidth={2.4} />
    </Tap>
  );
}

/** Work on a hairline: the story lines, then the rows for work the turn started, then anything the caller adds (the live turn's calls under way). */
export function TrailList({ chatId, runId, lines, steps, rows, children, live }: { live?: boolean; chatId: string; runId: string; lines: StoryLine[]; steps: Map<string, Step>; rows: readonly WorkRow[]; children?: ReactNode }) {
  const { colors } = useTheme();
  const scroll = useRef<ComponentRef<typeof ScrollView>>(null);
  const follow = useRef(true);
  return (
    <Animated.View entering={FadeIn.duration(160).reduceMotion(ReduceMotion.System)} style={{ marginLeft: RULE.left, paddingLeft: RULE.gap, borderLeftWidth: StyleSheet.hairlineWidth * 2, borderLeftColor: colors.line }}>
      <ScrollView
        ref={scroll}
        nestedScrollEnabled
        style={{ maxHeight: WORK_LINE * 7 }}
        keyboardShouldPersistTaps="handled"
        onScroll={live ? ({ nativeEvent: e }) => {
          follow.current = e.contentOffset.y + e.layoutMeasurement.height >= e.contentSize.height - 20;
        } : undefined}
        onContentSizeChange={live ? () => {
          if (follow.current) scroll.current?.scrollToEnd({ animated: false });
        } : undefined}
      >
        {lines.map((line) => (line.kind === "stretch" || line.kind === "failed" ? <WorkLineRow key={line.key} chatId={chatId} runId={runId} line={line} steps={steps} /> : <NoteLine key={line.key} line={line} />))}
        {rows.map((row) => <WorkerLine key={row.key} chatId={chatId} runId={runId} row={row} />)}
        {children}
      </ScrollView>
    </Animated.View>
  );
}

/** The opened list of a finished turn. Its height follows the turn's thoughts, groups and workers, not its calls. */
function StoryList({ chatId, run, entries, rows }: { chatId: string; run: Run; entries: FoldEntry[]; rows: readonly WorkRow[] }) {
  const lines = useMemo(() => foldStory(entries), [entries]);
  const steps = useMemo(() => new Map(entries.flatMap((entry) => (entry.kind === "step" ? [[entry.step.id, entry.step] as const] : []))), [entries]);
  return (
    <View style={{ marginTop: 2, marginBottom: space.xs }}>
      <TrailList chatId={chatId} runId={run.id} lines={lines} steps={steps} rows={rows} />
    </View>
  );
}

/** Keep the tapped heading in view as its content opens or closes in the feed. */
export function useAnchoredFold(key: string, byDefault: boolean, hold?: FoldHold) {
  const open = useFoldOpen(key, byDefault);
  const line = useRef<ComponentRef<typeof View>>(null);
  const whole = useRef<ComponentRef<typeof View>>(null);
  const was = useRef<number | null>(null);
  const toggle = () => {
    const at = line.current;
    if (!at || !hold) return flipFold(key, open);
    at.measureInWindow((_x, y) => {
      was.current = y;
      flipFold(key, open);
    });
  };
  // Once the fold has opened or closed, the chat is told where its line went, before it is painted.
  useLayoutEffect(() => {
    const before = was.current;
    if (before === null || !hold) return;
    was.current = null;
    line.current?.measureInWindow((_x, top) => whole.current?.measureInWindow((_x2, y, _w, height) => hold({ was: before, top, bottom: y + height })));
  }, [open, hold]);
  return { open, line, whole, toggle };
}

/**
 * A finished turn's line and, opened, its story. One element for a screen reader: "Completed,
 * 3 actions, 42 seconds, 2 still running. Button, collapsed." Drawn above the final reply (Messages.tsx)
 * and on its own for a turn with no reply (FoldRow). The work it started is counted per this turn,
 * also after the turn itself ended; each worker once.
 */
export function WorkStory({ chatId, item, hold }: { chatId: string; item: Extract<Item, { kind: "fold" }>; hold?: FoldHold }) {
  const { colors } = useTheme();
  const { open, line, whole, toggle } = useAnchoredFold(chatId + ":" + item.run.id, false, hold);
  const workers = useChatWorkers(chatId);
  const rows = useMemo(() => item.hideJobs ? [] : workRows(item.run, workers), [item.run, item.hideJobs, workers]);
  const words = workedLine(item, workCounts(rows));
  const ended = !!item.ending;
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <View ref={whole} collapsable={false}>
      <View ref={line} collapsable={false} style={{ flexDirection: "row", alignItems: "center" }}>
        <Tap
          onPress={toggle}
          feel="select"
          sink={0.99}
          accessibilityRole="button"
          accessibilityLabel={words.spoken}
          accessibilityHint={open ? "Hides the work" : "Shows the work"}
          accessibilityState={{ expanded: open }}
          style={{ flexShrink: 1, minHeight: LINE, flexDirection: "row", alignItems: "center", gap: 5 }}
        >
          {ended && <TriangleAlert size={14} color={colors.danger} strokeWidth={2.3} />}
          <T variant="subhead" color={ended ? "danger" : "muted"} numberOfLines={2} style={{ flexShrink: 1, fontSize: 15, lineHeight: 20, fontVariant: ["tabular-nums"] }}>
            {words.lead}
            {!!words.failed && (
              <T variant="subhead" color="danger" style={{ fontSize: 15, lineHeight: 20 }}>
                {" · " + words.failed}
              </T>
            )}
            {!!words.running && (
              <T variant="subhead" color="info" style={{ fontSize: 15, lineHeight: 20 }}>
                {" · " + words.running}
              </T>
            )}
          </T>
          <Chevron size={14} color={ended ? colors.danger : colors.muted} strokeWidth={2.4} />
        </Tap>
        {open && (
          <Tap
            onPress={() => activity(chatId, item.run.id)}
            feel="select"
            accessibilityRole="button"
            accessibilityLabel="Log"
            accessibilityHint="Opens every step in Activity"
            style={{ marginLeft: "auto", minWidth: LINE, minHeight: LINE, alignItems: "flex-end", justifyContent: "center", paddingLeft: space.md }}
          >
            <T variant="footnote" color="muted" style={{ fontSize: 13 }}>
              Log ↗
            </T>
          </Tap>
        )}
      </View>
      {!open && item.stuck?.map((step) => {
        const words = stepHeadline(step) + " failed";
        return (
          <Tap key={step.id} testID={"stuck-" + step.id} onPress={() => activity(chatId, item.run.id, step.id)} feel="select" sink={0.99} accessibilityRole="button"
            accessibilityLabel={words} accessibilityHint="Opens it in Activity" style={{ minHeight: LINE, flexDirection: "row", alignItems: "center", gap: 9 }}>
            <CircleX size={16} color={colors.danger} strokeWidth={2.1} />
            <T variant="subhead" color="danger" numberOfLines={2} style={{ flexShrink: 1, fontSize: 14, lineHeight: 19 }}>{words}</T>
            <ChevronRight size={13} color={colors.danger} strokeWidth={2.4} />
          </Tap>
        );
      })}
      {open && <StoryList chatId={chatId} run={item.run} entries={item.entries} rows={rows} />}
    </View>
  );
}

/** A finished turn with no reply: its line on its own row, in the work's column. */
export const FoldRow = memo(function FoldRow({ chatId, item, hold }: { chatId: string; item: Extract<Item, { kind: "fold" }>; hold?: FoldHold }) {
  return (
    <View style={workWidth}>
      <WorkStory chatId={chatId} item={item} hold={hold} />
    </View>
  );
});
