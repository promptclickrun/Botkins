// One subagent or teammate worker as a chat of its own (route /chat/worker; "child-work-v1",
// "worker-message-v1"). It reads like the parent chat: its task is the opening message, what it
// said are its messages, each stretch of work folds into the chat's own line, and Ripple shows the
// turn under way (workerChat in childWork.ts; the rows are in WorkerChatRows.tsx). The header leads
// back to the parent chat and to its other agents. A subagent takes the person's messages: one
// steers it while it works and continues it after. Tool calls open from the header, with step
// details via link.step; approvals show inline; Stop asks first. A long chat stays smooth: the
// page is one recycling list (LegendList).
// The desktop app shows the same (desktop/src/WorkerChat.tsx).
import { LegendList } from "@legendapp/list/react-native";
import { MenuView } from "@react-native-menu/menu";
import { router, useLocalSearchParams } from "expo-router";
import { ChevronDown, ChevronLeft, CircleDashed, Wrench } from "lucide-react-native";
import { type ReactElement, useCallback, useEffect, useMemo, useState } from "react";
import { Platform, StyleSheet, View } from "react-native";
import { KeyboardStickyView, useKeyboardState } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { createStore } from "zustand";
import type { AgentRequest, ChildWorkDetail, ChildWorkStep } from "@/link/types";
import { colorOf, lookOf } from "@/data/botLook";
import { useMoreContrast } from "@/features/face/tokens";
import { api, hostView } from "@/state/link";
import { useBots, useCan, useChat, useHostCapability, useWatchedChat } from "@/state/hooks";
import { useAppActive } from "@/state/useAppActive";
import { showToast, useApp } from "@/state/store";
import { hostOfId } from "@/state/unified";
import { Badge, Button, EmptyState, IconButton, Page, radius, space, T, Tap, useOnShow, useTheme } from "@/ui";
import { faceColors } from "../../../../desktop/src/shared/face";
import { sendColors } from "../../../../desktop/src/shared/faceTokens";
import { isWorking, kindWords, modelWords, reasoningWords, requestsForWorker, requestWorker, stateLine, stateOf, statusWords, stepDurationWords, WORKER_MESSAGE_CAP, workerChat, workerForThread, workerTitle, type WorkerChatItem } from "./childWork";
import { confirmStop } from "./CrewCard";
import { FEED } from "./feedModel";
import { openChat } from "./navigate";
import { RequestPanel } from "./RequestPanel";
import { StepRow } from "./RunActivity";
import { useElapsedClock } from "./useElapsedClock";
import { toStep, WorkerLive, WorkerMessageBox, WorkerPerson, WorkerQueued, WorkerSaid, WorkerWork } from "./WorkerChatRows";
import { DOT, useChatWorkers, useChildWork, WorkerMark } from "./workers";

const MONO = Platform.select({ ios: "Menlo", default: "monospace" });

/** One row of the page's list. */
type Entry =
  | { key: string; kind: "chat"; item: WorkerChatItem }
  | { key: string; kind: "request"; request: AgentRequest }
  | { key: string; kind: "tool"; step: ChildWorkStep }
  | { key: string; kind: "note"; text: string; retry?: boolean };

const entryType = (entry: Entry) => (entry.kind !== "chat" ? entry.kind : entry.item.kind === "said" ? entry.item.role : entry.item.kind === "work" && entry.item.live ? "live" : entry.item.kind);

function workerReads(chatId: string, id: string) {
  type Listener = (detail: ChildWorkDetail | null | undefined) => void;
  let listener: Listener | undefined;
  let busy = false;
  let again = false;
  async function refresh() {
    if (!listener) return;
    if (busy) {
      again = true;
      return;
    }
    const current = listener;
    busy = true;
    let detail: ChildWorkDetail | null | undefined;
    try {
      detail = await api.childWorkDetail(chatId, id);
    } catch {
      // A failed read leaves the last successful detail on screen.
    } finally {
      busy = false;
    }
    if (listener === current && (detail !== undefined || !again)) current(detail);
    if (again) {
      again = false;
      void refresh();
    }
  }
  return {
    listen(next: Listener) {
      listener = next;
      return () => {
        listener = undefined;
        again = false;
      };
    },
    refresh,
    poll() {
      if (!busy) void refresh();
    },
  };
}

export default function WorkerThread() {
  const { colors, dark } = useTheme();
  const contrast = useMoreContrast();
  const insets = useSafeAreaInsets();
  const { chatId, id: openedId, threadId } = useLocalSearchParams<{ chatId: string; id: string; threadId?: string }>();
  useWatchedChat(chatId);
  const row = workerForThread(useChildWork(), chatId, openedId, threadId);
  const id = row?.id ?? openedId;
  const parent = useChat(chatId);
  const bots = useBots();
  const parentBot = bots.find((bot) => bot.id === (row?.botId ?? parent?.botId));
  const chatBot = bots.find((bot) => bot.id === row?.workerBotId) ?? parentBot;
  const onShow = useAppActive(useOnShow());
  const now = useElapsedClock(!!row && isWorking(row) && onShow);
  const liveRequests = useApp((state) => state.parts.live?.requests);
  const [detail, setDetail] = useState<ChildWorkDetail | null>();
  const [failed, setFailed] = useState(false);
  const [retrySeq, setRetrySeq] = useState(0);
  const [tools, setTools] = useState(false);
  const working = !!row && isWorking(row);
  const siblings = useChatWorkers(chatId);
  // Ripple moves while the page shows and the end of the list, where its dots are, is in view
  // above the keyboard and the message box it lifts.
  const covered = useKeyboardState((state) => (state.isVisible ? Math.max(0, state.height - insets.bottom) : 0));
  const inView = useMemo(() => createStore<boolean>(() => false), []);
  const [place] = useState(() => ({ offset: 0, viewport: 0, content: 0 }));
  const checkDots = useCallback((moved?: Partial<typeof place>) => {
    Object.assign(place, moved);
    const below = place.content - place.offset - place.viewport + covered;
    inView.setState(onShow && place.viewport > 0 && below < FEED.RIPPLE_HEIGHT + space.md, true);
  }, [inView, place, onShow, covered]);
  useEffect(() => checkDots(), [checkDots]);
  // The computer the parent chat is on takes messages to workers, and this person may write in chats.
  const primary = useApp((state) => state.pairing?.serverId ?? null);
  const host = hostOfId(chatId, primary);
  const capable = useHostCapability(WORKER_MESSAGE_CAP, host);
  const mayWrite = useCan("agents", "chat");
  const mayStop = useCan("chats", "control");

  // Reset cached detail when opening a different worker so stale data never flashes.
  useEffect(() => {
    setDetail(undefined);
    setFailed(false);
  }, [chatId, id]);

  // Keep the last in-flight read across visibility changes. A burst of new steps queues
  // one fresh read. Poll ticks never queue behind a slow connection.
  const reads = useMemo(() => workerReads(chatId, id), [chatId, id]);
  useEffect(() => {
    if (!onShow || !chatId || !id) return;
    return reads.listen((next) => {
      if (next === undefined) setFailed(true);
      else {
        setFailed(false);
        setDetail(next);
      }
    });
  }, [onShow, chatId, id, reads]);
  useEffect(() => {
    if (!onShow || !chatId || !id) return;
    reads.refresh();
    if (!working) return;
    const timer = setInterval(reads.poll, 2000);
    return () => clearInterval(timer);
  }, [chatId, id, reads, row?.steps, row?.status, row?.latest?.id, row?.latest?.status, row?.intent, row?.finished, working, onShow, retrySeq]);

  const retry = () => {
    setFailed(false);
    setRetrySeq((n) => n + 1);
  };

  const parentName = parentBot?.name ?? "The bot";
  const requests = useMemo(() => (row ? requestsForWorker(liveRequests, row) : []), [liveRequests, row]);
  const items = useMemo(() => (detail && row ? workerChat({ ...detail, status: row.status, ...(row.detail && { detail: row.detail }) }) : []), [detail, row]);
  const steps = detail?.log ?? [];
  const toolSteps = steps.filter((s) => !!s.name || !!s.more);
  const entries = useMemo<Entry[]>(() => {
    if (!row) return [];
    const state: Entry[] =
      detail === undefined && !failed
        ? [{ key: "loading", kind: "note", text: "Loading…" }]
        : detail === null
          ? [{ key: "gone", kind: "note", text: "This helper’s record is gone." }]
          : [];
    if (tools) {
      if (state.length || !detail) return state;
      return toolSteps.length
        ? toolSteps.map((step) => ({ key: "tool-" + step.id, kind: "tool" as const, step }))
        : [{ key: "no-tools", kind: "note", text: working ? "No tool calls yet." : "No tool calls recorded." }];
    }
    if (state.length || !detail) return [...requests.map((request) => ({ key: "request-" + request.id, kind: "request" as const, request })), ...state];
    const out: Entry[] = items.map((item) => ({ key: item.key, kind: "chat" as const, item }));
    for (const request of requests) out.push({ key: "request-" + request.id, kind: "request", request });
    if (!items.length && !working) out.push({ key: "empty", kind: "note", text: "Nothing was recorded for this helper." });
    return out;
  }, [row, detail, failed, tools, toolSteps, items, requests, working]);

  if (!row)
    return (
      <Page title="Helper">
        <EmptyState icon={CircleDashed} title="This helper is no longer listed" action="Open parent chat" onAction={() => openChat(chatId)} />
      </Page>
    );

  const effort = reasoningWords(row.reasoningEffort);
  const back = () => openChat(row.chatId);
  const parentTitle = parent?.title || (parent?.main ? parentName : "Parent chat");
  const canWrite = !!row.messageable && capable && mayWrite;
  const needsUpdate = !!row.messageable && !capable && mayWrite;
  const canStop = !!row.stoppable && working && mayStop;
  const hostName = (host && hostView(host).pairing?.name) || "your computer";
  const send = async (text: string) => {
    try {
      await api.messageWorker(row.chatId, row.id, text);
      void reads.refresh();
      return true;
    } catch (error) {
      showToast(error instanceof Error ? error.message : "That didn't work.", "error");
      return false;
    }
  };

  const renderEntry = ({ item: entry }: { item: Entry }): ReactElement => {
    let body: ReactElement;
    if (entry.kind === "request") body = <RequestPanel request={entry.request} worker={requestWorker(entry.request, [row])} bot={row.delegated ? chatBot : parentBot} maxHeight={420} />;
    else if (entry.kind === "note")
      body = (
        <T variant="footnote" color="muted">
          {entry.text}
        </T>
      );
    else if (entry.kind === "tool") {
      const dur = stepDurationWords(entry.step);
      body = (
        <View style={{ backgroundColor: colors.surface, borderRadius: radius.md }}>
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: space.lg, paddingTop: space.sm }}>
            <View style={{ backgroundColor: colors.sunken, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.line, borderRadius: 6, paddingHorizontal: 6, paddingVertical: 1 }}>
              <T variant="caption" color="ink2" style={{ fontFamily: MONO, fontSize: 11 }}>
                {entry.step.name ?? entry.step.label}
              </T>
            </View>
            {!!dur && (
              <T variant="caption" color="muted" style={{ fontVariant: ["tabular-nums"] }}>
                {dur}
              </T>
            )}
          </View>
          <StepRow step={toStep(entry.step)} chatId={row.chatId} runId={row.runId} />
        </View>
      );
    } else {
      const item = entry.item;
      body =
        item.kind === "task" ? (
          <WorkerSaid speaker={parentName + " asked"} text={item.text} />
        ) : item.kind === "said" && item.role === "user" ? (
          <WorkerPerson text={item.text} note={[item.by, item.steered && "Steered"].filter(Boolean).join(" · ") || undefined} />
        ) : item.kind === "said" ? (
          <WorkerSaid speaker={row.label} mark={<WorkerMark row={row} bots={bots} size={20} />} text={item.text} />
        ) : item.kind === "work" ? (
          // A worker that waits on the person shows their request, not a turn that moves.
          item.live && !requests.length ? <WorkerLive row={row} item={item} inView={inView} /> : <WorkerWork row={row} item={item} />
        ) : item.kind === "queued" ? (
          <WorkerQueued text={item.text} by={item.by} />
        ) : (
          <T variant="callout" color={item.status === "failed" ? "danger" : "muted"} selectable>
            {item.text}
          </T>
        );
    }
    return <View style={{ paddingBottom: space.md }}>{body}</View>;
  };

  const header = (
    <View style={{ gap: space.md, paddingBottom: space.md }}>
      {/* Model, reasoning effort, status, and elapsed specs */}
      <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: space.xs + 2 }}>
        <Badge label={stateLine(row, now)} tone={DOT[stateOf(row)]} />
        <View style={{ backgroundColor: colors.sunken, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.line, borderRadius: 6, paddingHorizontal: 7, paddingVertical: 2 }}>
          <T variant="caption" color="ink2" style={{ fontFamily: MONO, fontSize: 11 }}>
            {modelWords(row)}
          </T>
        </View>
        {!!effort && (
          <T variant="caption" color="muted" weight="500">
            {"Reasoning: " + effort}
          </T>
        )}
      </View>

      {tools && (
        <Tap onPress={() => setTools(false)} feel="select" accessibilityRole="button" accessibilityLabel="Back to the conversation" style={{ minHeight: 44, flexDirection: "row", alignItems: "center", gap: 2, alignSelf: "flex-start" }}>
          <ChevronLeft size={16} color={colors.accentText} strokeWidth={2.2} />
          <T variant="subhead" weight="600" color="accentText">
            Conversation
          </T>
        </Tap>
      )}

      {failed && (
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm, paddingHorizontal: space.md, paddingVertical: space.xs + 2, borderRadius: radius.sm, backgroundColor: colors.dangerSoft }}>
          <T variant="footnote" color="danger" style={{ flex: 1 }}>
            Couldn’t refresh this helper.
          </T>
          <Tap onPress={retry} accessibilityRole="button" accessibilityLabel="Retry loading this helper" hitSlop={8}>
            <T variant="footnote" weight="600" color="danger">
              Retry
            </T>
          </Tap>
        </View>
      )}
    </View>
  );

  return (
    <Page
      scroll={false}
      title={
        <View style={{ gap: space.xs }}>
          <Tap onPress={back} accessibilityRole="link" accessibilityLabel={"Back to " + parentTitle} style={{ minHeight: 44, flexDirection: "row", alignItems: "center", gap: 2, alignSelf: "flex-start" }}>
            <ChevronLeft size={16} color={colors.accentText} strokeWidth={2.2} />
            <T variant="subhead" weight="600" color="accentText" numberOfLines={1}>
              {parentTitle}
            </T>
          </Tap>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
            <WorkerMark row={row} bots={bots} size={30} />
            <T variant="title2" accessibilityRole="header" numberOfLines={1} style={{ flex: 1 }}>
              {workerTitle(row)}
            </T>
          </View>
        </View>
      }
      caption={kindWords(row) + " of " + parentName + (row.messageable ? "" : " · read-only")}
      actions={
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
          <IconButton icon={Wrench} label={"Tool calls, " + (detail ? toolSteps.length : row.steps)} variant={tools ? "soft" : "plain"} accessibilityState={{ selected: tools }} onPress={() => setTools(!tools)} />
          {siblings.length > 1 && (
            // The parent chat first, then its agents: a title menu, since a strip of tabs overruns a phone.
            <MenuView
              title="Parent chat and its agents"
              shouldOpenOnLongPress={false}
              actions={[{ id: "parent", title: parentTitle, subtitle: "Parent chat" }, ...siblings.map((one) => ({ id: one.id, title: workerTitle(one), subtitle: statusWords[stateOf(one)], state: one.id === row.id ? ("on" as const) : ("off" as const) }))]}
              onPressAction={({ nativeEvent }) => (nativeEvent.event === "parent" ? back() : router.setParams({ chatId: row.chatId, id: nativeEvent.event, threadId: siblings.find((one) => one.id === nativeEvent.event)?.threadId ?? "" }))}
            >
              <View accessible accessibilityRole="button" accessibilityLabel={siblings.length + " agents"} accessibilityHint="Opens the parent chat or another agent" style={{ minHeight: 44, flexDirection: "row", alignItems: "center", gap: 2, paddingHorizontal: space.sm }}>
                <T variant="footnote" weight="600" color="ink2">
                  {siblings.length + " agents"}
                </T>
                <ChevronDown size={14} color={colors.muted} strokeWidth={2.4} />
              </View>
            </MenuView>
          )}
        </View>
      }
      footer={
        canStop || canWrite || needsUpdate ? (
          // The message box rides up with the keyboard, and sits on the keyboard without the home indicator's gap.
          <KeyboardStickyView offset={{ opened: insets.bottom }}>
            <View style={{ paddingHorizontal: space.lg, paddingTop: space.sm, paddingBottom: insets.bottom + space.sm, gap: space.sm }}>
              {canStop && <Button title={row.kind === "mcp" ? "Request stop" : row.kind === "command" ? "Stop process" : "Stop helper"} variant="danger" size="sm" wide onPress={() => confirmStop(row.chatId, row.id, row.label, row.kind === "mcp" || row.kind === "command" ? row.kind : "helper")} />}
              {canWrite ? (
                <WorkerMessageBox key={row.threadId ?? row.id} row={row} working={working} send={send} colors={chatBot && sendColors(faceColors(lookOf(chatBot), colorOf(chatBot)), dark, contrast)} />
              ) : needsUpdate ? (
                <T variant="footnote" color="muted" style={{ textAlign: "center" }}>
                  {`Update ${hostName} to do this from here.`}
                </T>
              ) : null}
            </View>
          </KeyboardStickyView>
        ) : undefined
      }
    >
      <LegendList<Entry>
        scrollsToTop={false}
        style={{ flex: 1 }}
        data={entries}
        extraData={parentName + "\u0000" + row.label}
        renderItem={renderEntry}
        keyExtractor={(entry) => entry.key}
        getItemType={entryType}
        estimatedItemSize={72}
        recycleItems
        ListHeaderComponent={header}
        showsVerticalScrollIndicator={false}
        onLayout={(event) => checkDots({ viewport: event.nativeEvent.layout.height })}
        onContentSizeChange={(_width, content) => checkDots({ content })}
        onScroll={({ nativeEvent }) => checkDots({ offset: nativeEvent.contentOffset.y, content: nativeEvent.contentSize.height, viewport: nativeEvent.layoutMeasurement.height })}
        scrollEventThrottle={100}
      />
    </Page>
  );
}
