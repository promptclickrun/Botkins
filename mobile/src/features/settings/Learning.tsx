// Settings › Chat › Learning on the phone, as on the computer (desktop/src/LearningSettings.tsx), for the computer
// Settings is for and no other: Learn as you go and Show learning updates (off by default) as two independent
// switches, and the on-demand history with plain reasons, expandable details and Undo behind a confirm. Changes
// made offline wait on the phone and go when that computer is back (src/state/learning.ts). The owner's only.
import { useEffect, useRef, useState } from "react";
import { Alert, Pressable, View } from "react-native";
import { ChevronDown, ChevronRight, RotateCcw } from "lucide-react-native";
import type { BotLearning } from "@/link/types";
import { learningHost } from "@/features/bots/upkeep";
import { useBots, useHostCapability, useHostMember } from "@/state/hooks";
import { callHost } from "@/state/link";
import { changeLearning, learningReady, loadLearning, retryLearning, shownValue, useLearning } from "@/state/learning";
import { useApp } from "@/state/store";
import { activeSettingsHostId, parseScopedId } from "@/state/unified";
import { Button, Group, Row, space, T, useTheme } from "@/ui";
import { historyRows, LEARNING_COPY, LEARNING_POLICY_CAP, policyAvailable, type HistoryRow } from "../../../../desktop/src/shared/learningConsent";

/** The computer Settings is for. */
export function useSettingsHost(): string | null {
  return useApp((s) => activeSettingsHostId({ unified: s.unified, settingsHost: s.settingsHostId, primaryHostId: s.pairing?.serverId ?? null }));
}

/** Whether Settings shows Learning: that computer has the policy in force and this person owns it. */
export function useLearningPolicy() {
  const host = useSettingsHost();
  const cap = useHostCapability(LEARNING_POLICY_CAP);
  const member = useHostMember();
  const state = useLearning((s) => (host ? s.hosts[host] : undefined));
  const ready = useApp(() => (host ? learningReady(host) : false));
  // Another device's answer or switch refetches through the owner-only marker (src/state/learning.ts).
  useEffect(() => {
    if (host && cap && !member && ready) void loadLearning(host);
  }, [host, cap, member, ready]);
  const available = !!host && cap && !member && !!state && policyAvailable(state.view);
  // The computer holds its learning record for recovery: its message shows instead of any switch, old or new.
  const view = state?.view;
  const recovery = !!host && cap && !member && view && view.available === false && view.recovery ? view.recovery.message : null;
  return { host, available, recovery, on: !!state && shownValue(state, "learn") === true, state };
}

export function LearningSwitches() {
  const { host, state } = useLearningPolicy();
  if (!host || !state) return null;
  const learn = shownValue(state, "learn") ?? false;
  const updates = shownValue(state, "showUpdates") ?? false;
  const waiting = state.queue.length > 0;
  const ready = learningReady(host);
  const kept = state.durable ? "Saved on this phone. It goes to your computer when it's back." : "Not saved on this phone yet. Keep Botkins open until your computer is back.";
  const note = waiting && state.held ? state.held + (state.durable ? "" : " " + kept) : waiting && !ready ? kept : waiting ? "Saving…" : state.message;
  return (
    <View style={{ gap: space.md }}>
      <Group>
        <Row title={LEARNING_COPY.learn} subtitle={LEARNING_COPY.learnHelp} subtitleLines={3} toggled={learn} onToggle={(on) => void changeLearning(host, "learn", on)} />
        <Row title={LEARNING_COPY.updates} subtitle={LEARNING_COPY.updatesHelp} subtitleLines={3} toggled={updates} onToggle={(on) => void changeLearning(host, "showUpdates", on)} />
      </Group>
      {!!note && (
        <T variant="footnote" color={waiting && state.held ? "danger" : "muted"} accessibilityRole="text" accessibilityLiveRegion="polite" style={{ paddingHorizontal: space.xs }}>{note}</T>
      )}
      {waiting && !!state.held && ready && <Button title="Try again" size="sm" variant="secondary" onPress={() => void retryLearning(host)} />}
      <LearningHistory host={host} />
    </View>
  );
}

/** The history of one computer's agents, loaded when opened. A failed read says so; it never reads as empty. */
export function LearningHistory({ host }: { host: string }) {
  const { colors } = useTheme();
  const bots = useBots();
  const primary = useApp((s) => s.pairing?.serverId ?? null);
  const ready = useApp(() => learningReady(host));
  const [open, setOpen] = useState(false);
  const [views, setViews] = useState<Record<string, BotLearning>>();
  const [failed, setFailed] = useState(0);
  const [problem, setProblem] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  // A read that comes back after Settings moved to another computer is dropped.
  const current = useRef(host);
  current.current = host;
  useEffect(() => {
    setViews(undefined);
    setFailed(0);
    setProblem("");
  }, [host]);
  // This computer's bots only, with the ids that computer knows.
  const owned = bots.filter((b) => !b.hidden && learningHost(b, primary) === host);
  const raw = (id: string) => parseScopedId(id)?.rawId ?? id;
  const load = async () => {
    const asked = host;
    setProblem("");
    const entries = await Promise.all(owned.map(async (b) => [b.id, await callHost<BotLearning>(asked, "botLearning", raw(b.id)).catch(() => null)] as const));
    if (current.current !== asked) return;
    setFailed(entries.filter((e) => !e[1]).length);
    setViews(Object.fromEntries(entries.filter((e): e is readonly [string, BotLearning] => !!e[1])));
  };
  useEffect(() => {
    if (open && !views && ready) void load();
  }, [open, ready, !views]);
  const rows = views ? historyRows(owned.filter((b) => views[b.id]).map((b) => ({ id: b.id, name: b.name, history: views[b.id].history, proposals: views[b.id].proposals, repairs: views[b.id].repairs }))) : [];
  const undo = (row: HistoryRow) =>
    Alert.alert("Undo this change?", LEARNING_COPY.undoConfirm, [
      { text: "Cancel", style: "cancel" },
      {
        text: LEARNING_COPY.undo,
        onPress: async () => {
          if (!row.undo) return;
          const asked = host;
          setBusy(row.key);
          setProblem("");
          try {
            const next = await callHost<BotLearning>(asked, "setBotLearning", raw(row.botId), { undo: row.undo });
            if (current.current === asked) setViews((v) => ({ ...v, [row.botId]: next }));
          } catch (error) {
            if (current.current !== asked) return;
            setProblem(error instanceof Error ? error.message : "That didn't work.");
            await load().catch(() => {});
          } finally {
            setBusy(null);
          }
        },
      },
    ]);
  const allFailed = !!views && failed > 0 && Object.keys(views).length === 0;
  return (
    <View style={{ gap: space.sm }}>
      <Group>
        <Row title={LEARNING_COPY.history} subtitle={LEARNING_COPY.historyHelp} trailing={open ? <ChevronDown size={16} color={colors.faint} /> : <ChevronRight size={16} color={colors.faint} />} onPress={() => setOpen(!open)} />
      </Group>
      {open && (
        <View style={{ gap: space.sm }}>
          {!!problem && <T variant="footnote" color="danger" accessibilityRole="alert">{problem}</T>}
          {failed > 0 && (
            <View style={{ gap: space.xs }}>
              <T variant="footnote" color="danger" accessibilityRole="alert">{LEARNING_COPY.historyFailed}</T>
              <Button title="Try again" size="sm" variant="secondary" onPress={() => { setViews(undefined); void load(); }} />
            </View>
          )}
          {!ready && !views ? (
            <T variant="footnote" color="muted">Your computer is offline. The history shows when it's back.</T>
          ) : !views ? (
            <T variant="footnote" color="muted">Loading…</T>
          ) : allFailed ? null : !rows.length ? (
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
                    <Button title={LEARNING_COPY.undo} icon={RotateCcw} size="sm" variant="secondary" loading={busy === row.key} disabled={busy !== null || !ready} onPress={() => undo(row)} />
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
