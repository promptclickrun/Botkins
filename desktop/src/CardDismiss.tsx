// The way out of a card that waits for an answer: one control for every kind, put there by the app and
// not by the bot. `a2uiWayOut` says when a card needs it, and A2uiSurface passes its answer in; the host ends what waited on the card.
import { createContext, useContext, useState, type ReactNode } from "react";
import { errorText } from "./SettingsRows";
import type { A2uiActionPayload } from "./types";

/** Who looks at the chat. Null hides the control: its computer can't close a card yet ("card-dismiss-v1"). */
export const CardPerson = createContext<{ member: boolean } | null>(null);

export function CardDismiss({ chatId, label: labelFor, action, disabled }: {
  chatId: string; label: (member: boolean) => string | null; action: A2uiActionPayload; disabled?: boolean;
}) {
  const person = useContext(CardPerson);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const label = person && labelFor(person.member);
  if (!label) return null;
  const dismiss = async () => {
    setBusy(true);
    setError("");
    try {
      await window.botkins["chat.a2uiAction"](chatId, action);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return <div className="card-dismiss">
    <button type="button" disabled={disabled || busy} onClick={() => void dismiss()}>{label}</button>
    {error && <p role="alert">{error}</p>}
  </div>;
}

/** What is left of a closed card, on every device. Show reads it again; nothing in it can be answered. */
export function ClosedCard({ title, declined, children }: { title: string; declined?: boolean; children: ReactNode }) {
  const [shown, setShown] = useState(false);
  return <section className="closed-card" aria-label={`Closed card: ${title}`}>
    <div className="card-closed">
      <span role="status"><strong>{title}</strong> {declined ? "Declined." : "Dismissed."}</span>
      <button type="button" aria-expanded={shown} onClick={() => setShown(value => !value)}>{shown ? "Hide" : "Show"}</button>
    </div>
    {shown && children}
  </section>;
}
