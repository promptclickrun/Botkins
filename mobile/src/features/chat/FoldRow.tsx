// A finished turn's work as one quiet line under its reply (direction C of the work display, the
// owner's pick 2026-12-09): "Worked 2m 14s · 8 steps" and a small chevron, "· 1 failed" in the
// danger colour, or how a turn that didn't finish ended ("Stopped after 3m 10s · 14 steps"). No
// chip, card or background: what floats is glass, finished work is text. A tap opens it in place as
// a short list on a hairline: each thought as one muted line (two lines, then "more"), what the bot
// said and where the person steered, and between them one line for each stretch of steps ("Read 3
// files, searched files") with its time; a failed step is a line of its own, in the danger colour,
// with what failed. A stretch's line opens the activity sheet at its steps. "Log" opens the whole
// activity. Work in chat Full opens the line by default; the person's own choice for a turn wins.
// The rule is shared with the desktop app (desktop/src/shared/workStory.ts, via foldStory in fold.ts).
import { router } from "expo-router";
import { ChevronDown, ChevronRight, CircleX, CornerDownRight, Lightbulb, MessageSquareText, TriangleAlert } from "lucide-react-native";
import { type ComponentRef, memo, useLayoutEffect, useMemo, useRef, useState } from "react";
import { StyleSheet, View } from "react-native";
import Animated, { FadeIn, ReduceMotion } from "react-native-reanimated";
import { create } from "zustand";
import type { Run, Step } from "@/link/types";
import { space, T, Tap, useTheme } from "@/ui";
import { workWidth } from "./bits";
import { type FoldEntry, foldStory, WORK_LINE } from "./fold";
import { type Item } from "./turn";
import { mostIcon } from "./WorkRows";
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

/** A stretch of steps, or a failed step: one line, its time at the right; a tap opens the activity at it. */
function WorkLineRow({ chatId, run, line, steps }: { chatId: string; run: Run; line: Extract<StoryLine, { kind: "stretch" | "failed" }>; steps: Map<string, Step> }) {
  const { colors } = useTheme();
  const failed = line.kind === "failed";
  const first = failed ? line.stepId : line.stepIds[0];
  const Icon = failed ? CircleX : mostIcon(line.stepIds.map((id) => steps.get(id)).filter((step): step is Step => !!step));
  const tone = failed ? colors.danger : colors.muted;
  return (
    <Tap
      onPress={() => activity(chatId, run.id, first)}
      feel="select"
      sink={0.99}
      accessibilityLabel={line.spoken}
      accessibilityHint="Opens it in Activity"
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
        <ChevronRight size={13} color={tone} strokeWidth={2.4} />
      </View>
      {failed && !!line.error && (
        <T variant="caption" color="danger" numberOfLines={2} style={{ fontFamily: "Menlo", fontSize: 12, lineHeight: 17, marginLeft: 25, marginTop: 2 }}>
          {line.error}
        </T>
      )}
    </Tap>
  );
}

/** The opened list: on a hairline, one row per story line. Its height follows the turn's thoughts, not its steps. */
function StoryList({ chatId, run, entries }: { chatId: string; run: Run; entries: FoldEntry[] }) {
  const { colors } = useTheme();
  const lines = useMemo(() => foldStory(entries), [entries]);
  const steps = useMemo(() => new Map(entries.flatMap((entry) => (entry.kind === "step" ? [[entry.step.id, entry.step] as const] : []))), [entries]);
  return (
    <Animated.View entering={FadeIn.duration(160).reduceMotion(ReduceMotion.System)} style={{ marginTop: 6, marginLeft: RULE.left, paddingLeft: RULE.gap, borderLeftWidth: StyleSheet.hairlineWidth * 2, borderLeftColor: colors.line }}>
      {lines.map((line) => (line.kind === "stretch" || line.kind === "failed" ? <WorkLineRow key={line.key} chatId={chatId} run={run} line={line} steps={steps} /> : <NoteLine key={line.key} line={line} />))}
    </Animated.View>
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
 * A finished turn's line and, opened, its story. One element for a screen reader: "Worked 2 minutes
 * 14 seconds, 8 steps. Button, collapsed." Used under a reply (Messages.tsx) and on its own for a
 * turn with no reply (FoldRow).
 */
export function WorkStory({ chatId, item, hold }: { chatId: string; item: Extract<Item, { kind: "fold" }>; hold?: FoldHold }) {
  const { colors } = useTheme();
  const { open, line, whole, toggle } = useAnchoredFold(chatId + ":" + item.run.id, !!item.open, hold);
  const ended = !!item.ending;
  const Chevron = open ? ChevronDown : ChevronRight;
  // "Worked 2m 14s · 8 steps", "· 1 failed" in the danger colour, then what else it says; "Show work" when nothing is known.
  const head = [item.lead, item.count].filter(Boolean).join(" · ");
  const words = head || item.failed || item.extra ? head : item.line;
  const rest = item.extra ? (head || item.failed ? " · " : "") + item.extra : "";
  return (
    <View ref={whole} collapsable={false}>
      <View ref={line} collapsable={false} style={{ flexDirection: "row", alignItems: "center" }}>
        <Tap
          onPress={toggle}
          feel="select"
          sink={0.99}
          accessibilityRole="button"
          accessibilityLabel={item.spoken}
          accessibilityHint={open ? "Hides the steps" : "Shows the steps"}
          accessibilityState={{ expanded: open }}
          style={{ flexShrink: 1, minHeight: LINE, flexDirection: "row", alignItems: "center", gap: 5 }}
        >
          {ended && <TriangleAlert size={14} color={colors.danger} strokeWidth={2.3} />}
          <T variant="subhead" color={ended ? "danger" : "muted"} numberOfLines={1} style={{ flexShrink: 1, fontSize: 15, lineHeight: 20, fontVariant: ["tabular-nums"] }}>
            {words}
            {!!item.failed && (
              <T variant="subhead" color="danger" style={{ fontSize: 15, lineHeight: 20 }}>
                {(words ? " · " : "") + item.failed}
              </T>
            )}
            {rest}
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
      {open && <StoryList chatId={chatId} run={item.run} entries={item.entries} />}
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
