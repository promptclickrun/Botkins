// The first-agent setup's one learning question on the phone, as on the computer (desktop/src/LearningSetup.tsx),
// in the same words, for the computer the first bot is made on (`host`). Only that computer's owner sees it, and
// only while no device has answered. What shows after a tap is that computer's decision: its answer from another
// device wins over this phone's tap, and an answer still on its way says so. Only this step, having shown the
// question for that same computer, may record "skip" when setup ends unanswered (src/state/learning.ts).
import { useEffect } from "react";
import { View } from "react-native";
import { answerSetup, hostLearning, learningReady, loadLearning, markAsked, useLearning } from "@/state/learning";
import { useApp } from "@/state/store";
import { Button, Group, space, T } from "@/ui";
import { asksSetup, LEARNING_COPY } from "../../../../desktop/src/shared/learningConsent";

/** Whether setup still owes `host` an answer: this step asked it there, and nothing was answered or sent. */
export function owesAnswer(host: string | null | undefined): boolean {
  if (!host || !learningReady(host)) return false;
  const state = hostLearning(host);
  return state.asked && !state.setup && asksSetup(state.view, true) && !state.queue.some((i) => i.key === "setup");
}

/** Setup is over: an unanswered question is recorded as skipped for that same computer, never as yes. */
export async function endSetupUnanswered(host: string | null | undefined): Promise<void> {
  if (owesAnswer(host)) await answerSetup(host!, "skip");
}

/** The words for what the computer decided, or where the answer is. */
export function setupStatus(state: ReturnType<typeof hostLearning>, online: boolean): string | null {
  const setup = state.setup;
  if (!setup || setup.answer === "skip") return null;
  if (setup.result === "failed") return state.message || "Botkins couldn't save your answer. Try again.";
  if (setup.result === "applied" || setup.result === "answered") {
    const on = setup.consent === "yes" || (setup.consent === "legacy" && state.view && "on" in state.view && state.view.on);
    const decided = on ? LEARNING_COPY.answeredYes : LEARNING_COPY.answeredNo;
    return setup.result === "answered" ? LEARNING_COPY.answeredElsewhere + " " + decided : decided;
  }
  if (!online) return state.durable ? "Saved on this phone. It goes to your computer when it's back." : "Not saved on this phone yet. Keep Botkins open until your computer is back.";
  return "Saving your answer…";
}

export function LearningQuestion({ host }: { /** The computer the first bot is made on. */ host: string | null }) {
  const state = useLearning((s) => (host ? s.hosts[host] : undefined));
  const ready = useApp(() => (host ? learningReady(host) : false));
  const online = useApp(() => !!host && ready);
  useEffect(() => {
    if (host && ready && !state?.view) void loadLearning(host);
  }, [host, ready, !state?.view]);
  const asks = !!host && ready && asksSetup(state?.view, true);
  useEffect(() => {
    if (host && asks && !state?.asked) markAsked(host);
  }, [host, asks, state?.asked]);
  if (!host || !state) return null;
  const status = setupStatus(state, online);
  if (!status && !asks) return null;
  const answering = !!state.setup && !state.setup.result;
  return (
    <Group>
      <View style={{ padding: space.md, gap: space.sm }} accessibilityRole="summary">
        <T variant="headline" accessibilityRole="header">{LEARNING_COPY.question}</T>
        {status ? (
          <T color={state.setup?.result === "failed" ? "danger" : "muted"} accessibilityLiveRegion="polite">{status}</T>
        ) : (
          <T color="muted">{LEARNING_COPY.body}</T>
        )}
        {(!state.setup || state.setup.result === "failed") && asks && (
          <>
            <Button title={LEARNING_COPY.yes} wide wrapLabel loading={answering && state.setup?.answer === "yes"} disabled={answering} onPress={() => void answerSetup(host, "yes")} />
            <Button title={LEARNING_COPY.no} variant="secondary" wide accessibilityLabel={LEARNING_COPY.noLabel} disabled={answering} onPress={() => void answerSetup(host, "no")} />
          </>
        )}
      </View>
    </Group>
  );
}
