// One subagent or teammate worker as a read-only detail sheet (route /chat/worker, a page;
// "child-work-v1"): model + reasoning specs, Steps / Tools / Chat activity tabs, inline approvals,
// expandable step details via link.step, and Stop in the footer while stoppable.
// The desktop app shows the same (desktop/src/ChildWork.tsx, WorkerInspectorPanel / WorkerThread).
import { useLocalSearchParams } from "expo-router";
import { ChevronLeft, CircleDashed } from "lucide-react-native";
import { useEffect, useState } from "react";
import { Platform, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { ChildWorkDetail, ChildWorkStep, Step } from "@/link/types";
import { api } from "@/state/link";
import { useBots, useChat, useWatchedChat } from "@/state/hooks";
import { useApp } from "@/state/store";
import { Badge, Button, EmptyState, Group, Label, Page, radius, space, T, Tap, useOnShow, useTheme } from "@/ui";
import { elapsedWords, isWorking, kindWords, modelWords, reasoningWords, statusWords, stepDurationWords } from "./childWork";
import { confirmStop } from "./CrewCard";
import { openChat } from "./navigate";
import { RequestPanel } from "./RequestPanel";
import { StepRow } from "./RunActivity";
import { useElapsedClock } from "./useElapsedClock";
import { DOT, useChildWork, WorkerMark } from "./workers";

const MONO = Platform.select({ ios: "Menlo", default: "monospace" });

type WorkerTab = "steps" | "tools" | "chat";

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

export default function WorkerThread() {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const { chatId, id } = useLocalSearchParams<{ chatId: string; id: string }>();
  useWatchedChat(chatId);
  const row = useChildWork()?.find((one) => one.id === id && one.chatId === chatId);
  const parent = useChat(chatId);
  const bots = useBots();
  const parentBot = bots.find((bot) => bot.id === (row?.botId ?? parent?.botId));
  const onShow = useOnShow();
  const now = useElapsedClock(!!row && isWorking(row) && onShow);
  const liveRequests = useApp((state) => state.parts.live?.requests);
  const [detail, setDetail] = useState<ChildWorkDetail | null>();
  const [failed, setFailed] = useState(false);
  const [retrySeq, setRetrySeq] = useState(0);
  const [tab, setTab] = useState<WorkerTab>("steps");
  const working = !!row && isWorking(row);

  // Reset cached detail when opening a different worker so stale data never flashes.
  useEffect(() => {
    setDetail(undefined);
    setFailed(false);
  }, [chatId, id]);

  // Refetch on step/status/intent changes and poll while running so reasoning and progress stay fresh.
  useEffect(() => {
    if (!chatId || !id) return;
    let live = true;
    const fetchDetail = () => {
      api.childWorkDetail(chatId, id).then(
        (next) => {
          if (!live) return;
          setFailed(false);
          setDetail(next);
        },
        () => {
          if (!live) return;
          setFailed(true);
        },
      );
    };
    fetchDetail();
    const timer = working && onShow ? setInterval(fetchDetail, 2000) : undefined;
    return () => {
      live = false;
      if (timer) clearInterval(timer);
    };
  }, [chatId, id, row?.steps, row?.status, row?.latest?.id, row?.latest?.status, row?.intent, row?.finished, working, onShow, retrySeq]);

  const retry = () => {
    setFailed(false);
    setRetrySeq((n) => n + 1);
  };

  if (!row)
    return (
      <Page title="Worker">
        <EmptyState icon={CircleDashed} title="This worker is no longer listed" action="Open parent chat" onAction={() => openChat(chatId)} />
      </Page>
    );

  const parentName = parentBot?.name ?? "The bot";
  const requests = (liveRequests ?? []).filter((request) => row.requests?.includes(request.id));
  const effort = reasoningWords(row.reasoningEffort);
  const steps = detail?.log ?? [];
  const toolSteps = steps.filter((s) => !!s.name || !!s.more);
  const reasoning = detail?.reasoning ?? [];
  const messages = detail?.messages ?? [];
  const hasChatEntries = !!(detail?.prompt || detail?.result || reasoning.length || messages.length);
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

  return (
    <Page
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
          {row.stoppable && isWorking(row) && <Button title="Stop worker" variant="danger" wide onPress={() => confirmStop(row.chatId, row.id, row.label, "helper")} />}
          <Button title="Open parent chat" variant="secondary" wide onPress={back} />
        </View>
      }
    >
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

      {/* Concept C detail tabs: Steps / Tools / Chat activity */}
      <View
        accessibilityRole="tablist"
        style={{
          flexDirection: "row",
          gap: space.xs,
          borderBottomWidth: StyleSheet.hairlineWidth,
          borderBottomColor: colors.line,
          paddingBottom: space.xs + 2,
        }}
      >
        {(
          [
            ["steps", `Steps (${detail ? steps.length : row.steps})`],
            ["tools", `Tools (${detail ? toolSteps.length : row.steps})`],
            ["chat", "Chat activity"],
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
              style={{
                paddingHorizontal: space.sm + 2,
                paddingVertical: space.xs + 2,
                borderRadius: radius.sm,
                backgroundColor: selected ? colors.accentSoft : "transparent",
              }}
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

      {tab === "steps" && (
        <View style={{ gap: space.md }}>
          {requests.map((request) => (
            <RequestPanel key={request.id} request={request} bot={parentBot} maxHeight={420} />
          ))}
          {!!detail?.prompt && (
            <View style={{ gap: space.xs }}>
              <Label>Task brief</Label>
              <View style={[bubble, { backgroundColor: colors.sunken }]}>
                <T variant="callout" selectable>
                  {detail.prompt}
                </T>
              </View>
            </View>
          )}
          <View style={{ gap: space.xs }}>
            {detail === undefined && !failed ? (
              <T variant="footnote" color="muted">Loading…</T>
            ) : detail === null ? (
              <T variant="footnote" color="muted">This worker's record is gone.</T>
            ) : detail === undefined ? null : steps.length === 0 ? (
              <T variant="footnote" color="muted">{isWorking(row) ? "No steps yet." : "No steps were recorded."}</T>
            ) : (
              <Group>
                {steps.map((step) => (
                  <StepRow key={step.id} step={toStep(step)} chatId={row.chatId} runId={row.runId} />
                ))}
              </Group>
            )}
          </View>
          {(row.status === "failed" || row.status === "stopped") && !!row.detail && (
            <T variant="callout" color={row.status === "failed" ? "danger" : "muted"} selectable>
              {row.detail}
            </T>
          )}
        </View>
      )}

      {tab === "tools" && (
        <View style={{ gap: space.xs }}>
          {detail === undefined && !failed ? (
            <T variant="footnote" color="muted">Loading…</T>
          ) : detail === null ? (
            <T variant="footnote" color="muted">This worker's record is gone.</T>
          ) : detail === undefined ? null : toolSteps.length === 0 ? (
            <T variant="footnote" color="muted">{isWorking(row) ? "No tool calls yet." : "No tool calls recorded."}</T>
          ) : (
            <Group>
              {toolSteps.map((step) => {
                const dur = stepDurationWords(step);
                const toolName = step.name ?? step.label;
                return (
                  <View key={step.id}>
                    <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: space.lg, paddingTop: space.sm }}>
                      <View style={{ backgroundColor: colors.sunken, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.line, borderRadius: 6, paddingHorizontal: 6, paddingVertical: 1 }}>
                        <T variant="caption" color="ink2" style={{ fontFamily: MONO, fontSize: 11 }}>
                          {toolName}
                        </T>
                      </View>
                      {!!dur && (
                        <T variant="caption" color="muted" style={{ fontVariant: ["tabular-nums"] }}>
                          {dur}
                        </T>
                      )}
                    </View>
                    <StepRow step={toStep(step)} chatId={row.chatId} runId={row.runId} />
                  </View>
                );
              })}
            </Group>
          )}
        </View>
      )}

      {tab === "chat" && (
        <View style={{ gap: space.md }}>
          {detail === undefined && !failed ? (
            <T variant="footnote" color="muted">Loading…</T>
          ) : detail === null ? (
            <T variant="footnote" color="muted">This worker's record is gone.</T>
          ) : detail === undefined ? null : (
            <>
              {!!detail.prompt && (
                <View style={{ gap: space.xs }}>
                  <Label>{parentName + " asked"}</Label>
                  <View style={[bubble, { backgroundColor: colors.sunken }]}>
                    <T variant="callout" selectable>
                      {detail.prompt}
                    </T>
                  </View>
                </View>
              )}
              {reasoning.map((entry) => (
                <View key={entry.id} style={{ gap: space.xs }}>
                  <Label>Reasoning</Label>
                  <View style={bubble}>
                    <T variant="footnote" color="ink2" selectable>
                      {entry.text}
                    </T>
                  </View>
                </View>
              ))}
              {messages.map((message, idx) => (
                <View key={idx} style={{ gap: space.xs }}>
                  <Label>{message.role === "assistant" ? row.label : `${parentName} → ${row.label}`}</Label>
                  <View style={[bubble, message.role === "assistant" ? { backgroundColor: colors.successSoft } : { backgroundColor: colors.sunken }]}>
                    <T variant="callout" selectable>
                      {message.text}
                    </T>
                  </View>
                </View>
              ))}
              {!!detail.result && !messages.some((m) => m.role === "assistant" && m.text.trim() === detail.result?.trim()) && (
                <View style={{ gap: space.xs }}>
                  <Label>{row.label + " · result"}</Label>
                  <View style={[bubble, { backgroundColor: colors.successSoft }]}>
                    <T variant="callout" selectable>
                      {detail.result}
                    </T>
                  </View>
                </View>
              )}
              {(row.status === "failed" || row.status === "stopped") && !!row.detail && (
                <T variant="callout" color={row.status === "failed" ? "danger" : "muted"} selectable>
                  {row.detail}
                </T>
              )}
              {!hasChatEntries && !(row.status === "failed" || row.status === "stopped") && (
                <T variant="footnote" color="muted">{isWorking(row) ? "Waiting for response…" : "No chat activity recorded."}</T>
              )}
            </>
          )}
        </View>
      )}
    </Page>
  );
}
