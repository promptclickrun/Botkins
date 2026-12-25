// A chat's Connect card: a bot asked the person to connect a Composio app (desktop/connects.mjs).
// Connect asks the computer to start or join the app's sign-in and opens the page it answers in
// the browser. Coming back to the window looks again; the computer goes on with the chat once.
// Not now closes the card on every device, and leaves a quiet line that can still connect the app.
// A team member sees that the computer's owner is asked: the computer refuses these calls to anyone else.
import { useEffect, useState } from "react";
import A2uiSurface from "./A2uiSurface";
import { statusSurface } from "./shared/statusSurface";
import { AppLogo } from "./AppLogo";
import { FrostCard } from "./FrostSheet";
import { errorText } from "./SettingsRows";
import { connectView, NOT_NOW } from "./shared/connectCard";
import type { ConnectCard as Card } from "./types";

const api = window.botkins;

export function ConnectCard({ chatId, card, member }: { chatId: string; card: Card; member?: boolean }) {
  const [busy, setBusy] = useState<"connect" | "dismiss">();
  const [error, setError] = useState("");
  const view = connectView(card, member);
  const { state } = view;

  // Back from the browser: the computer looks at Composio again at once.
  useEffect(() => {
    if (member || state !== "waiting") return;
    const look = () => void api["composio.cardCheck"](chatId, card.id).catch(() => {});
    window.addEventListener("focus", look);
    return () => window.removeEventListener("focus", look);
  }, [member, chatId, card.id, state]);

  const run = async (kind: "connect" | "dismiss", call: () => Promise<unknown>) => {
    setBusy(kind);
    setError("");
    try {
      await call();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(undefined);
    }
  };
  const connect = () => run("connect", async () => {
    if (state === "sign_in") return void (await api["composio.cardCheck"](chatId, card.id));
    const { url } = await api["composio.cardOpen"](chatId, card.id);
    if (url) await api.openLink(url);
  });
  // Not held back by Connect: the person can change their mind while the page is being made.
  const dismiss = () => run("dismiss", () => api["composio.cardDismiss"](chatId, card.id));

  if (state === "dismissed" || state === "withdrawn") return (
    <section className="connect-closed" aria-label={"Connect " + card.name}>
      <span role="status"><strong>{view.title}</strong> {view.line}</span>
      {view.button && <button type="button" disabled={!!busy} onClick={() => void connect()}>{view.button}</button>}
      {error && <span role="alert">{error}</span>}
    </section>
  );
  const content = (
    <section className="chat-card app-card connect-card" aria-label={"Connect " + card.name}>
      <AppLogo app={{ name: card.name, logo: card.logo ?? null }} size={38} />
      <div className="app-card-text" role="status">
        <A2uiSurface chatId={chatId} surface={statusSurface({ id: `connect-${card.id}`, title: view.title,
          caption: view.line, error, ...(state === "connected" && { badge: { label: "Connected", tone: "positive" } }) })} />
      </div>
      {view.dismiss && (
        <div className="connect-actions">
          <button type="button" className="secondary" disabled={busy === "dismiss"} onClick={() => void dismiss()}>{NOT_NOW}</button>
          {view.button && <button type="button" className={state === "needed" ? "primary" : "secondary"} disabled={!!busy} onClick={() => void connect()}>{view.button}</button>}
        </div>
      )}
    </section>
  );
  return view.button ? <FrostCard liveId={`connect:${card.id}`} title={view.title}>{content}</FrostCard> : content;
}
