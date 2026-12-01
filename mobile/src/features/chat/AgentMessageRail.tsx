// Quiet hairline cards for bot-to-bot messages on phone (incoming, grouped outgoing asks,
// grouped task handoffs, and folded node calls).
import { ArrowUpRight, Bot as BotIcon, Check, ChevronDown, ChevronRight, CircleAlert, Globe, X as XIcon } from "lucide-react-native";
import { memo, useEffect, useMemo, useState } from "react";
import { StyleSheet, View } from "react-native";
import Animated, { useAnimatedStyle, useReducedMotion, useSharedValue, withRepeat, withSequence, withTiming } from "react-native-reanimated";
import type { Bot, Message, Run, TeamAsk } from "@/link/types";
import { useChats, usePart } from "@/state/hooks";
import { BotAvatar, Markdown, space, T, Tap, useOnShow, useTheme } from "@/ui";
import {
  askRowSummary,
  buildIncomingRail,
  buildOutgoingRail,
  buildTurnDispatches,
  formatCompactElapsed,
  type TaskHandoffRailModel,
  type TurnDispatchSection,
} from "./agentRailModel";
import { openChat as openChatRoute } from "./navigate";
import { useElapsedClock } from "./useElapsedClock";

function clock(time?: number): string {
  if (!time) return "";
  try {
    return new Date(time).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  } catch {
    return "";
  }
}

function PulseDot({ color, size = 6 }: { color: string; size?: number }) {
  const reduced = useReducedMotion();
  const visible = useOnShow();
  const opacity = useSharedValue(reduced ? 0.85 : 0.4);
  useEffect(() => {
    if (reduced || !visible) {
      opacity.value = 0.85;
      return;
    }
    opacity.value = withRepeat(
      withSequence(withTiming(1, { duration: 700 }), withTiming(0.35, { duration: 700 })),
      -1,
      false,
    );
  }, [reduced, visible, opacity]);
  const anim = useAnimatedStyle(() => ({ opacity: opacity.value }));
  return <Animated.View style={[{ width: size, height: size, borderRadius: size / 2, backgroundColor: color }, anim]} />;
}

function RailFace({ bot, remote, size = 18 }: { bot?: Bot; remote?: boolean; size?: number }) {
  const { colors } = useTheme();
  if (bot) return <BotAvatar bot={bot} size={size} />;
  return (
    <View
      accessible={false}
      style={{
        width: size,
        height: size,
        borderRadius: size / 2,
        backgroundColor: colors.sunken,
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      {remote ? (
        <Globe size={Math.round(size * 0.65)} color={colors.muted} strokeWidth={2.2} />
      ) : (
        <BotIcon size={Math.round(size * 0.65)} color={colors.muted} strokeWidth={2.2} />
      )}
    </View>
  );
}

/**
 * Recipient-side card on phone: renders an incoming bot-to-bot message (task handoff, remote dispatch,
 * or teamwork) with a quiet hairline border, muted "from X" header, collapsible body, and source chat link.
 */
export const IncomingAgentRail = memo(function IncomingAgentRail({
  message,
  bots,
  onOpenChat = openChatRoute,
}: {
  message: Message;
  bots: Map<string, Bot>;
  onOpenChat?: (chatId: string) => void;
}) {
  const { colors } = useTheme();
  const chats = useChats();
  const [expanded, setExpanded] = useState(false);

  const botList = useMemo(() => [...bots.values()], [bots]);
  const accessibleChatIds = useMemo(() => new Set(chats.map((c) => c.id)), [chats]);
  const model = useMemo(
    () => buildIncomingRail(message, { bots: botList, accessibleChatIds }),
    [message, botList, accessibleChatIds],
  );
  if (!model) return null;

  const senderBot = bots.get(model.senderBotId);
  const stamp = clock(model.time);
  const meta = [model.viaLabel, stamp].filter(Boolean).join(" · ");

  return (
    <View
      accessible={false}
      accessibilityLabel={model.ariaLabel}
      style={[
        styles.incomingCard,
        {
          backgroundColor: colors.surface,
          borderColor: colors.line,
        },
      ]}
    >
      <View style={styles.head} accessible accessibilityLabel={model.ariaLabel}>
        <RailFace bot={senderBot} remote={model.via === "remote"} />
        <View style={styles.identity}>
          <T variant="footnote" color="muted" numberOfLines={1} style={{ flexShrink: 1 }}>
            from{" "}
            <T variant="footnote" weight="600" color="ink">
              {model.senderName}
            </T>
            {meta ? " · " + meta : ""}
          </T>
        </View>
        {!!model.sourceChatId && (
          <Tap
            onPress={() => onOpenChat(model.sourceChatId!)}
            feel="select"
            accessibilityLabel={"Open chat with " + model.senderName}
            style={styles.linkButton}
          >
            <T variant="caption" color="muted">
              Source chat
            </T>
            <ArrowUpRight size={12} color={colors.muted} strokeWidth={2.2} />
          </Tap>
        )}
      </View>

      {!!model.taskTitle && (
        <T variant="footnote" weight="600" color="ink">
          {model.taskTitle}
        </T>
      )}

      {model.collapsible && !expanded ? (
        <T variant="footnote" color="ink2" numberOfLines={2}>
          {model.preview}
        </T>
      ) : (
        <Markdown text={model.body} />
      )}

      {model.collapsible && (
        <Tap
          onPress={() => setExpanded((v) => !v)}
          feel="select"
          accessibilityRole="button"
          accessibilityState={{ expanded }}
          accessibilityLabel={expanded ? "Show less" : "Show full message"}
          style={styles.toggle}
        >
          {expanded ? (
            <ChevronDown size={13} color={colors.muted} strokeWidth={2.2} />
          ) : (
            <ChevronRight size={13} color={colors.muted} strokeWidth={2.2} />
          )}
          <T variant="caption" color="muted">
            {expanded ? "Show less" : "Show full message"}
          </T>
        </Tap>
      )}
    </View>
  );
});

const AskRow = memo(function AskRow({ ask, bots }: { ask: TeamAsk; bots: Map<string, Bot> }) {
  const { colors } = useTheme();
  const [expanded, setExpanded] = useState(false);

  const botList = useMemo(() => [...bots.values()], [bots]);
  const model = useMemo(() => buildOutgoingRail(ask, botList), [ask, botList]);
  const now = useElapsedClock(model.live);
  const targetBot = ask.remote ? undefined : bots.get(ask.botId);
  const summary = useMemo(() => askRowSummary(model), [model]);
  const liveElapsed = model.live ? formatCompactElapsed(Math.max(0, now - ask.started)) : "";

  return (
    <View style={[styles.rowWrap, { borderTopColor: colors.line }]}>
      <Tap
        onPress={() => setExpanded((v) => !v)}
        feel="select"
        sink={0.99}
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        accessibilityLabel={model.ariaLabel}
        style={styles.rowButton}
      >
        <RailFace bot={targetBot} remote={model.via === "remote"} size={18} />
        <T variant="footnote" weight="600" color="ink" numberOfLines={1} style={styles.rowName}>
          {model.targetName}
        </T>
        <T variant="footnote" color="muted" numberOfLines={1} style={styles.rowSummary}>
          {summary}
        </T>
        <View style={styles.rowTrail}>
          {model.status === "answered" ? (
            <Check size={14} color={colors.success} strokeWidth={2.4} />
          ) : model.live ? (
            <T variant="caption" color="accentText" style={styles.tabular}>
              {liveElapsed}
            </T>
          ) : model.status === "failed" ? (
            <XIcon size={14} color={colors.danger} strokeWidth={2.4} />
          ) : (
            <T variant="caption" color="muted">
              stopped
            </T>
          )}
        </View>
      </Tap>

      {expanded && (
        <View style={[styles.rowBody, { borderTopColor: colors.line }]}>
          <T variant="footnote" color="ink2">
            {model.message}
          </T>
          {!!model.expecting && (
            <T variant="caption" color="muted">
              Needs: {model.expecting}
            </T>
          )}
          {!!model.reply && (
            <View style={[styles.replyBox, { backgroundColor: colors.canvas, borderColor: colors.line }]}>
              <Markdown text={model.reply} />
            </View>
          )}
          {!model.reply && !!model.error && (
            <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 6 }}>
              <CircleAlert size={14} color={colors.danger} strokeWidth={2.2} />
              <T variant="footnote" color="danger" style={{ flex: 1 }}>
                {model.error}
              </T>
            </View>
          )}
          {model.stepCount > 0 && (
            <T variant="caption" color="muted">
              {model.stepCount === 1 ? "1 tool step" : model.stepCount + " tool steps"}
            </T>
          )}
        </View>
      )}
    </View>
  );
});

const TaskHandoffRow = memo(function TaskHandoffRow({
  model,
  bots,
  onOpenChat = openChatRoute,
}: {
  model: TaskHandoffRailModel;
  bots: Map<string, Bot>;
  onOpenChat?: (chatId: string) => void;
}) {
  const { colors } = useTheme();
  const [expanded, setExpanded] = useState(false);

  const targetBot = bots.get(model.targetBotId);
  const done = model.status === "done" || model.status === "review";

  return (
    <View style={[styles.rowWrap, { borderTopColor: colors.line }]}>
      <Tap
        onPress={() => setExpanded((v) => !v)}
        feel="select"
        sink={0.99}
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        accessibilityLabel={model.ariaLabel}
        style={styles.rowButton}
      >
        <RailFace bot={targetBot} size={18} />
        <T variant="footnote" weight="600" color="ink" numberOfLines={1} style={styles.rowName}>
          {model.targetName}
        </T>
        <T variant="footnote" color="muted" numberOfLines={1} style={styles.rowSummary}>
          {model.title}
        </T>
        <View style={styles.rowTrail}>
          {done ? (
            <Check size={14} color={colors.success} strokeWidth={2.4} />
          ) : model.status === "blocked" ? (
            <XIcon size={14} color={colors.danger} strokeWidth={2.4} />
          ) : (
            <T variant="caption" color={model.live ? "accentText" : "muted"}>
              {model.statusLabel.toLowerCase()}
            </T>
          )}
        </View>
      </Tap>

      {expanded && (
        <View style={[styles.rowBody, { borderTopColor: colors.line }]}>
          <View style={styles.head}>
            <T variant="footnote" weight="600" color="ink" style={{ flex: 1 }}>
              {model.title}
            </T>
            {!!model.taskChatId && (
              <Tap
                onPress={() => onOpenChat(model.taskChatId!)}
                feel="select"
                accessibilityLabel={"Open task chat: " + model.title}
                style={styles.linkButton}
              >
                <T variant="caption" color="muted">
                  Open task
                </T>
                <ArrowUpRight size={12} color={colors.muted} strokeWidth={2.2} />
              </Tap>
            )}
          </View>
          {!!model.details && (
            <View style={{ gap: 2 }}>
              <T variant="caption" color="muted">
                Task brief
              </T>
              <Markdown text={model.details} />
            </View>
          )}
          {!!model.result && (
            <View style={[styles.replyBox, { backgroundColor: colors.canvas, borderColor: colors.line }]}>
              <Markdown text={model.result} />
            </View>
          )}
          {!!model.problem && (
            <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 6 }}>
              <CircleAlert size={14} color={colors.danger} strokeWidth={2.2} />
              <T variant="footnote" color="danger" style={{ flex: 1 }}>
                {model.problem}
              </T>
            </View>
          )}
        </View>
      )}
    </View>
  );
});

/** One collapsible category sub-section inside a multi-category turn dispatch card. */
const DispatchSubSection = memo(function DispatchSubSection({
  section,
  bots,
  onOpenChat,
}: {
  section: TurnDispatchSection;
  bots: Map<string, Bot>;
  onOpenChat?: (chatId: string) => void;
}) {
  const { colors } = useTheme();
  const [open, setOpen] = useState(false);
  const isNode = section.kind === "node-group";
  const isAsk = section.kind === "ask-group";
  const label = isNode ? section.title : section.header;
  const summary = isNode ? section.summary.replace(/\s+/g, " ").trim() : "";
  const live = section.live;
  const liveCount = isNode ? section.running : section.working;
  const failed = isNode ? section.failed : isAsk ? section.failed : 0;
  const blocked = !isNode && !isAsk ? section.blocked : 0;

  return (
    <View style={[styles.rowWrap, { borderTopColor: colors.line }]}>
      <Tap
        onPress={() => setOpen((v) => !v)}
        feel="select"
        sink={0.99}
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        accessibilityLabel={section.ariaLabel}
        style={[styles.rowButton, { backgroundColor: colors.canvas }]}
      >
        {open ? (
          <ChevronDown size={13} color={colors.muted} strokeWidth={2.2} />
        ) : (
          <ChevronRight size={13} color={colors.muted} strokeWidth={2.2} />
        )}
        {live && <PulseDot color={colors.accent} size={6} />}
        <T variant="footnote" weight="500" color="ink2" numberOfLines={1} style={styles.rowSummary}>
          {label}
        </T>
        {!open && !!summary && (
          <T variant="caption" color="muted" numberOfLines={1} style={{ maxWidth: "35%" }}>
            {summary}
          </T>
        )}
        <View style={styles.rowTrail}>
          {live ? (
            <T variant="caption" color="accentText" style={styles.tabular}>
              {liveCount + " running"}
            </T>
          ) : failed ? (
            <T variant="caption" color="danger" style={styles.tabular}>
              {failed + " failed"}
            </T>
          ) : blocked ? (
            <T variant="caption" color="warning" style={styles.tabular}>
              {blocked + " blocked"}
            </T>
          ) : (
            <Check size={14} color={colors.success} strokeWidth={2.4} />
          )}
        </View>
      </Tap>

      {open &&
        (section.kind === "task-handoff-group"
          ? section.items.map((model) => (
              <TaskHandoffRow key={model.id} model={model} bots={bots} onOpenChat={onOpenChat} />
            ))
          : section.asks.map((ask) => <AskRow key={ask.id} ask={ask} bots={bots} />))}
    </View>
  );
});

/** Single collapsible hairline card holding all sender-side dispatches for one turn on phone. */
export const AgentMessageRail = memo(function AgentMessageRail({
  run,
  bots,
  onOpenChat = openChatRoute,
  defaultOpen = false,
  embedded = false,
}: {
  run: Pick<Run, "id" | "teamwork" | "taskHandoffs">;
  bots: Map<string, Bot>;
  onOpenChat?: (chatId: string) => void;
  defaultOpen?: boolean;
  embedded?: boolean;
}) {
  const { colors } = useTheme();
  const tasks = usePart("tasks");
  const botList = useMemo(() => [...bots.values()], [bots]);
  const model = useMemo(() => buildTurnDispatches(run, { bots: botList, tasks }), [run, botList, tasks]);
  const [open, setOpen] = useState(defaultOpen);
  const singleSection = model && model.sections.length === 1 ? model.sections[0] : null;
  const singleBot = useMemo(() => {
    if (!singleSection || singleSection.kind === "node-group") return undefined;
    const ids = singleSection.kind === "ask-group"
      ? [...new Set(singleSection.asks.filter((a) => !a.remote).map((a) => a.botId))]
      : [...new Set(singleSection.items.map((i) => i.targetBotId))];
    if (ids.length !== 1) return undefined;
    return bots.get(ids[0]);
  }, [singleSection, bots]);
  if (!model) return null;

  const isRemoteOnly =
    singleSection?.kind === "node-group" ||
    (singleSection?.kind === "ask-group" && singleSection.asks.every((a) => !!a.remote));

  return (
    <View style={embedded ? styles.embeddedWrap : undefined} accessibilityLabel="Agent messages">
      <View
        accessible={false}
        style={[styles.groupCard, { backgroundColor: colors.surface, borderColor: colors.line }]}
      >
        <Tap
          onPress={() => setOpen((v) => !v)}
          feel="select"
          sink={0.99}
          accessibilityRole="button"
          accessibilityState={{ expanded: open }}
          accessibilityLabel={model.ariaLabel}
          style={styles.groupHead}
        >
          {open ? (
            <ChevronDown size={13} color={colors.muted} strokeWidth={2.2} />
          ) : (
            <ChevronRight size={13} color={colors.muted} strokeWidth={2.2} />
          )}
          {model.live && <PulseDot color={colors.accent} size={6} />}
          <RailFace bot={singleBot} remote={isRemoteOnly} size={18} />
          <T variant="footnote" weight="600" color="ink" numberOfLines={1} style={styles.rowName}>
            {model.title}
          </T>
          {!open && !!model.subtitle && (
            <T variant="footnote" color="muted" numberOfLines={1} style={styles.rowSummary}>
              {model.subtitle.replace(/\s+/g, " ").trim()}
            </T>
          )}
          <View style={styles.rowTrail}>
            {model.live ? (
              <T variant="caption" color="accentText" style={styles.tabular}>
                {model.statusLabel}
              </T>
            ) : model.failedCount > 0 ? (
              <T variant="caption" color="danger" style={styles.tabular}>
                {model.statusLabel}
              </T>
            ) : model.blockedCount > 0 ? (
              <T variant="caption" color="warning" style={styles.tabular}>
                {model.statusLabel}
              </T>
            ) : (
              <Check size={14} color={colors.success} strokeWidth={2.4} />
            )}
          </View>
        </Tap>

        {open &&
          (singleSection ? (
            singleSection.kind === "task-handoff-group" ? (
              singleSection.items.map((item) => (
                <TaskHandoffRow key={item.id} model={item} bots={bots} onOpenChat={onOpenChat} />
              ))
            ) : (
              singleSection.asks.map((ask) => <AskRow key={ask.id} ask={ask} bots={bots} />)
            )
          ) : (
            model.sections.map((section) => (
              <DispatchSubSection key={section.id} section={section} bots={bots} onOpenChat={onOpenChat} />
            ))
          ))}
      </View>
    </View>
  );
});

const styles = StyleSheet.create({
  embeddedWrap: {
    marginVertical: 4,
  },
  groupCard: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 14,
    overflow: "hidden",
  },
  groupHead: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  rowWrap: {
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  rowButton: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  rowName: {
    flexShrink: 0,
  },
  rowSummary: {
    flex: 1,
    minWidth: 0,
  },
  rowTrail: {
    marginLeft: 4,
    flexShrink: 0,
    alignItems: "flex-end",
    justifyContent: "center",
  },
  tabular: {
    fontVariant: ["tabular-nums"],
  },
  rowBody: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    paddingVertical: 10,
    gap: 8,
  },
  replyBox: {
    padding: 10,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
  },
  incomingCard: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 14,
    padding: 12,
    gap: 6,
  },
  head: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  identity: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
  },
  linkButton: {
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
    paddingVertical: 2,
  },
  toggle: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    alignSelf: "flex-start",
    paddingVertical: 2,
  },
});
