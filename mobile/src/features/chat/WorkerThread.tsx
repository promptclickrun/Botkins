// One subagent or teammate worker as a read-only thread (route /chat/worker, a page;
// "child-work-v1"): a breadcrumb back to the parent chat, what it was asked, its steps oldest
// first, a request it waits on, and its result. Stop is in the header while it can be stopped.
// The desktop app shows the same (desktop/src/ChildWork.tsx, WorkerThread).
import { useLocalSearchParams } from "expo-router";
import { ChevronLeft, CircleDashed } from "lucide-react-native";
import { useEffect, useState } from "react";
import { StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { ChildWorkDetail, Step } from "@/link/types";
import { useChatPrefs } from "@/state/chatPrefs";
import { api } from "@/state/link";
import { useBots, useChat, useWatchedChat } from "@/state/hooks";
import { useApp } from "@/state/store";
import { Badge, Button, EmptyState, Label, Markdown, Page, space, T, Tap, useOnShow, useTheme } from "@/ui";
import { StepMark } from "./bits";
import { elapsedWords, isWorking, kindWords, modelWords, statusWords } from "./childWork";
import { confirmStop } from "./CrewCard";
import { openChat } from "./navigate";
import { RequestPanel } from "./RequestPanel";
import { useElapsedClock } from "./useElapsedClock";
import { DOT, useChildWork, WorkerMark } from "./workers";

export default function WorkerThread() {
  const markdown = useChatPrefs(p => p.markdown);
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
  // The steps change while it works: read it again when its step count or status changes.
  useEffect(() => {
    if (!chatId || !id) return;
    let live = true;
    api.childWorkDetail(chatId, id).then(
      (next) => live && setDetail(next),
      () => live && setDetail(null),
    );
    return () => {
      live = false;
    };
  }, [chatId, id, row?.steps, row?.status]);

  if (!row)
    return (
      <Page title="Worker">
        <EmptyState icon={CircleDashed} title="This worker is no longer listed" action="Open parent chat" onAction={() => openChat(chatId)} />
      </Page>
    );

  const parentName = parentBot?.name ?? "The bot";
  const requests = (liveRequests ?? []).filter((request) => row.requests?.includes(request.id));
  const bubble = { backgroundColor: colors.surface, borderRadius: 16, paddingHorizontal: space.md, paddingVertical: space.sm + 2, gap: 4 } as const;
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
            <WorkerMark row={row} bots={bots} size={32} />
            <T variant="title2" accessibilityRole="header" numberOfLines={1} style={{ flex: 1 }}>
              {row.label}
            </T>
          </View>
        </View>
      }
      caption={kindWords(row) + " of " + parentName + " · " + modelWords(row) + " · " + elapsedWords(row, now)}
      footer={
        <View style={{ paddingHorizontal: space.lg, paddingTop: space.sm, paddingBottom: insets.bottom + space.sm, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.line, gap: space.sm }}>
          {row.stoppable && isWorking(row) && <Button title="Stop worker" variant="danger" wide onPress={() => confirmStop(row.chatId, row.id, row.label, "helper")} />}
          <Button title="Open parent chat" variant="secondary" wide onPress={back} />
        </View>
      }
    >
      <View style={{ flexDirection: "row", gap: space.sm }}>
        <Badge label={statusWords[row.status]} tone={DOT[row.status]} />
      </View>
      {!!detail?.prompt && (
        <View style={{ gap: space.xs }}>
          <Label>{parentName + " asked"}</Label>
          <View style={[bubble, { backgroundColor: colors.sunken }]}>
            <Markdown user text={detail.prompt} plain={!markdown} />
          </View>
        </View>
      )}
      <View style={{ gap: space.xs }}>
        <Label>{detail ? (detail.log.length === 1 ? "1 step" : detail.log.length + " steps") : "Steps"}</Label>
        {detail === undefined ? (
          <T variant="footnote" color="muted">Loading…</T>
        ) : detail === null ? (
          <T variant="footnote" color="muted">Couldn't read this worker's steps.</T>
        ) : detail.log.length === 0 ? (
          <T variant="footnote" color="muted">{isWorking(row) ? "No steps yet." : "No steps."}</T>
        ) : (
          detail.log.map((step) => (
            <View key={step.id} style={[bubble, { flexDirection: "row", alignItems: "center", gap: space.sm }]}>
              <StepMark status={(step.status ?? "Done") as Step["status"]} size={14} />
              <T variant="footnote" style={{ flex: 1 }} selectable>
                {step.label}
              </T>
            </View>
          ))
        )}
      </View>
      {requests.map((request) => (
        <RequestPanel key={request.id} request={request} bot={parentBot} maxHeight={420} />
      ))}
      {(row.status === "failed" || row.status === "stopped") && !!row.detail && (
        <T variant="callout" color={row.status === "failed" ? "danger" : "muted"} selectable>
          {row.detail}
        </T>
      )}
      {!!detail?.result && (
        <View style={{ gap: space.xs }}>
          <Label>Result</Label>
          <View style={[bubble, { backgroundColor: colors.successSoft }]}>
            <T variant="callout" selectable>
              {detail.result}
            </T>
          </View>
        </View>
      )}
      <T variant="footnote" color="muted">
        {"A worker thread is read-only. Talk to " + parentName + " in the parent chat."}
      </T>
    </Page>
  );
}
