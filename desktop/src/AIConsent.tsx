// The AI sharing choice in this window: the whole window at the first launch, before setup or anything
// else (an install from before it is asked once, at its next launch), and a sheet from Settings › Device
// access afterwards. The words are the phone's too (src/shared/aiConsent.ts).
import { useEffect, useRef, useState } from "react";
import { Files, Mic, Wrench } from "lucide-react";
import { BrandTrio } from "./BrandBots";
import { faceVars } from "./face/FaceChat";
import { faceColors } from "./shared/face";
import { AI_CONSENT_ALLOW, AI_CONSENT_CHANGE, AI_CONSENT_DENY, AI_CONSENT_ITEMS, AI_CONSENT_LEAD, AI_CONSENT_SCOPE, AI_CONSENT_TITLE, AI_CONSENT_UNSAVED, AI_OFF_ACTION, AI_OFF_LINE, PRIVACY_POLICY_URL, type AIChoice } from "./shared/aiConsent";
import "./consent.css";

const api = window.botkins;
const ICONS = { messages: Files, tools: Wrench, live: Mic } as const;
/** Clover's wash, as on the phone. */
const PAGE = faceVars(faceColors({ head: "clover", palette: "original" }, ""));

/** What can be sent, what it covers, and both answers at one size; the filled one is the answer now. A failed save stays here and says so. */
export function AIConsentBody({ current, done }: { current?: AIChoice; done?: () => void }) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const answer = async (choice: AIChoice) => {
    if (busy) return;
    setBusy(true);
    setFailed(false);
    try {
      await api.setPreferences({ aiSharing: choice });
      done?.();
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <p className="consent-lead">{AI_CONSENT_LEAD}</p>
      <ul className="consent-items">
        {AI_CONSENT_ITEMS.map(({ id, text }) => {
          const Icon = ICONS[id];
          return (
            <li key={id}>
              <Icon size={20} aria-hidden="true" />
              {text}
            </li>
          );
        })}
      </ul>
      <p className="consent-scope">
        {AI_CONSENT_SCOPE} {!current && AI_CONSENT_CHANGE + " "}
        <button type="button" className="consent-link" role="link" onClick={() => void api.openLink(PRIVACY_POLICY_URL)}>
          Privacy policy
        </button>
      </p>
      {failed && (
        <p className="consent-failed" role="alert">
          {AI_CONSENT_UNSAVED}
        </p>
      )}
      <div className="consent-actions">
        <button type="button" className={"consent-button" + (current === "deny" ? " filled" : "")} aria-pressed={current ? current === "deny" : undefined} disabled={busy} onClick={() => void answer("deny")}>
          {AI_CONSENT_DENY}
        </button>
        <button type="button" className={"consent-button" + (current === "deny" ? "" : " filled")} aria-pressed={current ? current === "allow" : undefined} disabled={busy} onClick={() => void answer("allow")}>
          {AI_CONSENT_ALLOW}
        </button>
      </div>
    </>
  );
}

export default function AIConsent() {
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => title.current?.focus(), []);
  return (
    <main className="consent face-roles" style={PAGE} aria-labelledby="consent-title">
      <div className="consent-card">
        <BrandTrio heads={["orbit", "clover", "mallow"]} size={72} />
        <h1 id="consent-title" ref={title} tabIndex={-1}>
          {AI_CONSENT_TITLE}
        </h1>
        <AIConsentBody />
      </div>
    </main>
  );
}

/** The quiet line over a message box while AI sharing is off. It never asks by itself. */
export function AIOffLine({ review }: { review: () => void }) {
  return (
    <p className="ai-off">
      <span>{AI_OFF_LINE}</span>
      <button type="button" aria-label="Review AI sharing" onClick={review}>
        {AI_OFF_ACTION}
      </button>
    </p>
  );
}
