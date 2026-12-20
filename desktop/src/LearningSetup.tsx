// The first-agent setup's one learning question ("learning-policy-v1"), in the existing wizard's second step
// (src/FirstBot.tsx), for the computer the learning calls reach (the Settings computer, desktop/unified-hosts.mjs
// routeUnifiedCall). It shows only to that computer's owner and only while no device has answered.
// - What shows after a tap is that computer's decision: an answer from another device wins, and says so.
// - An answer from another device clears the question here too: the owner-only marker
//   (`settings.learningRevision`) moves and the view is read again. No polling.
// - Leaving setup without an answer records "skip", before the bot is made, only when this step showed the
//   question for that same computer. A failed save stops there (finish() is false), and an answer still on its
//   way is waited for, never raced.
// The phone asks the same, in the same words (mobile/src/features/firstRun/LearningQuestion.tsx).
import { useEffect, useRef, useState } from "react";
import { CircleAlert, LoaderCircle } from "lucide-react";
import { asksSetup, decidedText, LEARNING_COPY, LEARNING_POLICY_CAP, type Intent, type PolicyChange, type PolicyResult, type PolicyView, policyAvailable, sendIntent, setupIntent } from "./shared/learningConsent";

/** A learning write bound to the computer it was made for: refused if Settings moved since (desktop/unified-hosts.mjs checkLearningTarget). */
export const sendTo = (host: string) => (change: PolicyChange) => api.setLearningPolicy(change, host) as Promise<PolicyResult>;
import type { State } from "./types";

const api = window.botkins;

/** The computer the learning calls reach, and whether this person owns it and it has the policy. */
export function learningTarget(remote?: State["remote"]): { host: string; eligible: boolean } {
  if (remote?.unified) {
    const host = remote.settingsHost ?? "local";
    if (host === "local") return { host, eligible: true };
    const status = remote.unifiedHosts?.find((h) => h.id === host);
    return { host, eligible: status?.state === "online" && !status.member && !!status.capabilities?.includes(LEARNING_POLICY_CAP) };
  }
  if (!remote?.using) return { host: "local", eligible: true };
  return { host: remote.using.id, eligible: !remote.using.member && !!remote.using.capabilities?.includes(LEARNING_POLICY_CAP) };
}

type Answer = { choice: "yes" | "no" | "skip"; requestId: string; done?: boolean; text?: string };

export function useLearningSetup(remote?: State["remote"], marker?: number) {
  const { host, eligible } = learningTarget(remote);
  const [view, setView] = useState<PolicyView | null>(null);
  const [answer, setAnswer] = useState<Answer | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  // One request id per answer: a second tap or a retry after a lost reply sends the same one.
  const intents = useRef(new Map<string, Intent>());
  const inFlight = useRef<Promise<boolean> | null>(null);
  const shownFor = useRef<string | null>(null);
  const current = useRef(host);
  current.current = host;
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => void (live.current = false);
  }, []);
  // Another computer: nothing carries over.
  useEffect(() => {
    setView(null);
    setAnswer(null);
    setProblem("");
    intents.current.clear();
    inFlight.current = null;
    shownFor.current = null;
  }, [host, eligible]);
  useEffect(() => {
    if (!eligible) return;
    const asked = host;
    let live = true;
    api
      .learningPolicy()
      .then((v) => {
        const next = v as PolicyView;
        // Dropped when it answers for a computer that is no longer the target, or is older than what shows.
        if (!live || current.current !== asked) return;
        setView((held) => (held && policyAvailable(held) && policyAvailable(next) && next.revision < held.revision ? held : next));
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [host, eligible, marker]);
  const asks = eligible && asksSetup(view, true);
  if (asks) shownFor.current = host;
  const send = (choice: "yes" | "no" | "skip"): Promise<boolean> => {
    if (inFlight.current) return inFlight.current;
    // Made against the view the question was shown with.
    if (!policyAvailable(view)) return Promise.resolve(false);
    const asked = host;
    const intent = intents.current.get(choice) ?? setupIntent(choice, view);
    intents.current.set(choice, intent);
    setBusy(true);
    setProblem("");
    setAnswer({ choice, requestId: intent.requestId });
    // Sent only to the computer this question was asked for, and stopped once the target moved.
    const run = sendIntent(intent, sendTo(asked), () => live.current && current.current === asked)
      .then((out) => {
        if (out.status === "cancelled" || current.current !== asked) return false;
        setView(out.result.view);
        const elsewhere = out.result.reason === "answered";
        setAnswer({ choice, requestId: intent.requestId, done: true, text: decidedText(out.result.view, elsewhere) ?? out.message ?? "" });
        return true;
      })
      .catch(() => {
        if (current.current === asked) {
          setProblem("Botkins couldn't save your answer. Try again.");
          setAnswer(null);
        }
        return false;
      })
      .finally(() => {
        inFlight.current = null;
        if (current.current === asked) setBusy(false);
      });
    inFlight.current = run;
    return run;
  };
  const decided = answer?.done && answer.choice !== "skip" ? answer.text ?? "" : null;
  const shows = eligible && (asks || !!decided || (busy && answer?.choice !== "skip"));
  return {
    asks,
    answer: (choice: "yes" | "no") => void send(choice),
    /**
     * Setup is over, before the bot is made. An answer on its way is waited for. An unanswered question this step
     * showed for this computer is recorded as skipped (never yes). False when that save failed: nothing is made.
     */
    finish: async (): Promise<boolean> => {
      if (inFlight.current && !(await inFlight.current) && answer?.choice !== "skip") return false;
      if (answer?.done || shownFor.current !== host || !asksSetup(view, eligible)) return true;
      const saved = await send("skip");
      if (!saved) setProblem("Botkins couldn't save that you skipped this. Answer it, or try again.");
      return saved;
    },
    node: shows ? <LearningQuestion busy={busy} decided={decided} problem={problem} answer={(c) => void send(c)} /> : null,
  };
}

export function LearningQuestion({ busy, decided, problem, answer }: { busy: boolean; decided: string | null; problem: string; answer: (choice: "yes" | "no") => void }) {
  return (
    <section className="learning-setup" aria-labelledby="learning-setup-title">
      <h3 id="learning-setup-title">{LEARNING_COPY.question}</h3>
      {decided === null ? (
        <>
          <p>{busy ? "Saving your answer…" : LEARNING_COPY.body}</p>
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
        <p role="status">{decided}</p>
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
