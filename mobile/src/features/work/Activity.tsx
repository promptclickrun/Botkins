// What the bots ran lately: Work's Activity page (the icon left of the plus), and the whole of Work
// for a team member whose role has no routines.
import { openChat } from "@/features/chat/navigate";
import { memo, useMemo, useState } from "react";
import { View } from "react-native";
import type { Bot, RunSummary } from "@/link/types";
import { IconStack, ShimmerLabel } from "@/features/chat/ActivityWidgets";
import { formatFeedWork } from "@/features/chat/activityModel";
import { useBots, useChats, usePart, useSettings, useReady } from "@/state/hooks";
import { useApp } from "@/state/store";
import { ago } from "@/state/time";
import { useAppActive } from "@/state/useAppActive";
import { BotAvatar, Button, Chip, Group, Label, Loading, Page, Segmented, space, T, Tap, useOnShow, useTheme } from "@/ui";
import { childWorkGroups, elapsedWords, isWorking, latestWords, modelWords, statusWords, workingCount, type ChildWorkFilter, type ChildWorkRow } from "@/features/chat/childWork";
import { confirmStop } from "@/features/chat/CrewCard";
import { useElapsedClock } from "@/features/chat/useElapsedClock";
import { openWorker, useChildWork, WorkerMark } from "@/features/chat/workers";
import { RunIcon } from "./bits";
import { buildNotifyTargetView, runNotifyChip } from "./notifyTargets";

type RunRowProps = { run: RunSummary; name?: string; when: string; chip: string | null; pulse: boolean };

/** A progress update keeps the other runs' references, so their rows can skip this render. */
const RunRow = memo(function RunRow({ run, name, when, chip, pulse }: RunRowProps) {
  const { colors, control } = useTheme();
  // The icon says how it went; the words say it too when it didn't simply finish.
  const status = run.status === "Completed" ? undefined : run.status === "Needs you" ? "Failed" : run.status;
  const subtitle = [status, name, when, run.trigger === "scheduled" ? "Scheduled" : undefined, chip].filter(Boolean).join(" · ");
  const work = formatFeedWork(run);
  return (
    <Tap
      onPress={() => openChat(run.chatId)}
      sink={1}
      feel="select"
      hitSlop={0}
      accessibilityLabel={[run.title || "Run", work.summary, subtitle].filter(Boolean).join(", ")}
      style={{
        minHeight: control.row,
        paddingHorizontal: space.lg,
        paddingVertical: 11,
        flexDirection: "row",
        alignItems: "center",
        gap: space.md,
      }}
    >
      <RunIcon status={run.status} />
      <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
        <T variant="callout" weight="500" color="ink" numberOfLines={1}>
          {run.title || "Run"}
        </T>
        {(work.kinds.length > 0 || !!work.summary) && (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6, minWidth: 0 }}>
            {work.kinds.length > 0 && <IconStack kinds={work.kinds} ringColor={colors.surface} size={11} badgeSize={19} />}
            {!!work.summary && (
              <ShimmerLabel
                active={pulse}
                text={work.summary}
                variant="footnote"
                color={run.status === "Needs you" ? "danger" : "ink2"}
                numberOfLines={1}
                style={{ flexShrink: 1 }}
              />
            )}
          </View>
        )}
        <T variant="caption" color="muted" numberOfLines={1}>
          {subtitle}
        </T>
      </View>
    </Tap>
  );
});

/** The latest 40 runs; a tap opens the run's chat. */
export function ActivityList() {
  const inView = useAppActive(useOnShow());
  // Keep the rows in place for navigation. A covered list only needs the current runs when it comes back.
  const covered = useMemo(() => inView ? undefined : useApp.getState().parts.runs, [inView]);
  const runs = useApp((state) => inView ? state.parts.runs : covered) ?? [];
  const meta = usePart("meta");
  const team = usePart("team");
  const phones = usePart("phones");
  const settings = useSettings();
  const chats = useChats();
  const allBots = useBots();
  const bots = useMemo(() => new Map<string, Bot>(allBots.map((bot) => [bot.id, bot])), [allBots]);
  const chatBot = useMemo(() => new Map(chats.map((chat) => [chat.id, chat.botId])), [chats]);
  if (runs.length === 0)
    return (
      <T variant="callout" color="muted" center style={{ paddingVertical: space.huge }}>
        No activity yet
      </T>
    );
  return (
    <Group>
      {runs.slice(0, 40).map((run) => {
        const botId = chatBot.get(run.chatId);
        const chip = run.notifyTargets ? runNotifyChip(run.notifyTargets, buildNotifyTargetView({ meta, team, phones, settings, botId: botId ?? null })) : null;
        return <RunRow key={run.id} run={run} name={botId ? bots.get(botId)?.name : undefined} when={ago(run.time)} chip={chip} pulse={inView && run.status === "Working"} />;
      })}
    </Group>
  );
}

/** Activity's Workers view ("child-work-v1"): each bot, then its subagents and teammates, with Stop and a tap to open one. */
export function WorkersList({ list }: { list: ChildWorkRow[] }) {
  const [filter, setFilter] = useState<ChildWorkFilter>("working");
  const allBots = useBots();
  const chats = useChats();
  const onShow = useOnShow();
  const now = useElapsedClock(onShow && workingCount(list) > 0);
  const groups = childWorkGroups(list, filter);
  const title = (id: string) => chats.find((chat) => chat.id === id)?.title || "Chat";
  return (
    <View style={{ gap: space.md }}>
      <View style={{ flexDirection: "row", gap: space.sm }}>
        <Chip label={"Running · " + workingCount(list)} selected={filter === "working"} onPress={() => setFilter("working")} />
        <Chip label={"Last day · " + list.length} selected={filter === "recent"} onPress={() => setFilter("recent")} />
      </View>
      {groups.length === 0 ? (
        <T variant="callout" color="muted" center style={{ paddingVertical: space.huge }}>
          {filter === "working" ? "No subagent or teammate is working now." : "No subagent or teammate worked in the last day."}
        </T>
      ) : (
        groups.map((group) => {
          const bot = allBots.find((one) => one.id === group.botId);
          return (
            <View key={group.botId || "none"}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.xs, paddingBottom: space.xs }}>
                {bot && <BotAvatar bot={bot} size={20} animated={false} />}
                <Label style={{ paddingHorizontal: 0 }}>{bot?.name ?? "A bot that is gone"}</Label>
              </View>
              <Group>
                {group.rows.map((row) => (
                  <Tap key={row.id} onPress={() => openWorker(row)} sink={1} feel="select" hitSlop={0} accessibilityLabel={[row.label, statusWords[row.status], modelWords(row), latestWords(row)].join(", ")}
                    style={{ paddingHorizontal: space.lg, paddingVertical: 11, flexDirection: "row", alignItems: "center", gap: space.md }}>
                    <WorkerMark row={row} bots={allBots} size={24} />
                    <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                      <T variant="callout" weight="600" numberOfLines={1}>{row.label}</T>
                      <T variant="footnote" color={row.status === "waiting" ? "warning" : row.status === "failed" ? "danger" : "muted"} numberOfLines={1}>
                        {statusWords[row.status] + " · " + elapsedWords(row, now) + " · " + modelWords(row)}
                      </T>
                      <T variant="footnote" color="muted" numberOfLines={1}>{latestWords(row) + " · " + title(row.chatId)}</T>
                    </View>
                    {row.stoppable && isWorking(row) && <Button title="Stop" size="sm" variant="secondary" onPress={() => confirmStop(row.chatId, row.id, row.label, row.kind === "mcp" ? "mcp" : "helper")} />}
                  </Tap>
                ))}
              </Group>
            </View>
          );
        })
      )}
    </View>
  );
}

export default function Activity({ dock = false }: { dock?: boolean } = {}) {
  const synced = useReady();
  const workers = useChildWork();
  const [view, setView] = useState<"runs" | "workers">("runs");
  if (!synced) return <Page destination tab={dock} title="Activity"><Loading /></Page>;
  return (
    <Page destination tab={dock} title="Activity" viewKey={view} pinned={workers && (
      <Segmented options={[{ value: "runs", label: "Requests" }, { value: "workers", label: workingCount(workers) ? "Workers · " + workingCount(workers) : "Workers" }]} value={view} onChange={setView} />
    )}>
      {workers && view === "workers" ? <WorkersList list={workers} /> : <ActivityList />}
    </Page>
  );
}
