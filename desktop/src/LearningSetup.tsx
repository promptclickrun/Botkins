// The first-agent setup's one learning question ("learning-policy-v1"), in the existing wizard's second step
// (src/FirstBot.tsx). It shows only to the computer's owner and only while no device has answered. Leaving setup
// without an answer records "skip", so learning stays off until chosen and no device asks again.
// The phone asks the same, in the same words (mobile/src/features/firstRun/LearningQuestion.tsx).
import { useEffect, useRef, useState } from "react";
import { CircleAlert, LoaderCircle } from "lucide-react";
import { asksSetup, LEARNING_COPY, LEARNING_POLICY_CAP, type Intent, type PolicyView, settle, setupIntent } from "./shared/learningConsent";
import type { State } from "./types";

const api = window.botkins;

/** Sends one intent, resending once against a newer revision when settle says so. Returns the message to show, if any. */
export async function sendIntent(intent: Intent, view: (next: PolicyView) => void): Promise<string | undefined> {
  let current = intent;
  for (let i = 0; i < 2; i++) {
    const result = await api.setLearningPolicy(current.change);
    view(result.view as PolicyView);
    const next = settle(current, result as never);
    if (next.done) return next.message;
    current = next.resend;
  }
  return LEARNING_COPY.changedElsewhere;
}

/** Whether the setup computer can take the answer, and is this person's own. */
const ownsSetupHost = (remote?: State["remote"]) => !remote?.using || (!remote.using.member && !!remote.using.capabilities?.includes(LEARNING_POLICY_CAP));

export function useLearningSetup(remote?: State["remote"]) {
  const [view, setView] = useState<PolicyView | null>(null);
  const [answer, setAnswer] = useState<"yes" | "no" | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const [problem, setProblem] = useState("");
  // One request id per answer: a second tap or a retry after a lost reply sends the same one.
  const intents = useRef(new Map<string, Intent>());
  const owner = ownsSetupHost(remote);
  useEffect(() => {
    if (!owner) return;
    let live = true;
    api.learningPolicy().then((v) => live && setView(v as PolicyView)).catch(() => {});
    return () => {
      live = false;
    };
  }, [owner]);
  const asks = asksSetup(view, owner) || answer !== null;
  const send = async (choice: "yes" | "no" | "skip") => {
    const intent = intents.current.get(choice) ?? setupIntent(choice);
    intents.current.set(choice, intent);
    setBusy(true);
    setProblem("");
    try {
      const message = await sendIntent(intent, setView);
      if (choice !== "skip") setAnswer(choice);
      setNote(message ?? (choice === "yes" ? LEARNING_COPY.answeredYes : choice === "no" ? LEARNING_COPY.answeredNo : ""));
      return true;
    } catch {
      setProblem("Botkins couldn't save your answer. Try again.");
      return false;
    } finally {
      setBusy(false);
    }
  };
  return {
    asks,
    answer: (choice: "yes" | "no") => void send(choice),
    /** Setup is over: an unanswered question is recorded as skipped, never as yes. */
    finish: async () => {
      if (answer === null && asksSetup(view, owner)) await send("skip").catch(() => false);
    },
    node: asks ? <LearningQuestion busy={busy} answered={answer} note={note} problem={problem} answer={(c) => void send(c)} /> : null,
  };
}

export function LearningQuestion({ busy, answered, note, problem, answer }: { busy: boolean; answered: "yes" | "no" | null; note: string; problem: string; answer: (choice: "yes" | "no") => void }) {
  return (
    <section className="learning-setup" aria-labelledby="learning-setup-title">
      <h3 id="learning-setup-title">{LEARNING_COPY.question}</h3>
      {answered === null ? (
        <>
          <p>{LEARNING_COPY.body}</p>
          <div className="learning-setup-actions">
            <button type="button" className="welcome-primary" disabled={busy} onClick={() => answer("yes")}>
              {busy ? <LoaderCircle size={15} className="spin" /> : null}
              {LEARNING_COPY.yes}
              <span className="learning-setup-tag">Recommended</span>
            </button>
            <button type="button" className="welcome-secondary" disabled={busy} aria-label={LEARNING_COPY.noLabel} onClick={() => answer("no")}>
              {LEARNING_COPY.no}
            </button>
          </div>
        </>
      ) : (
        <p role="status">{note}</p>
      )}
      {problem && (
        <div className="welcome-problem" role="alert">
          <CircleAlert size={16} />
          <span>{problem}</span>
        </div>
      )}
    </section>
  );
}
