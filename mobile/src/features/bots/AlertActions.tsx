// What a person can do with a proactive alert ("proactive-team-v1"), under the alert in a chat and on its Feed
// card, as on the computer (desktop/src/AlertActions.tsx). "Take care of it" starts a normal turn in the person's
// chat with what the bot offered: its tools ask for approval as usual. "Not now" holds what it was about back for
// a day. The 👍 and 👎 ratings stay where they were. Only the person the alert was for is sent it.
import { openChat } from "@/features/chat/navigate";
import * as WebBrowser from "expo-web-browser";
import { useEffect, useState } from "react";
import { ActivityIndicator, View } from "react-native";
import type { ProactiveAlert, ProactiveTrace } from "@/link/types";
import { useCapability, useMember } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { Button, radius, space, T, Tap, useTheme } from "@/ui";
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
  botId,
  alert,
  chatId,
  showActions = true,
}: {
  botId: string;
  alert?: ProactiveAlert;
  /** The chat the alert is shown in, if any: taking it there opens nothing. */
  chatId?: string;
  /** False on finished Feed cards so the owner can still inspect "Why this appeared". */
  showActions?: boolean;
}) {
  const { colors } = useTheme();
  const teamSupported = useCapability(PROACTIVE_TEAM);
  const traceSupported = useCapability(PROACTIVE_TRACES);
  const member = useMember();
  const canTrace = !member && traceSupported;
  const [busy, setBusy] = useState(false);
  const [whyOpen, setWhyOpen] = useState(false);
  const [whyState, setWhyState] = useState<"idle" | "loading" | "done" | "error">("idle");
  const [trace, setTrace] = useState<ProactiveTrace | null>(null);
  const runId = alert?.runId;

  useEffect(() => {
    setWhyOpen(false);
    setWhyState("idle");
    setTrace(null);
  }, [botId, runId]);

  if (!alert?.runId) return null;
  const actionsVisible = showActions && teamSupported;
  if (!actionsVisible && !canTrace) return null;

  const act = async (action: "take" | "later") => {
    if (busy) return;
    setBusy(true);
    const answer = await attempt(api.proactiveAct(botId, alert.runId, action));
    // On success the buttons stay off until the alert comes back marked chosen, so a second tap can't take it twice.
    if (!answer) setBusy(false);
    if (action === "take" && answer?.chatId && answer.chatId !== chatId) openChat(answer.chatId);
  };

  const toggleWhy = async () => {
    const next = !whyOpen;
    setWhyOpen(next);
    if (!next || whyState === "done" || whyState === "loading") return;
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

  return (
    <View style={{ gap: space.sm }}>
      {actionsVisible && alert.chosen && (
        <T variant="footnote" color="muted">
          {alert.chosen === "take" ? ALERT.taken : ALERT.held}
        </T>
      )}
      {actionsVisible && !alert.chosen && !!alert.offer && (
        <T variant="subhead" weight="600">
          {alert.offer}
        </T>
      )}
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm }}>
        {actionsVisible && !alert.chosen && !!alert.offer && (
          <Button title={ALERT.take} size="sm" disabled={busy} onPress={() => void act("take")} accessibilityLabel={ALERT.take + ": " + alert.offer} />
        )}
        {actionsVisible && !alert.chosen && (
          <Button title={ALERT.later} variant="ghost" size="sm" disabled={busy} onPress={() => void act("later")} />
        )}
        {canTrace && (
          <Button
            title={whyOpen ? ALERT.whyHide : ALERT.why}
            variant="ghost"
            size="sm"
            onPress={() => void toggleWhy()}
          />
        )}
      </View>
      {canTrace && whyOpen && (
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
}
