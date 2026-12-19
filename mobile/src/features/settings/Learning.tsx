// Settings › Chat › Learning on the phone, as on the computer (desktop/src/LearningSettings.tsx): Learn as you go and
// Show learning updates (off by default) as two independent switches, and the on-demand history with plain reasons,
// expandable details and Undo behind a confirm. Changes made offline wait on the phone and go when the computer is
// back (src/state/learning.ts). The computer's owner only.
import { useEffect, useState } from "react";
import { Alert, Pressable, View } from "react-native";
import { ChevronDown, ChevronRight, RotateCcw } from "lucide-react-native";
import type { BotLearning } from "@/link/types";
import { useBots, useHostCapability, useOnline, usePart } from "@/state/hooks";
import { api } from "@/state/link";
import { useApp } from "@/state/store";
import { learningHost } from "@/features/bots/upkeep";
import { changeLearning, loadLearning, shownValue, useLearning } from "@/state/learning";
import { Button, Group, Row, space, T, useTheme } from "@/ui";
import { historyRows, LEARNING_COPY, LEARNING_POLICY_CAP, policyAvailable, type HistoryRow } from "../../../../desktop/src/shared/learningConsent";

/** Whether Settings shows Learning: the computer has the policy in force and this person owns it. */
export function useLearningPolicy() {
  const cap = useHostCapability(LEARNING_POLICY_CAP);
  const owner = usePart("meta")?.you?.kind !== "member";
  const state = useLearning();
  useEffect(() => {
    if (cap && owner && !state.view) void loadLearning();
  }, [cap, owner, !state.view]);
  const available = cap && owner && policyAvailable(state.view);
  return { available, on: shownValue(state, "learn") === true, state };
}

export function LearningSwitches() {
  const { state } = useLearningPolicy();
  const learn = shownValue(state, "learn") ?? false;
  const updates = shownValue(state, "showUpdates") ?? false;
  const waiting = state.queue.length > 0;
  const online = useOnline();
  return (
    <View style={{ gap: space.md }}>
      <Group>
        <Row title={LEARNING_COPY.learn} subtitle={LEARNING_COPY.learnHelp} subtitleLines={3} toggled={learn} onToggle={(on) => void changeLearning("learn", on)} />
        <Row title={LEARNING_COPY.updates} subtitle={LEARNING_COPY.updatesHelp} subtitleLines={3} toggled={updates} onToggle={(on) => void changeLearning("showUpdates", on)} />
      </Group>
      {(waiting || !!state.message) && (
        <T variant="footnote" color="muted" accessibilityRole="text" accessibilityLiveRegion="polite" style={{ paddingHorizontal: space.xs }}>
          {waiting && !online ? "Saved on this phone. It goes to your computer when it's back." : waiting ? "Saving…" : state.message}
        </T>
      )}
      <LearningHistory />
    </View>
  );
}

/** The history, loaded when opened. */
export function LearningHistory() {
  const { colors } = useTheme();
  const bots = useBots();
  const online = useOnline();
  const [open, setOpen] = useState(false);
  const [views, setViews] = useState<Record<string, BotLearning>>();
  const [problem, setProblem] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const primary = useApp((s) => s.pairing?.serverId ?? null);
  // This computer's bots: the history and Undo are its owner's, as the policy is.
  const owned = bots.filter((b) => !b.hidden && learningHost(b, primary) === primary);
  const load = async () => {
    setProblem("");
    const entries = await Promise.all(owned.map(async (b) => [b.id, await api.botLearning(b.id).catch(() => null)] as const));
    setViews(Object.fromEntries(entries.filter((e): e is readonly [string, BotLearning] => !!e[1])));
  };
  useEffect(() => {
    if (open && !views && online) void load();
  }, [open, online]);
  const rows = views ? historyRows(owned.filter((b) => views[b.id]).map((b) => ({ id: b.id, name: b.name, history: views[b.id].history, proposals: views[b.id].proposals }))) : [];
  const undo = (row: HistoryRow) =>
    Alert.alert("Undo this change?", LEARNING_COPY.undoConfirm, [
      { text: "Cancel", style: "cancel" },
      {
        text: LEARNING_COPY.undo,
        onPress: async () => {
          if (!row.undo) return;
          setBusy(row.key);
          setProblem("");
          try {
            const next = await api.setBotLearning(row.botId, { undo: row.undo });
            setViews((v) => ({ ...v, [row.botId]: next }));
          } catch (error) {
            setProblem(error instanceof Error ? error.message : "That didn't work.");
            await load().catch(() => {});
          } finally {
            setBusy(null);
          }
        },
      },
    ]);
  return (
    <View style={{ gap: space.sm }}>
      <Group>
        <Row title={LEARNING_COPY.history} subtitle={LEARNING_COPY.historyHelp} trailing={open ? <ChevronDown size={16} color={colors.faint} /> : <ChevronRight size={16} color={colors.faint} />} onPress={() => setOpen(!open)} />
      </Group>
      {open && (
        <View style={{ gap: space.sm }}>
          {!!problem && <T variant="footnote" color="danger" accessibilityRole="alert">{problem}</T>}
          {!online && !views ? (
            <T variant="footnote" color="muted">Your computer is offline. The history shows when it's back.</T>
          ) : !views ? (
            <T variant="footnote" color="muted">Loading…</T>
          ) : !rows.length ? (
            <T variant="footnote" color="muted">{LEARNING_COPY.historyEmpty}</T>
          ) : (
            rows.map((row) => (
              <Group key={row.key}>
                <View style={{ padding: space.md, gap: space.xs }}>
                  <T variant="headline">{row.title}</T>
                  <T variant="footnote" color="muted">{[row.botName, new Date(row.at).toLocaleString(), row.status].join(" · ")}</T>
                  {!!row.reason && <T variant="subhead">{row.reason}</T>}
                  {(row.details.length > 0 || !!row.undoNote) && (
                    <Pressable accessibilityRole="button" accessibilityState={{ expanded: expanded === row.key }} onPress={() => setExpanded(expanded === row.key ? null : row.key)} style={{ minHeight: 44, justifyContent: "center" }}>
                      <T variant="footnote" color="muted">{expanded === row.key ? "Hide details" : "Details"}</T>
                    </Pressable>
                  )}
                  {expanded === row.key && (
                    <View style={{ gap: 4 }}>
                      {row.details.map((d) => (
                        <T key={d.label} variant="footnote"><T variant="footnote" color="muted">{d.label}: </T>{d.value}</T>
                      ))}
                      {!!row.undoNote && <T variant="footnote"><T variant="footnote" color="muted">Undo: </T>{row.undoNote}</T>}
                    </View>
                  )}
                  {!!row.undo && (
                    <Button title={LEARNING_COPY.undo} icon={RotateCcw} size="sm" variant="secondary" loading={busy === row.key} disabled={busy !== null || !online} onPress={() => undo(row)} />
                  )}
                </View>
              </Group>
            ))
          )}
        </View>
      )}
    </View>
  );
}
