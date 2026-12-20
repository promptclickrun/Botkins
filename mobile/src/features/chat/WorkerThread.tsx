// One subagent or teammate worker as a read-only page (route /chat/worker; "child-work-v1"): its
// specs, then History (its task as the opening message, its thinking, steps and messages in time
// order, then its answer or how it ended, as a conversation; workerHistory in childWork.ts) and
// Tools, inline approvals, step details via link.step, and Stop in the footer while it can be
// stopped. A long history stays smooth: the page is one recycling list (LegendList).
// The desktop app shows the same (desktop/src/ChildWork.tsx, WorkerInspectorPanel / WorkerThread).
import { LegendList } from "@legendapp/list/react-native";
import { useLocalSearchParams } from "expo-router";
import { ChevronLeft, CircleDashed } from "lucide-react-native";
import { type ReactElement, useEffect, useMemo, useState } from "react";
import { Platform, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { AgentRequest, ChildWorkDetail, ChildWorkStep, Step } from "@/link/types";
import { api } from "@/state/link";
import { useBots, useChat, useWatchedChat } from "@/state/hooks";
import { useAppActive } from "@/state/useAppActive";
import { useApp } from "@/state/store";
import { Badge, Button, EmptyState, Label, Page, radius, space, T, Tap, useOnShow, useTheme } from "@/ui";
import { elapsedWords, isWorking, kindWords, modelWords, previewWords, reasoningWords, statusWords, stepDurationWords, workerHistory, type WorkerHistoryItem } from "./childWork";
import { confirmStop } from "./CrewCard";
import { openChat } from "./navigate";
import { RequestPanel } from "./RequestPanel";
import { StepRow } from "./RunActivity";
import { useElapsedClock } from "./useElapsedClock";
import { DOT, useChildWork, WorkerMark } from "./workers";

const MONO = Platform.select({ ios: "Menlo", default: "monospace" });

type WorkerTab = "history" | "tools";

/** One row of the page's list. */
type Entry =
  | { key: string; kind: "history"; item: WorkerHistoryItem }
  | { key: string; kind: "request"; request: AgentRequest }
  | { key: string; kind: "tool"; step: ChildWorkStep }
  | { key: string; kind: "live"; text: string }
  | { key: string; kind: "note"; text: string; retry?: boolean };

const entryType = (entry: Entry) => (entry.kind === "history" ? entry.item.kind : entry.kind);

function toStep(step: ChildWorkStep): Step {
  return {
    id: step.id,
    name: step.name ?? step.label,
    ...(step.source && { source: step.source }),
    label: step.label,
    status: (step.status as Step["status"]) ?? "Done",
    started: step.started ?? 0,
    ...(step.finished && { finished: step.finished }),
    ...(step.more && { more: true }),
  };
}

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
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const { chatId, id } = useLocalSearchParams<{ chatId: string; id: string }>();
  useWatchedChat(chatId);
  const row = useChildWork()?.find((one) => one.id === id && one.chatId === chatId);
  const parent = useChat(chatId);
  const bots = useBots();
  const parentBot = bots.find((bot) => bot.id === (row?.botId ?? parent?.botId));
  const onShow = useAppActive(useOnShow());
  const now = useElapsedClock(!!row && isWorking(row) && onShow);
  const liveRequests = useApp((state) => state.parts.live?.requests);
  const [detail, setDetail] = useState<ChildWorkDetail | null>();
  const [failed, setFailed] = useState(false);
  const [retrySeq, setRetrySeq] = useState(0);
  const [tab, setTab] = useState<WorkerTab>("history");
  const working = !!row && isWorking(row);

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
  const requests = useMemo(() => (row ? (liveRequests ?? []).filter((request) => row.requests?.includes(request.id)) : []), [liveRequests, row]);
  const history = useMemo(() => (detail && row ? workerHistory({ ...detail, status: row.status, ...(row.detail && { detail: row.detail }) }) : []), [detail, row]);
  const steps = detail?.log ?? [];
  const toolSteps = steps.filter((s) => !!s.name || !!s.more);
  const entries = useMemo<Entry[]>(() => {
    if (!row) return [];
    const state: Entry[] =
      detail === undefined && !failed
        ? [{ key: "loading", kind: "note", text: "Loading…" }]
        : detail === null
          ? [{ key: "gone", kind: "note", text: "This worker's record is gone." }]
          : [];
    if (tab === "tools") {
      if (state.length || !detail) return state;
      return toolSteps.length
        ? toolSteps.map((step) => ({ key: "tool-" + step.id, kind: "tool" as const, step }))
        : [{ key: "no-tools", kind: "note", text: working ? "No tool calls yet." : "No tool calls recorded." }];
    }
    if (state.length || !detail) return [...requests.map((request) => ({ key: "request-" + request.id, kind: "request" as const, request })), ...state];
    const out: Entry[] = history.map((item) => ({ key: item.key, kind: "history" as const, item }));
    for (const request of requests) out.push({ key: "request-" + request.id, kind: "request", request });
    if (working && !requests.length) out.push({ key: "live", kind: "live", text: previewWords(row) });
    if (!history.length && !working) out.push({ key: "empty", kind: "note", text: "Nothing was recorded for this worker." });
    return out;
  }, [row, detail, failed, tab, toolSteps, history, requests, working]);

  if (!row)
    return (
      <Page title="Worker">
        <EmptyState icon={CircleDashed} title="This worker is no longer listed" action="Open parent chat" onAction={() => openChat(chatId)} />
      </Page>
    );

  const effort = reasoningWords(row.reasoningEffort);
  const bubble = {
    backgroundColor: colors.surface,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.line,
    paddingHorizontal: space.md,
    paddingVertical: space.sm + 2,
    gap: 4,
  } as const;
  const back = () => openChat(row.chatId);

  const said = (label: string, text: string, background: string, variant: "callout" | "footnote" = "callout") => (
    <View style={{ gap: space.xs }}>
      <Label>{label}</Label>
      <View style={[bubble, { backgroundColor: background }]}>
        <T variant={variant} color={variant === "footnote" ? "ink2" : undefined} selectable>
          {text}
        </T>
      </View>
    </View>
  );

  const renderEntry = ({ item: entry }: { item: Entry }): ReactElement => {
    let body: ReactElement;
    if (entry.kind === "request") body = <RequestPanel request={entry.request} bot={parentBot} maxHeight={420} />;
    else if (entry.kind === "note")
      body = (
        <T variant="footnote" color="muted">
          {entry.text}
        </T>
      );
    else if (entry.kind === "live")
      body = (
        <View accessibilityLiveRegion="polite" style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
          <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: row.status === "waiting" ? colors.warning : colors.info }} />
          <T variant="footnote" color={row.status === "waiting" ? "warning" : "muted"} style={{ flex: 1 }}>
            {entry.text}
          </T>
        </View>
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
        item.kind === "task"
          ? said(parentName + " asked", item.text, colors.sunken)
          : item.kind === "thought"
            ? said("Thinking", item.text, colors.surface, "footnote")
            : item.kind === "message"
              ? said(item.role === "assistant" ? row.label : `${parentName} → ${row.label}`, item.text, item.role === "assistant" ? colors.surface : colors.sunken)
              : item.kind === "reply"
                ? said(row.label + " answered", item.text, colors.successSoft)
                : item.kind === "ended"
                  ? (
                      <T variant="callout" color={item.status === "failed" ? "danger" : "muted"} selectable>
                        {item.text}
                      </T>
                    )
                  : (
                      <View style={{ backgroundColor: colors.surface, borderRadius: radius.md }}>
                        <StepRow step={toStep(item.step)} chatId={row.chatId} runId={row.runId} />
                      </View>
                    );
    }
    return <View style={{ paddingBottom: space.md }}>{body}</View>;
  };

  const header = (
    <View style={{ gap: space.md, paddingBottom: space.md }}>
      {/* Model, reasoning effort, status, and elapsed specs */}
      <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: space.xs + 2 }}>
        <Badge label={`${statusWords[row.status]} · ${elapsedWords(row, now)}`} tone={DOT[row.status]} />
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

      <View accessibilityRole="tablist" style={{ flexDirection: "row", gap: space.xs, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.line, paddingBottom: space.xs + 2 }}>
        {(
          [
            ["history", "History"],
            ["tools", `Tools (${detail ? toolSteps.length : row.steps})`],
          ] as const
        ).map(([key, label]) => {
          const selected = tab === key;
          return (
            <Tap
              key={key}
              onPress={() => setTab(key)}
              feel="select"
              accessibilityRole="tab"
              accessibilityState={{ selected }}
              style={{ minHeight: 44, justifyContent: "center", paddingHorizontal: space.sm + 2, borderRadius: radius.sm, backgroundColor: selected ? colors.accentSoft : "transparent" }}
            >
              <T variant="footnote" weight="600" color={selected ? "ink" : "muted"}>
                {label}
              </T>
            </Tap>
          );
        })}
      </View>

      {failed && (
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm, paddingHorizontal: space.md, paddingVertical: space.xs + 2, borderRadius: radius.sm, backgroundColor: colors.dangerSoft }}>
          <T variant="footnote" color="danger" style={{ flex: 1 }}>
            Couldn't refresh worker details.
          </T>
          <Tap onPress={retry} accessibilityRole="button" accessibilityLabel="Retry loading worker details" hitSlop={8}>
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
          <Tap onPress={back} accessibilityRole="link" accessibilityLabel={"Back to " + (parent?.title || "the parent chat")} style={{ flexDirection: "row", alignItems: "center", gap: 2, alignSelf: "flex-start" }}>
            <ChevronLeft size={16} color={colors.accentText} strokeWidth={2.2} />
            <T variant="subhead" weight="600" color="accentText" numberOfLines={1}>
              {parent?.title || "Parent chat"}
            </T>
          </Tap>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
            <WorkerMark row={row} bots={bots} size={30} />
            <T variant="title2" accessibilityRole="header" numberOfLines={1} style={{ flex: 1 }}>
              {row.label}
            </T>
          </View>
        </View>
      }
      caption={kindWords(row) + " of " + parentName + " · read-only"}
      footer={
        <View style={{ paddingHorizontal: space.lg, paddingTop: space.sm, paddingBottom: insets.bottom + space.sm, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.line, gap: space.sm }}>
          {row.stoppable && isWorking(row) && <Button title={row.kind === "mcp" ? "Request stop" : "Stop worker"} variant="danger" wide onPress={() => confirmStop(row.chatId, row.id, row.label, row.kind === "mcp" ? "mcp" : "helper")} />}
          <Button title="Open parent chat" variant="secondary" wide onPress={back} />
        </View>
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
      />
    </Page>
  );
}
