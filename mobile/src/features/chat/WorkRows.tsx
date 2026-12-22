// The bot's work drawn on the chat itself, the way T3 Code draws it: no card and no border. A step
// is one quiet row with an icon for its kind ("Read auth/session.ts"). The step running now is the
// live line: muted, with a band of ink sweeping across it while the bot is on it (`Shimmer`, T3
// Code's live row; the owner's pick, 2026-11-23). It shares the chat’s native pass and rests off screen.
// With less motion it is in ink, still. A failed step has its icon and a small X
// in the danger color. Nothing else here moves. The bot's thinking and its updates are in Aside.tsx.
import { Ban, Bot, ChevronDown, ChevronRight, Eye, FilePlus, Globe, LayoutTemplate, ListTodo, type LucideIcon, MessageCircleQuestionMark, PanelsTopLeft, Plug, Search, Sparkles, SquarePen, SquareTerminal, Wrench, X } from "lucide-react-native";
import { router } from "expo-router";
import { useState } from "react";
import { WORK_FACE } from "./fold";
import { View } from "react-native";
import type { Step } from "@/link/types";
import { T, Tap, useTheme } from "@/ui";
import { Shimmer } from "@/ui/Shimmer";
import { isLookupStep } from "./activityModel";
import { stepKind, stepLabel } from "./turn";
import { StepDetailBody } from "./RunActivity";

export const KIND_ICONS: Record<string, LucideIcon> = {
  tool: Wrench,
  command: SquareTerminal,
  read: Eye,
  write: FilePlus,
  edit: SquarePen,
  "search-files": Search,
  web: Globe,
  "web-page": Globe,
  ask: MessageCircleQuestionMark,
  helper: Bot,
  plan: ListTodo,
  skill: Sparkles,
  card: LayoutTemplate,
  panel: PanelsTopLeft,
};

/** The icon for a step: a server's tool is a plug, a lookup is a magnifying glass, a kind without its own icon a wrench. */
export function stepIcon(step: Pick<Step, "name" | "source">): LucideIcon {
  if (step.source) return Plug;
  if (isLookupStep(step)) return Search;
  return KIND_ICONS[stepKind(step)] ?? Wrench;
}

/** A step's row height. */
export const STEP_ROW = 28;
/** A small face and its gap: what steps and text under a face are indented by (Aside.tsx). */
export const FACE_INDENT = WORK_FACE + 8;

/**
 * One step as a quiet row. The press belongs to whatever holds the rows. `live`: the turn runs and
 * nothing waits for the person, so a running step shimmers.
 */
export function StepRow({ step, helperName, live = false }: { step: Step; /** The helper that ran this call, when known. */ helperName?: string; live?: boolean }) {
  const { colors } = useTheme();
  const Icon = stepIcon(step);
  const label = stepLabel(step);
  const spoken = (helperName ? helperName + ": " : "") + label;
  const running = step.status === "Running";
  const failed = step.status === "Failed";
  const line = (ink: boolean) => (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
      <View style={{ width: 20, alignItems: "center" }}>
        <Icon size={14} color={failed ? colors.danger : ink ? colors.ink : colors.muted} strokeWidth={2.2} />
      </View>
      <T variant="subhead" color={ink ? "ink" : "muted"} numberOfLines={1} style={{ flexShrink: 1 }}>
        {label}
      </T>
    </View>
  );
  return (
    <View accessible accessibilityLabel={spoken + ", " + step.status.toLowerCase()} style={{ flexDirection: "row", alignItems: "center", gap: 6, minHeight: STEP_ROW }}>
      {running && live ? (
        <Shimmer on lit={line(true)} style={{ flexShrink: 1 }}>
          {line(false)}
        </Shimmer>
      ) : (
        <View style={{ flexShrink: 1 }}>{line(running)}</View>
      )}
      {failed && <X size={12} color={colors.danger} strokeWidth={2.6} />}
      {step.status === "Stopped" && <Ban size={12} color={colors.faint} strokeWidth={2.4} />}
    </View>
  );
}

/** Open the same call details as Activity, without leaving the transcript. The body owns
 * any on-demand read and is never mounted for the rest of a collapsed group. */
export function StepLine({ chatId, runId, step, helperName, height = 28, live = false }: { chatId: string; runId: string; step: Step; helperName?: string; height?: number; /** The bot is on it: a running step shimmers. */ live?: boolean }) {
  const label = (helperName ? helperName + ": " : "") + stepLabel(step);
  const [expanded, setExpanded] = useState(false);
  const { colors } = useTheme();
  const Chevron = expanded ? ChevronDown : ChevronRight;
  return (
    <View>
      <Tap testID="work-call-toggle" onPress={() => setExpanded(value => !value)}
        feel="select" sink={0.99} accessibilityRole="button" accessibilityState={{ expanded }}
        accessibilityLabel={label + ", " + step.status} accessibilityHint={expanded ? "Hide call details" : "Show call details"}
        style={{ minHeight: Math.max(44, height), flexDirection: "row", alignItems: "center", gap: 6 }}>
        <View style={{ flexShrink: 1, minWidth: 0 }}><StepRow step={step} helperName={helperName} live={live} /></View>
        <Chevron size={14} color={colors.muted} />
      </Tap>
      {expanded && <View style={{ paddingStart: 8 }}>
        <StepDetailBody key={step.id} step={step} chatId={chatId} runId={runId} />
        <Tap testID="work-call-activity" accessibilityRole="button" accessibilityLabel="Open in Activity"
          onPress={() => router.push({ pathname: "/chat/activity", params: { chatId, runId, stepId: step.id } })}
          style={{ minHeight: 44, justifyContent: "center" }}>
          <T variant="footnote" color="muted" weight="600">Open in Activity ↗</T>
        </Tap>
      </View>}
    </View>
  );
}

/** The kind most of these steps are, for a line that stands for them all ("Ran 3 commands"). */
export function mostIcon(steps: Step[]): LucideIcon {
  const counts = new Map<string, { n: number; step: Step }>();
  for (const step of steps) {
    const key = step.source ? "source" : stepKind(step);
    const held = counts.get(key);
    counts.set(key, { n: (held?.n ?? 0) + 1, step: held?.step ?? step });
  }
  let best: { n: number; step: Step } | undefined;
  for (const value of counts.values()) if (!best || value.n > best.n) best = value;
  return best ? stepIcon(best.step) : Wrench;
}
