import { Ban, Circle, CircleCheck, CircleX, LoaderCircle } from "lucide-react-native";
import { useEffect, useState } from "react";
import { AccessibilityInfo, View } from "react-native";
import Animated, {
  cancelAnimation,
  Easing,
  useAnimatedStyle,
  useReducedMotion as useReanimatedReducedMotion,
  useSharedValue,
  withRepeat,
  withTiming,
} from "react-native-reanimated";
import type { Todo } from "@/link/types";
import { usePrefs } from "@/state/prefs";
import { Group, radius, space, T, tint, useTheme } from "@/ui";
import { summarizeTodos } from "./activityModel";

const SPIN_DURATION_MS = 1000;

/**
 * Starts from Reanimated's synchronous Reduce Motion value (no initial flash of motion when
 * Reduce Motion is already on) and subscribes to AccessibilityInfo so toggling Reduce Motion
 * while mounted stops or resumes the spinner immediately.
 */
function useReducedMotion(): boolean {
  const initialReduced = useReanimatedReducedMotion();
  const [reduced, setReduced] = useState(initialReduced);
  useEffect(() => {
    let active = true;
    const sub = AccessibilityInfo.addEventListener?.("reduceMotionChanged", (value) => {
      if (active) setReduced(value);
    });
    void AccessibilityInfo.isReduceMotionEnabled?.().then(
      (value) => {
        if (active) setReduced(value);
      },
      () => {},
    );
    return () => {
      active = false;
      sub?.remove?.();
    };
  }, []);
  return reduced;
}

function SpinningTodoMark({ color }: { color: string }) {
  const reduced = useReducedMotion();
  const rotation = useSharedValue(0);

  useEffect(() => {
    if (reduced) {
      cancelAnimation(rotation);
      rotation.value = 0;
      return;
    }
    rotation.value = 0;
    rotation.value = withRepeat(
      withTiming(360, { duration: SPIN_DURATION_MS, easing: Easing.linear }),
      -1,
      false,
    );
    return () => cancelAnimation(rotation);
  }, [reduced, rotation]);

  const animStyle = useAnimatedStyle(() => ({
    transform: [{ rotate: `${reduced ? 0 : rotation.value}deg` }],
  }), [reduced]);

  return (
    <Animated.View
      accessible={false}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={[{ width: 20, height: 20, alignItems: "center", justifyContent: "center" }, animStyle]}
    >
      <LoaderCircle size={20} color={color} strokeWidth={2.2} />
    </Animated.View>
  );
}

function TodoMark({ status }: { status: Todo["status"] }) {
  const { colors } = useTheme();
  if (status === "done") return <CircleCheck size={20} color={colors.success} strokeWidth={2.2} />;
  if (status === "in_progress") return <SpinningTodoMark color={colors.accent} />;
  if (status === "failed") return <CircleX size={20} color={colors.danger} strokeWidth={2.2} />;
  if (status === "blocked") return <CircleX size={20} color={colors.warning} strokeWidth={2.2} />;
  if (status === "cancelled") return <Ban size={20} color={colors.faint} strokeWidth={2.2} />;
  return <Circle size={20} color={colors.faint} strokeWidth={2.2} />;
}

function StatusPill({ status }: { status: Todo["status"] }) {
  const { colors } = useTheme();
  if (status !== "in_progress" && status !== "blocked" && status !== "failed") return null;
  const label = status === "in_progress" ? "NOW" : status === "blocked" ? "BLOCKED" : "FAILED";
  const bg = status === "in_progress" ? colors.accent : status === "blocked" ? colors.warning : colors.danger;
  const fg = status === "in_progress" ? colors.onAccent : colors.surface;
  return (
    <View
      style={{
        backgroundColor: bg,
        paddingHorizontal: 7,
        paddingVertical: 4,
        borderRadius: radius.pill,
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      <T
        variant="label"
        color={fg}
        weight="700"
        numberOfLines={1}
        style={{ fontSize: 10, lineHeight: 11, letterSpacing: 0.7, textTransform: "uppercase" }}
      >
        {label}
      </T>
    </View>
  );
}

/** Inline summary line for a todo list ("Step 2 of 5 · Stack rows", "2 running · 1 of 5 done", etc.). */
export function TodoSummaryLine({ todos }: { todos: Todo[] }) {
  const summary = summarizeTodos(todos);
  if (!summary.text) return null;
  const isIssueSingle = summary.lead === "Blocked:" || summary.lead === "Failed:";
  return (
    <T variant="footnote" color="muted" numberOfLines={2} style={{ flexShrink: 1 }}>
      <T variant="footnote" color="ink" weight="700">
        {summary.lead}
      </T>
      {!!summary.detail && (isIssueSingle ? ` ${summary.detail}` : ` · ${summary.detail}`)}
    </T>
  );
}

export function TodoList({ todos, showSummary = false }: { todos: Todo[]; showSummary?: boolean }) {
  const { colors, dark } = useTheme();
  const hasBackdrop = usePrefs((prefs) => prefs.backdrop !== "clean");
  const runningCount = todos.filter((todo) => todo.status === "in_progress").length;

  const rowBackground = (status: Todo["status"]) => {
    if (status === "in_progress") return hasBackdrop ? tint(colors.accentSoft, dark ? 0.85 : 0.9) : colors.accentSoft;
    if (status === "blocked") return hasBackdrop ? tint(colors.warningSoft, dark ? 0.85 : 0.9) : colors.warningSoft;
    if (status === "failed") return hasBackdrop ? tint(colors.dangerSoft, dark ? 0.85 : 0.9) : colors.dangerSoft;
    return undefined;
  };

  return (
    <View style={showSummary ? { gap: space.xs } : undefined}>
      {showSummary && (
        <View style={{ paddingHorizontal: space.xs }}>
          <TodoSummaryLine todos={todos} />
        </View>
      )}
      <Group>
        {todos.map((todo) => {
          const highlighted = todo.status === "in_progress" || todo.status === "blocked" || todo.status === "failed";
          const current = todo.status === "in_progress";
          const statusLabel = todo.status.replace("_", " ");
          const a11yLabel =
            current && runningCount === 1 ? `${todo.title}, ${statusLabel}, current step` : `${todo.title}, ${statusLabel}`;
          return (
            <View
              key={todo.id}
              style={{
                minHeight: 48,
                paddingHorizontal: space.lg,
                paddingVertical: 10,
                flexDirection: "row",
                alignItems: "center",
                gap: space.md,
                backgroundColor: rowBackground(todo.status),
              }}
              accessibilityLabel={a11yLabel}
              accessibilityState={current ? { selected: true } : undefined}
            >
              <TodoMark status={todo.status} />
              <T
                variant="callout"
                weight={highlighted ? "700" : undefined}
                color={todo.status === "done" || todo.status === "cancelled" ? "muted" : "ink"}
                style={{ flex: 1, textDecorationLine: todo.status === "cancelled" ? "line-through" : "none" }}
              >
                {todo.title}
              </T>
              <StatusPill status={todo.status} />
            </View>
          );
        })}
      </Group>
    </View>
  );
}
