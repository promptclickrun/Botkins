// What the bots ran lately, on each bot's page (view=activity).
import { openChat } from "@/features/chat/navigate";
import { useLocalSearchParams } from "expo-router";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { View } from "react-native";
import type { Bot, RunSummary } from "@/link/types";
import { IconStack, ShimmerLabel } from "@/features/chat/ActivityWidgets";
import { formatFeedWork } from "@/features/chat/activityModel";
import { BotActivityItem } from "@/features/bots/BotActivityItem";
import { buildBotActivity } from "@/features/bots/botSettingsGroups";
import { FaceSection } from "@/features/bots/FaceScroll";
import { OldLink } from "@/features/bots/OldLink";
import { useBots, useChats, usePart, useRoutines, useSettings, useReady } from "@/state/hooks";
import { useApp } from "@/state/store";
import { ago } from "@/state/time";
import { useAppActive } from "@/state/useAppActive";
import { BotAvatar, Button, Chip, Group, Label, Loading, Segmented, space, T, Tap, useOnShow, useTheme } from "@/ui";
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

/** The latest 40 runs; a tap opens the run's chat. On one bot's page its own rows don't repeat its name. */
export function ActivityList({ botId: only }: { botId?: string }) {
  const inView = useAppActive(useOnShow());
  // Keep the rows in place for navigation. A covered list only needs the current runs when it comes back.
  const covered = useMemo(() => inView ? undefined : useApp.getState().parts.runs, [inView]);
  const every = useApp((state) => inView ? state.parts.runs : covered) ?? [];
  const meta = usePart("meta");
  const team = usePart("team");
  const phones = usePart("phones");
  const settings = useSettings();
  const chats = useChats();
  const allBots = useBots();
  const bots = useMemo(() => new Map<string, Bot>(allBots.map((bot) => [bot.id, bot])), [allBots]);
  const chatBot = useMemo(() => new Map(chats.map((chat) => [chat.id, chat.botId])), [chats]);
  const own = useMemo(() => new Set(only ? chats.filter((chat) => chat.botId === only || chat.botIds?.includes(only)).map((chat) => chat.id) : []), [chats, only]);
  const runs = only ? every.filter((run) => own.has(run.chatId)) : every;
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
        return <RunRow key={run.id} run={run} name={botId && botId !== only ? bots.get(botId)?.name : undefined} when={ago(run.time)} chip={chip} pulse={inView && run.status === "Working"} />;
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

/** One bot's runs and workers, with what waits or streams without a run yet, and its next routines (view=activity). */
export function BotActivity({ bot, item }: { bot: Bot; item?: string }) {
  const synced = useReady();
  const runs = usePart("runs");
  const live = usePart("live");
  const chats = useChats();
  const routines = useRoutines();
  const every = useChildWork();
  const workers = useMemo(() => every?.filter((row) => row.botId === bot.id), [every, bot.id]);
  const [view, setView] = useState<"runs" | "workers">("runs");
  const { active, upcoming } = useMemo(() => buildBotActivity({ botId: bot.id, runs, live, chats, routines }), [bot.id, runs, live, chats, routines]);
  const waiting = active.filter((row) => !row.id.startsWith("run:"));
  const named = item ? runs?.find((run) => run.id === item) : undefined;
  const opened = useRef(false);
  useEffect(() => {
    if (!named || opened.current) return;
    opened.current = true;
    openChat(named.chatId);
  }, [named]);
  if (!synced) return <Loading />;
  return (
    <>
      {!!item && !!runs && !named && <T variant="callout" color="muted">This run isn’t here any more. The latest ones are below.</T>}
      {workers && (
        <Segmented options={[{ value: "runs", label: "Requests" }, { value: "workers", label: workingCount(workers) ? "Agents · " + workingCount(workers) : "Agents" }]} value={view} onChange={setView} />
      )}
      {workers && view === "workers" ? <WorkersList list={workers} /> : (
        <>
          {waiting.length > 0 && <FaceSection title="Now">{waiting.map((row) => <BotActivityItem key={row.id} item={row} />)}</FaceSection>}
          {upcoming.length > 0 && <FaceSection title="Upcoming">{upcoming.map((row) => <BotActivityItem key={row.id} item={row} />)}</FaceSection>}
          <ActivityList botId={bot.id} />
        </>
      )}
    </>
  );
}

/** The old page of every run: a run is on the page of the bot that ran it. */
export default function Activity() {
  const { item } = useLocalSearchParams<{ item?: string }>();
  return <OldLink title="Activity" link={{ kind: "activity", ...(item && { runId: item }) }} />;
}
