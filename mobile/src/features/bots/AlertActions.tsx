import { A2uiSurface } from "@/features/chat/A2uiSurface";
import { openChat } from "@/features/chat/navigate";
import { quoteOf } from "@/features/chat/side";
import { keepDraft } from "@/features/chat/split";
import * as WebBrowser from "expo-web-browser";
import { Check, ChevronDown, ChevronUp, Clock, Info, MessageCircle } from "lucide-react-native";
import { useRef, useState, type ReactNode } from "react";
import { ActivityIndicator, ScrollView, StyleSheet, useWindowDimensions, View } from "react-native";
import type { ProactiveAlert, ProactiveTrace } from "@/link/types";
import { useHostCapability, useHostMember } from "@/state/hooks";
import { api, attempt, boundApi, hostView, startBotThread } from "@/state/link";
import { useApp } from "@/state/store";
import { can } from "@/state/team";
import { hostOfId } from "@/state/unified";
import { IconButton, InlineCard, radius, space, T, Tap, useTheme } from "@/ui";
import { proactiveSurface, type ProactiveAction } from "../../../../desktop/src/shared/proactiveCard";
import { ALERT, PROACTIVE_TEAM, PROACTIVE_TRACES, TRACE_FILTER_REASON, TRACE_OUTCOME, TRACE_REASON } from "./proactive";

const isSafeUrl = (url?: string): url is string => typeof url === "string" && /^https?:\/\//i.test(url);

function formatTraceTime(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  try {
    return new Date(ms).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  } catch {
    return iso;
  }
}

export function AlertActions({
  botId, alert, title, body, deadlineAt, chatId, onOpenChat = openChat, discuss, showActions = true, provenance, children,
}: {
  botId: string;
  alert: ProactiveAlert;
  title: string;
  body: string;
  deadlineAt?: number;
  chatId?: string;
  onOpenChat?: (id: string) => void;
  discuss?: () => Promise<void>;
  children?: ReactNode;
  provenance?: ReactNode;
  /** False on finished Feed cards so the owner can still inspect "Why this appeared". */
  showActions?: boolean;
}) {
  const { colors } = useTheme();
  const { height } = useWindowDimensions();
  const hostId = useApp(state => hostOfId(botId, state.pairing?.serverId ?? null));
  const active = useHostCapability(PROACTIVE_TEAM, hostId) && showActions;
  const traceSupported = useHostCapability(PROACTIVE_TRACES, hostId);
  const canTrace = !useHostMember(hostId) && traceSupported;
  const access = useApp(state => {
    const source = state.unified && hostId ? hostView(hostId).parts : state.parts;
    if (state.unified && hostId !== state.pairing?.serverId && !source.meta) return "none";
    if (!can(source, "agents", "chat")) return "none";
    return can(source, "chats", "create") && can(source, "chats", "view") ? "discuss" : "reply";
  });
  const canDiscuss = access === "discuss";
  const online = useApp(state => state.synced && !state.pendingBaselines?.includes(hostId ?? "") && (state.unified && hostId
    ? state.unifiedHosts.some(host => host.id === hostId && host.included && host.state === "online") : state.link === "online"));
  const inFlight = useRef(false);
  const [sent, setSent] = useState<ProactiveAction>();
  const [busy, setBusy] = useState(false);
  const [whyOpen, setWhyOpen] = useState(false);
  const [whyState, setWhyState] = useState<"idle" | "loading" | "done" | "error">("idle");
  const [trace, setTrace] = useState<ProactiveTrace | null>(null);
  const act = async (action: ProactiveAction | "discuss") => {
    if (inFlight.current) return;
    if (!online) throw new Error("Reconnect to the computer to respond.");
    const bound = boundApi();
    inFlight.current = true;
    setBusy(true);
    try {
      if (action === "discuss") {
        if (discuss) return await discuss();
        const id = await startBotThread(botId);
        if (!bound.isCurrent()) return;
        keepDraft(id, { quote: quoteOf([title, body].filter(Boolean).join("\n\n")) });
        onOpenChat(id);
        return;
      }
      const answer = await bound.api.proactiveAct(botId, alert.runId, action);
      if (!bound.isCurrent()) return;
      if (action === "later" ? !answer?.until : !answer?.chatId) throw new Error("The computer didn’t confirm your choice.");
      // The work starts on the computer; the person stays where they are (no chat opens, even a different one).
      setSent(action);
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };
  const card = proactiveSurface({ alert, title, body, deadlineAt, canReply: active && access !== "none", sent, act });

  const toggleWhy = async () => {
    const next = !whyOpen;
    setWhyOpen(next);
    if (!canTrace || !next || whyState === "done" || whyState === "loading") return;
    setWhyState("loading");
    const found = await attempt(api.proactiveTrace(botId, alert.runId));
    if (found === undefined) {
      setWhyState("error");
      return;
    }
    setTrace(found);
    setWhyState("done");
  };

  const reasonLabel = (reason: string) => TRACE_REASON[reason as keyof typeof TRACE_REASON] ?? reason;
  const outcomeLabel = (outcome: string) => TRACE_OUTCOME[outcome as keyof typeof TRACE_OUTCOME] ?? outcome;
  const filterReasonLabel = (reason: string) => TRACE_FILTER_REASON[reason] ?? reason;

  const details = (canTrace || provenance) && (
    <View style={{ gap: space.sm }}>
      <Tap accessibilityRole="button" accessibilityState={{ expanded: whyOpen }} accessibilityLabel={whyOpen ? ALERT.whyHide : ALERT.why}
        onPress={() => void toggleWhy()} style={{ flexDirection: "row", gap: space.sm, minHeight: 44, alignItems: "center" }}>
        <Info size={16} color={colors.muted} />
        <T variant="subhead" color="muted" style={{ flex: 1 }}>{whyOpen ? ALERT.whyHide : ALERT.why}</T>
        {whyOpen ? <ChevronUp size={16} color={colors.muted} /> : <ChevronDown size={16} color={colors.muted} />}
      </Tap>
      {whyOpen && provenance}
      {canTrace && whyOpen && !(provenance && whyState === "done" && !trace) && (
        <View style={{ gap: space.xs, padding: space.md, borderRadius: radius.md, backgroundColor: colors.sunken }}>
          {whyState === "loading" && (
            <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
              <ActivityIndicator size="small" color={colors.muted} />
              <T variant="footnote" color="muted">
                Loading trace…
              </T>
            </View>
          )}
          {whyState === "error" && (
            <T variant="footnote" color="muted">
              Couldn't load the trace for this alert.
            </T>
          )}
          {whyState === "done" && !trace && (
            <T variant="footnote" color="muted">
              {ALERT.whyEmpty}
            </T>
          )}
          {whyState === "done" && trace && (
            <>
              <T variant="footnote" weight="600" color="ink">
                {reasonLabel(trace.wakeReason)} · {trace.outcome === "silent" && trace.delivery?.to === "feed" ? "Saved quietly to Feed" : outcomeLabel(trace.outcome)} · {formatTraceTime(trace.observedAt || trace.createdAt)}
              </T>
              {trace.sources.length > 0 && (
                <View style={{ gap: 2 }}>
                  <T variant="caption" color="muted">
                    Sources read ({trace.sources.length})
                  </T>
                  {trace.sources.map((src) =>
                    isSafeUrl(src.url) ? (
                      <Tap
                        key={src.evidenceId + ":" + src.tool}
                        onPress={() => void WebBrowser.openBrowserAsync(src.url!)}
                        accessibilityRole="link"
                        style={{ paddingVertical: 2 }}
                      >
                        <T variant="mono" color="accentText">
                          {src.tool} ({src.evidenceId})
                        </T>
                      </Tap>
                    ) : (
                      <T key={src.evidenceId + ":" + src.tool} variant="mono" color="ink2">
                        {src.tool} ({src.evidenceId})
                      </T>
                    ),
                  )}
                </View>
              )}
              {trace.candidates.length > 0 && (
                <View style={{ gap: 2 }}>
                  <T variant="caption" color="muted">
                    Candidates ({trace.candidates.length})
                  </T>
                  {trace.candidates.map((cand) => (
                    <T key={cand.id} variant="footnote" color="ink2">
                      {cand.id}: {outcomeLabel(cand.status)}
                      {cand.verification?.status ? " · " + cand.verification.status : ""}
                      {cand.reason ? " (" + filterReasonLabel(cand.reason) + ")" : ""}
                    </T>
                  ))}
                </View>
              )}
              {trace.filters.length > 0 && (
                <View style={{ gap: 2 }}>
                  <T variant="caption" color="muted">
                    Filters ({trace.filters.length})
                  </T>
                  {trace.filters.map((f, idx) => (
                    <T key={idx} variant="footnote" color="ink2">
                      {f.name}: {f.result}
                      {f.reason ? " (" + filterReasonLabel(f.reason) + ")" : ""}
                    </T>
                  ))}
                </View>
              )}
            </>
          )}
        </View>
      )}
    </View>
  );
  return <A2uiSurface rich chatId={chatId ?? ""} panel="markdown" surface={card.surface} onAction={card.onAction}
    localBusy={busy} localActionPending={() => inFlight.current}
    localCard={(node, error, setError) => {
      const control = (action: "later" | "discuss") => {
        if (inFlight.current) return;
        setError("");
        void attempt(act(action));
      };
      const content = <>
        <ScrollView nestedScrollEnabled keyboardShouldPersistTaps="handled" style={{ flexGrow: 0, maxHeight: Math.max(116, Math.min(360, height * 0.42)) }}
          contentContainerStyle={{ gap: space.sm }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.md, marginBottom: space.xs }}>
            {card.stamp && <View accessible accessibilityLabel={card.stamp.label} style={{ minWidth: 56, borderRadius: radius.md, backgroundColor: colors.warningSoft, paddingVertical: space.xs }}>
              <T variant="caption" color="warning" weight="700" center>{card.stamp.month}</T>
              <View style={{ borderTopWidth: StyleSheet.hairlineWidth, borderColor: colors.lineStrong, marginTop: 3, paddingTop: 2 }}>
                <T variant="title1" color="warning" center>{card.stamp.day}</T>
              </View>
            </View>}
            <View style={{ flex: 1 }}>{node("heading")}</View>
          </View>
          {!!body && node("body")}
          {children}
          {details}
        </ScrollView>
        {(active || (showActions && canDiscuss)) && <View style={{ flexShrink: 0, gap: space.sm, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.lineStrong, paddingTop: space.md }}>
          {!!error && !card.chosen && <T color="danger" variant="footnote" accessibilityRole="alert">{error}</T>}
          {!!card.replies.length && <View style={{ flexDirection: "row", gap: space.sm }}>
            {card.replies.map(({ id }) => <View key={id} style={{ flex: 1, minWidth: 0 }}>{node(id)}</View>)}
          </View>}
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 44 }}>
            {card.chosen ? <>
              <Check size={16} color={colors.muted} />
              <T variant="footnote" color="muted" accessibilityLiveRegion="polite" style={{ flexShrink: 1 }}>{card.chosen === "later" ? ALERT.held : card.selected || ALERT.taken}</T>
            </> : active && <Tap accessibilityRole="button" accessibilityLabel={ALERT.later} disabled={busy} onPress={() => control("later")}
              style={{ flexDirection: "row", minHeight: 44, alignItems: "center", gap: space.sm, paddingHorizontal: space.xs }}>
              <Clock size={16} color={colors.ink2} /><T variant="subhead" color="ink2" weight="600">{ALERT.later}</T>
            </Tap>}
            <View style={{ flex: 1 }} />
            {canDiscuss && <IconButton label="Discuss" icon={MessageCircle} variant="soft" size={44} disabled={busy} onPress={() => control("discuss")} />}
          </View>
        </View>}
      </>;
      return chatId ? <InlineCard>{content}</InlineCard> : content;
    }} />;
}
