// The first-agent setup's one learning question on the phone, as on the computer (desktop/src/LearningSetup.tsx),
// in the same words. Only the computer's owner sees it, and only while no device has answered. The answer is kept
// on the phone until the computer has it (src/state/learning.ts), so an offline or interrupted answer still lands
// once. Setup that ends unanswered records "skip": learning stays off until chosen, and no device asks again.
import { useEffect } from "react";
import { View } from "react-native";
import { answerSetup, loadLearning, useLearning } from "@/state/learning";
import { useApp } from "@/state/store";
import { Button, Group, space, T } from "@/ui";
import { asksSetup, LEARNING_COPY, LEARNING_POLICY_CAP } from "../../../../desktop/src/shared/learningConsent";

const isOwner = () => useApp.getState().parts.meta?.you?.kind !== "member";
const hasPolicy = () => !!useApp.getState().parts.meta?.capabilities?.includes(LEARNING_POLICY_CAP);

/** Whether setup still owes the question an answer: asked, and no answer waiting on the phone. */
export function owesAnswer(): boolean {
  const state = useLearning.getState();
  return hasPolicy() && asksSetup(state.view, isOwner()) && !state.queue.some((i) => i.key === "setup");
}

/** Setup is over: an unanswered question is recorded as skipped, never as yes. */
export async function endSetupUnanswered(): Promise<void> {
  if (owesAnswer()) await answerSetup("skip");
}

export function LearningQuestion({ primary }: { /** The computer setup creates the bot on is the one the phone's calls reach. */ primary: boolean }) {
  const cap = useApp((s) => !!s.parts.meta?.capabilities?.includes(LEARNING_POLICY_CAP));
  const owner = useApp((s) => s.parts.meta?.you?.kind !== "member");
  const view = useLearning((s) => s.view);
  const waiting = useLearning((s) => s.queue.find((i) => i.key === "setup"));
  const answeredHere = useLearning((s) => s.answered);
  useEffect(() => {
    if (cap && owner && primary && !view) void loadLearning();
  }, [cap, owner, primary, !view]);
  if (!cap || !owner || !primary) return null;
  const answer = (waiting?.change.setup ?? answeredHere) as "yes" | "no" | "skip" | undefined;
  if (!answer && !asksSetup(view, owner)) return null;
  return (
    <Group>
      <View style={{ padding: space.md, gap: space.sm }} accessibilityRole="summary">
        <T variant="headline" accessibilityRole="header">{LEARNING_COPY.question}</T>
        {answer === "yes" || answer === "no" ? (
          <T color="muted" accessibilityLiveRegion="polite">{answer === "yes" ? LEARNING_COPY.answeredYes : LEARNING_COPY.answeredNo}</T>
        ) : (
          <>
            <T color="muted">{LEARNING_COPY.body}</T>
            <Button title={LEARNING_COPY.yes} wide wrapLabel onPress={() => { useLearning.setState({ answered: "yes" }); void answerSetup("yes"); }} />
            <Button title={LEARNING_COPY.no} variant="secondary" wide accessibilityLabel={LEARNING_COPY.noLabel} onPress={() => { useLearning.setState({ answered: "no" }); void answerSetup("no"); }} />
          </>
        )}
      </View>
    </Group>
  );
}
