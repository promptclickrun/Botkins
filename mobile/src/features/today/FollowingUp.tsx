// Goals > Following up on the phone: the same rows, words and actions as the computer
// (desktop/src/FollowingUp.tsx, shared logic in desktop/src/shared/following.ts).
import { MenuView } from "@react-native-menu/menu";
import { BellOff, Check, Clock, ExternalLink, Link2, Target } from "lucide-react-native";
import { useEffect, useMemo, useRef, useState } from "react";
import { Alert, StyleSheet, View } from "react-native";
import type { ImprovementCommand, ImprovementReadResult } from "../../../../desktop/src/shared/improvement";
import {
  eventLabel, FOLLOWING_EMPTY, FollowingOutbox, followingCommand, followingError, followingView, snoozeChoices, sourceLabel,
  type FollowingChange, type FollowingView,
} from "../../../../desktop/src/shared/following";
import { openChat } from "@/features/chat/navigate";
import type { BoardItem, Bot } from "@/link/types";
import { usePart, useReady } from "@/state/hooks";
import { api } from "@/state/link";
import { showToast } from "@/state/store";
import { Badge, BotAvatar, Button, Group, Label, radius, Row, space, T, useTheme } from "@/ui";

type Detail = Extract<ImprovementReadResult, { type: "matter" }>;
// Changes that could not reach the computer yet: sent again, with their keys, on the next sync.
const outbox = new FollowingOutbox();
const call = (cmd: ImprovementCommand) => api.improvementMutate(cmd);

export function FollowingUp({ bots, goals, openGoal }: { bots: Bot[]; goals: BoardItem[]; openGoal: (id: string) => void }) {
  const part = usePart("improvement");
  const synced = useReady();
  const chats = usePart("chats");
  const { colors } = useTheme();
  const [openId, setOpenId] = useState("");
  const [detail, setDetail] = useState<Detail | null>(null);
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState(0);
  const hostRef = useRef(part?.hostId);
  hostRef.current = part?.hostId;
  const goalOptions = useMemo(() => goals.filter((g) => g.kind === "goal" && g.status === "open" && !g.parentGoalId).map((g) => ({ id: g.id, title: g.title })), [goals]);
  const named = useMemo(() => bots.map((b) => ({ id: b.id, name: b.name })), [bots]);
  const rows = useMemo(
    () => followingView(part, { bots: named, goals: goalOptions, now: Date.now(), hidden: outbox.hidden() }),
    // `pending` changes when the outbox does.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [part, named, goalOptions, pending],
  );

  // Writes wait for sync; each new sync sends what is still waiting, exactly as it was.
  useEffect(() => {
    if (!synced || !part || !outbox.pending.size) return;
    void outbox.flush(call).then(() => setPending(outbox.pending.size));
  }, [synced, part]);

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
      const result = await outbox.send(call, followingCommand(part, row, next));
      if (!result) showToast("Saved here. It reaches the computer when it is back.");
      else {
        const problem = followingError(result);
        showToast(problem ?? done, problem ? "error" : "success");
        if (!problem && (next.type === "handle" || next.type === "stop")) setOpenId("");
      }
    } finally {
      setBusy(false);
      setPending(outbox.pending.size);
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
      // The goal is made first, then linked: the follow-up keeps its one check, with no second watcher.
      const goal = await api.goalCreate({ title: row.what, category: "other" });
      const result = await outbox.send(call, followingCommand(part, row, { type: "linkGoal", goalId: goal.id }));
      const problem = result && followingError(result);
      showToast(problem ?? "Made a goal and linked it", problem ? "error" : "success");
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e), "error");
    } finally {
      setBusy(false);
      setPending(outbox.pending.size);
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
            {!open.goalId && <Button title="Make it a goal" icon={Target} variant="secondary" size="sm" disabled={busy || !synced} onPress={() => void promote(open)} />}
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
