// Pieces of the Hooks pages and the Market's hook review: a run's outcome as a badge, a command
// shown whole, and the choice of bots a hook runs for.
import { ChevronDown, ChevronRight } from "lucide-react-native";
import { useState } from "react";
import { ScrollView, View } from "react-native";
import { ago } from "@/state/time";
import { Badge, radius, space, T, Tap, type Tone, useTheme } from "@/ui";
import { shownText } from "@/ui/shownText";
import { HOOK_OUTCOME_LABEL, hookDuration, type HookRun, type HookRunOutcome, type HookTestResult, hookOutcomeTone, runFacts } from "./model";

const TONE: Record<ReturnType<typeof hookOutcomeTone>, Tone> = { positive: "success", negative: "danger", warning: "warning", neutral: "neutral" };

export function OutcomeBadge({ outcome }: { outcome: HookRunOutcome }) {
  return <Badge label={HOOK_OUTCOME_LABEL[outcome]} tone={TONE[hookOutcomeTone(outcome)]} />;
}

/**
 * A command as it will run: monospace, every line, nothing cut. Characters that would hide what it
 * does are written as their numbers (shownText). Long lines scroll sideways inside the block.
 */
export function CommandBlock({ command, label = "Command", tone }: { command: string; label?: string; tone?: "danger" }) {
  const { colors, type } = useTheme();
  return (
    <View accessible accessibilityLabel={label + ": " + command} style={{ backgroundColor: colors.sunken, borderRadius: radius.md, borderWidth: 1, borderColor: tone === "danger" ? colors.danger : colors.line, overflow: "hidden" }}>
      <ScrollView horizontal showsHorizontalScrollIndicator contentContainerStyle={{ padding: space.md }}>
        <T selectable style={[type.mono, { color: tone === "danger" ? colors.danger : colors.ink }]}>
          {shownText(command, { lines: true })}
        </T>
      </ScrollView>
    </View>
  );
}

/** The result of Test, under the buttons: outcome, length, exit code, and what the hook answered. */
export function TestResult({ result }: { result: HookTestResult }) {
  const answer = result.result && Object.keys(result.result).length ? JSON.stringify(result.result, null, 2) : "";
  const facts = [hookDuration(result.ms), result.code != null ? "exit " + result.code : "", result.outcome === "ok" && !answer ? "no answer" : ""].filter(Boolean).join(" · ");
  return (
    <View accessibilityLabel="Test result" style={{ gap: space.sm }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
        <OutcomeBadge outcome={result.outcome} />
        <T variant="footnote" color="muted">{facts}</T>
      </View>
      {!!result.note && <T variant="footnote" color="ink2">{result.note}</T>}
      {!!answer && <CommandBlock command={answer} label="Answer" />}
      {!!result.error && <CommandBlock command={result.error} label="Error" tone="danger" />}
    </View>
  );
}

/** One run in History. A run with an error, a note or an answer opens to show it. */
export function RunRow({ run, now }: { run: HookRun; now?: number }) {
  const { colors, control } = useTheme();
  const [open, setOpen] = useState(false);
  const more = !!(run.error || run.note || run.result);
  const Chevron = open ? ChevronDown : ChevronRight;
  const head = (
    <View style={{ minHeight: control.row, paddingHorizontal: space.lg, paddingVertical: 10, flexDirection: "row", alignItems: "center", gap: space.sm }}>
      <OutcomeBadge outcome={run.outcome} />
      <T variant="footnote" color="ink2" style={{ flex: 1, minWidth: 0 }} numberOfLines={2}>
        {runFacts(run, hookDuration)}
      </T>
      <T variant="footnote" color="muted">{ago(run.started, now)}</T>
      {more && <Chevron size={16} color={colors.faint} strokeWidth={2.2} />}
    </View>
  );
  if (!more) return head;
  return (
    <View>
      <Tap onPress={() => setOpen((was) => !was)} sink={1} feel="select" hitSlop={0} accessibilityRole="button" accessibilityState={{ expanded: open }} accessibilityLabel={HOOK_OUTCOME_LABEL[run.outcome] + ", " + runFacts(run, hookDuration) + ", " + ago(run.started, now)}>
        {head}
      </Tap>
      {open && (
        <View style={{ paddingHorizontal: space.lg, paddingBottom: space.md, gap: space.sm }}>
          {!!run.result && <T variant="footnote" color="ink2">{"Answer: " + run.result}</T>}
          {!!run.note && <T variant="footnote" color="ink2">{run.note}</T>}
          {!!run.error && <CommandBlock command={run.error} label="Error" tone="danger" />}
        </View>
      )}
    </View>
  );
}
