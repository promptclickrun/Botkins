// Goals > Following up on the phone: the same rows, words and actions as the computer
// (desktop/src/FollowingUp.tsx, shared logic in desktop/src/shared/following.ts).
import { MenuView } from "@react-native-menu/menu";
import { BellOff, Check, Clock, ExternalLink, Link2, Target } from "lucide-react-native";
import { useEffect, useMemo, useRef, useState } from "react";
import { Alert, StyleSheet, View } from "react-native";
import type { ImprovementReadResult } from "../../../../desktop/src/shared/improvement";
import {
  changeLabel, eventLabel, FOLLOWING_EMPTY, followingCommand, followingError, followingView, pendingLabel, promoteToGoal, snoozeChoices, sourceLabel,
  DISCARD_NOTICE, DISCARD_WARNING, storageLabel, UNCONFIRMED_NOTICE,
  type FollowingChange, type FollowingView,
} from "../../../../desktop/src/shared/following";
import { call, outbox } from "./followingOutbox";
import { openChat } from "@/features/chat/navigate";
import type { BoardItem, Bot } from "@/link/types";
import { usePart } from "@/state/hooks";
import { api, createFollowingGoal } from "@/state/link";
import { showToast, useApp } from "@/state/store";
import { Badge, BotAvatar, Button, Group, Label, radius, Row, space, T, useTheme } from "@/ui";

type Detail = Extract<ImprovementReadResult, { type: "matter" }>;

export function FollowingUp({ bots, goals, openGoal }: { bots: Bot[]; goals: BoardItem[]; openGoal: (id: string) => void }) {
  const part = usePart("improvement");
  // Changes wait for a live sync with this computer, never a cached screen.
  const synced = useApp((state) => state.synced);
  const chats = usePart("chats");
  const { colors } = useTheme();
  const [openId, setOpenId] = useState("");
  const [detail, setDetail] = useState<Detail | null>(null);
  const [busy, setBusy] = useState(false);
  const [, setPending] = useState(0);
  useEffect(() => outbox.subscribe(() => setPending((n) => n + 1)), []);
  const hostRef = useRef(part?.hostId);
  hostRef.current = part?.hostId;
  const goalOptions = useMemo(() => goals.filter((g) => g.kind === "goal" && g.status === "open" && !g.parentGoalId).map((g) => ({ id: g.id, title: g.title })), [goals]);
  const named = useMemo(() => bots.map((b) => ({ id: b.id, name: b.name })), [bots]);
  const rows = useMemo(
    () => followingView(part, { bots: named, goals: goalOptions, now: Date.now(), hidden: outbox.hidden(part?.hostId) }),
    // The queue is a new array on each change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [part, named, goalOptions, outbox.entries],
  );
  const waiting = outbox.pending(part?.hostId);

  const revision = rows.find((r) => r.matterId === openId)?.revision;
  useEffect(() => {
    setDetail(null);
    if (!part || !openId) return;
    let alive = true;
    const hostId = part.hostId;
    api
      .improvementRead({ version: 1, hostId, type: "matter", matterId: openId })
      .then((res) => {
        if (alive && hostRef.current === hostId && "type" in res && res.type === "matter" && res.matterId === openId) setDetail(res);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [openId, part?.hostId, revision]);

  if (!part) return null;

  const change = async (row: FollowingView, next: FollowingChange, done: string) => {
    if (busy || !synced) return;
    setBusy(true);
    try {
      const result = await outbox.send(part.hostId, call, followingCommand(part, row, next));
      if (!result) showToast(outbox.kept() ? "Saved here. It reaches the computer when it is back." : storageLabel(outbox.storage) ?? "Not saved on this phone.", outbox.kept() ? "info" : "error");
      else if (result.status === "discarded") showToast(DISCARD_NOTICE, "info");
      else if (result.status === "unconfirmed") showToast(UNCONFIRMED_NOTICE, "error");
      else {
        const problem = followingError(result);
        showToast(problem ?? done, problem ? "error" : "success");
        if (!problem && (next.type === "handle" || next.type === "stop")) setOpenId("");
      }
    } finally {
      setBusy(false);
    }
  };
  const stop = (row: FollowingView) =>
    Alert.alert("Stop tracking " + row.what + "?", row.who + " won't check on it again. Its history stays.", [
      { text: "Cancel", style: "cancel" },
      { text: "Stop tracking", style: "destructive", onPress: () => void change(row, { type: "stop" }, "Stopped tracking") },
    ]);
  const promote = async (row: FollowingView) => {
    if (busy || !synced) return;
    setBusy(true);
    try {
      // The goal is made first, then linked through the queue: one watch, and never a second goal.
      const done = await promoteToGoal(part, row, outbox, { call, createGoal: () => createFollowingGoal(part.hostId, row.what) });
      showToast(done.message, done.state === "discarded" ? "info" : done.state === "failed" || done.state === "unknown" ? "error" : "success");
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e), "error");
    } finally {
      setBusy(false);
    }
  };

  const open = rows.find((r) => r.matterId === openId);
  const source = detail ? sourceLabel(detail.sourceId, chats ?? []) : null;
  const history = detail
    ? [...(detail.events ?? []).map((e) => ({ at: e.at, text: eventLabel(e, { bots: named, goals: goalOptions, now: Date.now() }) })),
       ...detail.history.map((h) => ({ at: h.at, text: h.summary }))].sort((a, b) => a.at - b.at)
    : [];
  return (
    <View style={{ gap: space.sm }} accessibilityLabel="Following up">
      <Label>Following up</Label>
      {!!storageLabel(outbox.storage) && (
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm }}>
          <T variant="footnote" color="warning" accessibilityRole="alert" style={{ flexShrink: 1 }}>{storageLabel(outbox.storage)}</T>
          {(outbox.storage === "unsaved" || outbox.storage === "unavailable") && (
            <Button title="Retry saving" variant="ghost" size="sm" onPress={() => void outbox.restore()} />
          )}
        </View>
      )}
      {waiting.length > 0 && (
        <View style={{ gap: space.xs }} accessibilityLiveRegion="polite">
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm }}>
            <T variant="footnote" color="muted" style={{ flexShrink: 1 }}>{pendingLabel(waiting)}</T>
            <Button title="Retry" variant="ghost" size="sm" disabled={!synced} onPress={() => void outbox.flush(part.hostId, call)} />
          </View>
          {waiting.map((e) => (
            <View key={e.cmd.idempotencyKey} style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
              <T variant="caption" color="muted" style={{ flex: 1 }} numberOfLines={2}>
                {changeLabel(e.cmd, rows) + (e.tries > 0 ? " · tried " + e.tries + (e.tries === 1 ? " time" : " times") : "")}
              </T>
              <Button
                title="Discard"
                variant="ghost"
                size="sm"
                onPress={() =>
                  Alert.alert("Discard this change?", changeLabel(e.cmd, rows) + "\n\n" + DISCARD_WARNING, [
                    { text: "Keep", style: "cancel" },
                    { text: "Discard", style: "destructive", onPress: () => void outbox.discard(e.cmd.idempotencyKey, e.hostId) },
                  ])
                }
              />
            </View>
          ))}
        </View>
      )}
      {!rows.length ? (
        <T variant="footnote" color="muted">{FOLLOWING_EMPTY}</T>
      ) : (
        <Group inset={space.lg + 30 + space.md}>
          {rows.map((row) => (
            <Row
              key={row.matterId}
              leading={<BotAvatar bot={bots.find((b) => b.id === row.botId)} size={30} badge={false} />}
              title={row.what}
              titleLines={2}
              subtitle={row.who + " · " + row.next + " · " + row.when}
              subtitleLines={2}
              trailing={<Badge label={row.state} tone={row.tone} />}
              chevron
              onPress={() => setOpenId(openId === row.matterId ? "" : row.matterId)}
            />
          ))}
        </Group>
      )}
      {open && (
        <View style={{ gap: space.md, padding: space.lg, borderRadius: radius.lg, backgroundColor: colors.surface, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.line }}>
          <T variant="headline">{open.what}</T>
          <Fact label="Who" value={open.who} />
          <Fact label="Next" value={open.next} />
          <Fact label="When" value={open.when + " · " + open.state} />
          {source?.chatId && (chats ?? []).some((c) => c.id === source.chatId) ? (
            <Button title={source.label} icon={ExternalLink} variant="ghost" size="sm" onPress={() => openChat(source.chatId!)} style={{ alignSelf: "flex-start" }} />
          ) : (
            <Fact label="Source" value={source?.label ?? "…"} />
          )}
          {open.goalId && (
            <Button title={open.goalTitle ?? "Linked goal"} icon={Target} variant="ghost" size="sm" onPress={() => openGoal(open.goalId!)} style={{ alignSelf: "flex-start" }} />
          )}
          {history.length > 0 && (
            <View style={{ gap: 2 }} accessibilityLabel="History">
              {history.map((h, i) => (
                <T key={i} variant="caption" color="muted">
                  {new Date(h.at).toLocaleDateString(undefined, { month: "short", day: "numeric" }) + "  " + h.text}
                </T>
              ))}
            </View>
          )}
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
            <MenuView
              title="Snooze until"
              actions={snoozeChoices(Date.now()).map((c) => ({ id: c.id, title: c.label }))}
              onPressAction={({ nativeEvent }) => {
                const choice = snoozeChoices(Date.now()).find((c) => c.id === nativeEvent.event);
                if (choice) void change(open, { type: "snooze", nextCheckAt: choice.at }, "Snoozed");
              }}
            >
              <Button title="Snooze" icon={Clock} variant="secondary" size="sm" disabled={busy || !synced} />
            </MenuView>
            <Button title="Mark handled" icon={Check} size="sm" disabled={busy || !synced} onPress={() => void change(open, { type: "handle" }, "Marked handled")} />
            <MenuView
              title="Link to a goal"
              actions={[{ id: "", title: "No goal", state: open.goalId ? "off" : "on" }, ...goalOptions.map((g) => ({ id: g.id, title: g.title, state: (open.goalId === g.id ? "on" : "off") as "on" | "off" }))]}
              onPressAction={({ nativeEvent }) => void change(open, { type: "linkGoal", goalId: nativeEvent.event || null }, nativeEvent.event ? "Linked to the goal" : "Unlinked")}
            >
              <Button title="Link goal" icon={Link2} variant="secondary" size="sm" disabled={busy || !synced} />
            </MenuView>
            {!open.goalId && outbox.promotionUnknown(part.hostId, open.matterId) && (
              <Button title="A goal may exist. Checked, try again" variant="ghost" size="sm" onPress={() => void outbox.forgetPromotion(part.hostId, open.matterId)} />
            )}
            {!open.goalId && !outbox.linking(part.hostId, open.matterId) && !outbox.promotionUnknown(part.hostId, open.matterId) && <Button title="Make it a goal" icon={Target} variant="secondary" size="sm" disabled={busy || !synced} onPress={() => void promote(open)} />}
            <Button title="Stop tracking" icon={BellOff} variant="ghost" size="sm" disabled={busy || !synced} onPress={() => stop(open)} />
          </View>
        </View>
      )}
    </View>
  );
}

function Fact({ label, value }: { label: string; value: string }) {
  return (
    <View style={{ flexDirection: "row", gap: space.md }}>
      <T variant="footnote" weight="600" color="muted" style={{ width: 56 }}>{label}</T>
      <T variant="footnote" style={{ flex: 1 }}>{value}</T>
    </View>
  );
}
