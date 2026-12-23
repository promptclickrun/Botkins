// Direct approval sheet for node-host permission requests (`nodeJob: true` / `node-job-*`).
// Node-host jobs are not backed by a chat, so tapping a node approval notification or Home row
// opens this sheet directly instead of navigating to `/chat/[id]`.
import { router, useLocalSearchParams } from "expo-router";
import { ShieldAlert, ShieldCheck } from "lucide-react-native";
import { useEffect, useState } from "react";
import { Alert, useWindowDimensions, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { looksDangerous, wordsFor } from "@/features/chat/request/logic";
import { Code, Disclosure, Frame, HOLD_EXTRA, HoldToAllow, Pair } from "@/features/chat/request/parts";
import { useWorkAccess } from "@/features/home/useWorkAccess";
import { switchToHost, whenSynced } from "@/features/open/opening";
import type { AgentRequest, RequestAnswer } from "@/link/types";
import { api, attempt } from "@/state/link";
import { isNodeJobRequest } from "@/state/pushRouting";
import { useApp } from "@/state/store";
import { Button, DecisionModal, LinkBanner, Loading, radius, space, T, useTheme } from "@/ui";
import { shownText } from "@/ui/shownText";
import { canAnswer } from "../../../../desktop/src/shared/inboxDecisions";

function findNodeRequest(
  requests: AgentRequest[] | undefined,
  requestId?: string,
  chatId?: string,
): AgentRequest | undefined {
  if (!requests?.length) return undefined;
  if (requestId) return requests.find(item => item.id === requestId && isNodeJobRequest(item));
  if (chatId) return requests.find(item => item.chatId === chatId && isNodeJobRequest(item));
  return requests.find((item) => isNodeJobRequest(item));
}

export default function NodeApprovalSheet() {
  const { request: requestId, chat: chatId, host } = useLocalSearchParams<{
    request?: string;
    chat?: string;
    host?: string;
  }>();
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const { height } = useWindowDimensions();
  const [ready, setReady] = useState(!host);
  const [busy, setBusy] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  const requests = useApp((state) => state.parts.live?.requests);
  const synced = useApp((state) => state.synced);
  const hostName = useApp((state) => state.pairing?.name ?? "This computer");
  const found = findNodeRequest(requests, requestId, chatId);
  // The rules every other request has: the owner's own, and only while its computer is there.
  const viewer = useWorkAccess()(found?.id ?? "");
  const away = !!found && !viewer?.live;
  const request = found && canAnswer({ ...found, nodeJob: true }, viewer) ? found : undefined;

  useEffect(() => {
    let active = true;
    void (async () => {
      if (host) await switchToHost(host);
      await whenSynced();
      if (active) setReady(true);
    })();
    return () => {
      active = false;
    };
  }, [host]);

  const close = () => {
    if (router.canGoBack()) router.back();
    else router.replace("/");
  };

  const respond = async (answer: RequestAnswer, which: string) => {
    if (!request || !synced || busy) return;
    setBusy(which);
    const shownWhole = request.review && ["approve", "today", "remember"].includes(answer.action);
    const ok = await attempt(
      api.respond(request.id, shownWhole ? { ...answer, reviewed: true } : answer).then(() => true),
    );
    setBusy(null);
    if (ok) {
      setDone(true);
      close();
    }
  };

  if (!ready || !synced) {
    return (
      <View style={{ flex: 1, padding: space.xl, paddingBottom: insets.bottom + space.xl, gap: space.md }}>
        <LinkBanner animate={false} />
        <View style={{ flex: 1, justifyContent: "center" }}><Loading /></View>
        <Button title="Close" variant="secondary" onPress={close} />
      </View>
    );
  }

  if (!request) {
    return (
      <View style={{ flex: 1, justifyContent: "center", alignItems: "center", padding: space.xl, gap: space.md }}>
        <ShieldCheck size={36} color={colors.muted} />
        <T variant="headline" center>
          {done ? "Decision sent" : away ? "Waiting for your computer" : found ? "Only the owner can answer this" : "This approval is no longer waiting"}
        </T>
        <T variant="subhead" color="muted" center>
          {done
            ? "Answer sent to the node host."
            : away ? "You can answer when it is back online."
              : found ? "It is waiting on the computer that asked."
                : "It may have been answered elsewhere or timed out."}
        </T>
        <Button title="Close" variant="secondary" onPress={close} />
      </View>
    );
  }

  const danger = looksDangerous(request);
  const words = wordsFor("permission", true);
  const approve = () => void respond({ action: "approve" }, "approve");
  const always = () => void respond({ action: "remember" }, "remember");
  const subtitleParts = [
    request.sourceBotName && request.sourceHostName
      ? `${request.sourceBotName} on ${request.sourceHostName}`
      : request.sourceBotName || request.sourceHostName,
    `Target: ${request.targetHostName || hostName}`,
  ].filter(Boolean);

  const missing = request.review && !request.detail?.trim();
  const header = (
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
          <View
            style={{
              width: 36,
              height: 36,
              borderRadius: radius.md,
              backgroundColor: danger ? colors.dangerSoft : colors.sunken,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <ShieldAlert size={20} color={danger ? colors.danger : colors.accent} />
          </View>
          <View style={{ flex: 1 }}>
            <T variant="footnote" color="muted">
              Node host approval
            </T>
            <T variant="subhead" weight="600">
              {shownText(subtitleParts.join(" · "))}
            </T>
          </View>
        </View>

  );
  const actions = missing ? <Button title="Deny" disabled={!!busy} onPress={() => void respond({ action: "deny" }, "deny")} /> : (
      <View style={{ gap: space.xs }}>
        <Pair
          quiet={{
            label: words.quiet,
            render: (style) => (
              <Button
                title={words.quiet}
                variant="secondary"
                style={style}
                loading={busy === "deny"}
                disabled={!!busy}
                onPress={() => void respond({ action: "deny" }, "deny")}
              />
            ),
          }}
          main={
            danger
              ? {
                  label: "Hold to " + words.main.toLowerCase(),
                  extra: HOLD_EXTRA,
                  render: (style) => (
                    <HoldToAllow
                      label={words.main}
                      style={style}
                      busy={busy === "approve"}
                      disabled={!!busy}
                      onConfirm={approve}
                    />
                  ),
                }
              : {
                  label: words.main,
                  render: (style) => (
                    <Button
                      title={words.main}
                      style={style}
                      loading={busy === "approve"}
                      disabled={!!busy}
                      onPress={approve}
                    />
                  ),
                }
          }
        />
        <Button
          title="Allow for today"
          variant="secondary"
          wide
          loading={busy === "today"}
          disabled={!!busy}
          onPress={() => void respond({ action: "today" }, "today")}
        />
        {!!words.remember && (
          <Button
            title={words.remember}
            variant="ghost"
            size="sm"
            wide
            loading={busy === "remember"}
            disabled={!!busy}
            onPress={
              danger
                ? () =>
                    Alert.alert(words.remember + "?", "This node operation will be allowed without asking again.", [
                      { text: "Cancel", style: "cancel" },
                      { text: words.remember ?? "Always allow", style: "destructive", onPress: always },
                    ])
                : always
            }
          />
        )}
      </View>
  );
  return (
    <DecisionModal title="Node host approval" framed close={close}>
          <Frame key={request.id + request.detail} review={!missing} deny={() => void respond({ action: "deny" }, "deny")} room={Math.max(100, height - insets.top - insets.bottom - 72)} actions={actions}>
            {header}
            <T variant="title2" selectable>{shownText(request.title)}</T>
            {!!request.label && <T variant="subhead" color="muted" selectable>{shownText(request.label, { lines: true })}</T>}
            {!!request.preview && <Code danger={danger}>{shownText(request.preview, { lines: true })}</Code>}
            {missing && <T color="danger">The full request is missing. You can’t approve it.</T>}
            {!!request.detail && (request.preview && !request.review ? (
              <Disclosure title="Full request"><Code>{shownText(request.detail, { lines: true })}</Code></Disclosure>
            ) : <Code danger={danger}>{shownText(request.detail, { lines: true })}</Code>)}
          </Frame>
    </DecisionModal>
  );
}
