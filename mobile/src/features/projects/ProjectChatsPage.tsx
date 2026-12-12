// Project subpage: Chats (search, Active / This week / Earlier groups, 20-item paging,
// hold menu & swipe left to remove from project, + header button to add existing chats).
import { router, Stack, useLocalSearchParams } from "expo-router";
import { MessagesSquare, Plus } from "lucide-react-native";
import { useCallback, useMemo, useState } from "react";
import { Alert, I18nManager, useWindowDimensions, View } from "react-native";
import { GestureDetector, GestureStateManager, usePanGesture } from "react-native-gesture-handler";
import Animated, { useAnimatedStyle, useReducedMotion, useSharedValue, withSpring, withTiming } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { openChat } from "@/features/chat/navigate";
import type { Bot, ChatSummary, Project } from "@/link/types";
import { useBots, useChats, usePart } from "@/state/hooks";
import { useProjectLive } from "./useProjectLive";
import { api, attempt } from "@/state/link";
import { usePrefs } from "@/state/prefs";
import { useApp } from "@/state/store";
import { ago } from "@/state/time";
import {
  Badge,
  BotAvatar,
  Button,
  EDGE_SWIPE,
  EDGE_SWIPE_ZONE,
  edgeSafeHitSlop,
  EmptyState,
  Field,
  Group,
  HoldMenu,
  IconButton,
  isInEdgeZone,
  Label,
  Loading,
  Page,
  radius,
  Row,
  space,
  T,
  trailingDirection,
} from "@/ui";
import { chatActiveStatus, groupProjectChats, PAGE_SIZE, projectChats } from "./logic";
import { taskChatIds, THREAD_FILTERS, threadMatches, type ThreadFilter } from "./coordinator";
import { Chip } from "@/ui";
import { useCapability } from "@/state/hooks";

function SwipeableProjectChatRow({
  chat,
  bot,
  project,
  status,
  revealed,
  onReveal,
  onRemove,
}: {
  chat: ChatSummary;
  bot?: Bot;
  project: Project;
  status: "needs-you" | "working" | null;
  revealed: boolean;
  onReveal: (open: boolean) => void;
  onRemove: () => void;
}) {
  const { width: windowWidth } = useWindowDimensions();
  const reduceMotion = !!useReducedMotion();
  const rtl = I18nManager.isRTL;
  const revealDir = trailingDirection(rtl);
  const translateX = useSharedValue(0);
  const toggleReveal = useCallback(() => onReveal(!revealed), [onReveal, revealed]);
  const pan = usePanGesture({
    hitSlop: edgeSafeHitSlop(),
    activeOffsetX: revealDir > 0 ? 12 : -12,
    failOffsetX: revealDir > 0 ? -EDGE_SWIPE.FAIL_OPPOSITE_X : EDGE_SWIPE.FAIL_OPPOSITE_X,
    failOffsetY: [-10, 10],
    onTouchesDown: (event) => {
      "worklet";
      const touch = event.allTouches[0];
      if (touch && isInEdgeZone(touch.absoluteX, windowWidth, EDGE_SWIPE_ZONE)) {
        GestureStateManager.fail(event.handlerTag);
      }
    },
    onUpdate: (event) => {
      "worklet";
      const inward = Math.max(0, Math.min(72, event.translationX * revealDir));
      translateX.value = inward * revealDir;
    },
    onDeactivate: (event) => {
      "worklet";
      if (!event.canceled && event.translationX * revealDir > 36) {
        scheduleOnRN(toggleReveal);
      }
      translateX.value = reduceMotion
        ? withTiming(0, { duration: 120 })
        : withSpring(0, { damping: 20, stiffness: 280 });
    },
    onFinalize: () => {
      "worklet";
      translateX.value = reduceMotion
        ? withTiming(0, { duration: 120 })
        : withSpring(0, { damping: 20, stiffness: 280 });
    },
  });
  const animatedStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: translateX.value }],
  }));

  // A worktree thread's branch, and a thread the coordinator started ("project-coordinator-v1").
  const subtitle = [chat.thread?.by === "coordinator" ? "Coordinator" : undefined, bot?.name, chat.job?.branch ?? (chat.job?.where === "checkout" ? "Your checkout" : undefined), ago(chat.time)].filter(Boolean).join(" · ");
  const badge =
    status === "needs-you" ? (
      <Badge label="Needs you" tone="warning" />
    ) : status === "working" ? (
      <Badge label="Working" tone="accent" />
    ) : chat.job?.setup === "failed" ? (
      <Badge label="Setup failed" tone="danger" />
    ) : chat.job?.state === "brought-in" ? (
      <Badge label="Brought in" tone="success" />
    ) : undefined;

  return (
    <HoldMenu
      actions={[{ id: "remove", title: "Remove from project", image: "folder.badge.minus" }]}
      onPressAction={({ nativeEvent }) => {
        if (nativeEvent.event === "remove") onRemove();
      }}
    >
      <GestureDetector gesture={pan}>
        <Animated.View style={animatedStyle}>
          <Row
            leading={<BotAvatar bot={bot ?? { id: chat.botId }} size={36} badge={false} />}
            title={chat.title || bot?.name || "Chat"}
            subtitle={subtitle}
            trailing={
              revealed ? (
                <Button
                  title="Remove"
                  variant="danger"
                  size="sm"
                  style={{ borderRadius: radius.pill }}
                  onPress={onRemove}
                />
              ) : (
                badge
              )
            }
            chevron={!revealed}
            onPress={() => {
              if (revealed) {
                onReveal(false);
                return;
              }
              openChat(chat.id);
            }}
          />
        </Animated.View>
      </GestureDetector>
    </HoldMenu>
  );
}

export function ProjectChatsContent({ project }: { project: Project }) {
  const chats = useChats();
  const live = useProjectLive(usePart("live"));
  const allBots = useBots();
  const bots = useMemo(() => new Map(allBots.map((bot) => [bot.id, bot])), [allBots]);
  const hasBackdrop = usePrefs((prefs) => prefs.backdrop !== "clean");
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [revealedId, setRevealedId] = useState<string | null>(null);

  // Threads filters ("project-coordinator-v1"): All, Mine, Coordinator-made and Tasks, as on the computer.
  const filtersOn = useCapability("project-coordinator-v1");
  const tasks = usePart("tasks");
  const [filter, setFilter] = useState<ThreadFilter>("all");
  const all = useMemo(() => projectChats(chats, project.id), [chats, project.id]);
  const taskChats = useMemo(() => taskChatIds(tasks ?? [], project.id), [tasks, project.id]);
  const counts = useMemo(() => Object.fromEntries(THREAD_FILTERS.map((f) => [f.id, all.filter((c) => threadMatches(c, f.id, taskChats)).length])) as Record<ThreadFilter, number>, [all, taskChats]);
  const mine = useMemo(() => (filtersOn ? all.filter((c) => threadMatches(c, filter, taskChats)) : all), [all, filter, filtersOn, taskChats]);
  const grouped = useMemo(
    () =>
      groupProjectChats(mine, live, {
        query,
        botName: (botId) => bots.get(botId)?.name,
        limit,
      }),
    [mine, live, query, bots, limit],
  );

  const openAdd = () => router.push({ pathname: "/projects/add-chats", params: { id: project.id } });

  const confirmRemoveChat = (chat: ChatSummary) => {
    const label = chat.title || bots.get(chat.botId)?.name || "this chat";
    Alert.alert(
      "Remove from " + project.name + "?",
      label + " stays in Chats, outside this project.",
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Remove",
          style: "destructive",
          onPress: () => {
            setRevealedId(null);
            void attempt(api.setChatProject(chat.id, null), "Removed from " + project.name);
          },
        },
      ],
    );
  };

  const caption =
    all.length === 0
      ? "None in this project"
      : all.length === 1
        ? "1 in this project"
        : `${all.length} in this project`;

  return (
    <Page title="Chats" caption={caption} keyboard>
      <Stack.Screen
        options={{
          headerRight: () => (
            <IconButton
              icon={Plus}
              label="Add a chat"
              variant={hasBackdrop ? "glass" : "soft"}
              onPress={openAdd}
            />
          ),
        }}
      />

      {all.length === 0 ? (
        <EmptyState
          icon={MessagesSquare}
          title="No chats in this project"
          text="Add an existing chat or start a new one with a bot."
          action="Add a chat"
          onAction={openAdd}
        />
      ) : (
        <View style={{ gap: space.lg }}>
          {filtersOn && all.length > 0 && (
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }} accessibilityRole="radiogroup" accessibilityLabel="Show threads">
              {THREAD_FILTERS.filter((f) => f.id === "all" || f.id === filter || counts[f.id] > 0).map((f) => (
                <Chip key={f.id} label={f.id === "all" ? f.label : f.label + " " + counts[f.id]} selected={filter === f.id} onPress={() => { setFilter(f.id); setLimit(PAGE_SIZE); }} />
              ))}
            </View>
          )}
          <Field
            placeholder="Search chats"
            accessibilityLabel="Search chats"
            value={query}
            onChangeText={(next) => {
              setQuery(next);
              setLimit(PAGE_SIZE);
            }}
            autoCorrect={false}
            returnKeyType="search"
          />

          {grouped.groups.length === 0 ? (
            <T variant="callout" color="muted" center style={{ paddingVertical: space.xl }}>
              No chats match.
            </T>
          ) : (
            grouped.groups.map((bucket) => (
              <View key={bucket.key}>
                <Label>{bucket.title}</Label>
                <Group inset={space.lg + 36 + space.md}>
                  {bucket.chats.map((chat) => (
                    <SwipeableProjectChatRow
                      key={chat.id}
                      chat={chat}
                      bot={bots.get(chat.botId)}
                      project={project}
                      status={chatActiveStatus(live, chat.id)}
                      revealed={revealedId === chat.id}
                      onReveal={(open) => setRevealedId(open ? chat.id : null)}
                      onRemove={() => confirmRemoveChat(chat)}
                    />
                  ))}
                </Group>
              </View>
            ))
          )}

          {grouped.older > 0 && (
            <Button
              title={`Show ${grouped.older} older`}
              variant="ghost"
              wide
              onPress={() => setLimit((prev) => prev + PAGE_SIZE)}
            />
          )}
        </View>
      )}

    </Page>
  );
}

export default function ProjectChatsPage() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const project = useApp((state) => state.parts.projects?.find((item) => item.id === id));
  const synced = useApp((state) => state.synced);
  if (!project) {
    return (
      <Page>
        {synced ? <EmptyState title="This project is gone" action="Go back" onAction={() => router.back()} /> : <Loading />}
      </Page>
    );
  }
  return <ProjectChatsContent project={project} />;
}
