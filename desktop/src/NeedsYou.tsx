// "Needs you" at the top of the side menu: a round button with the count of what bots wait on the
// person for, opening a short list. An ordinary approval is answered right there (Deny, Allow); the
// rest open their chat, where they can be read whole. Hidden with nothing waiting. The rules are
// shared with the phone (shared/needsYou.ts).
import { useEffect, useRef, useState } from "react";
import { BellRing } from "lucide-react";
import { BotAvatar } from "./Avatar";
import { needsYouList, needsYouTitle } from "./shared/needsYou";
import type { AgentRequest, Bot } from "./types";
import "./needsyou.css";

export function NeedsYou({ requests, bots, open, fail }: { requests: AgentRequest[]; bots: Bot[]; open: (chatId: string) => void; fail: (e: unknown) => void }) {
  const [shown, setShown] = useState(false);
  const [busy, setBusy] = useState<string>();
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!shown) return;
    const away = (e: MouseEvent) => {
      if (!box.current?.contains(e.target as Node)) setShown(false);
    };
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setShown(false);
    document.addEventListener("mousedown", away);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("mousedown", away);
      document.removeEventListener("keydown", esc);
    };
  }, [shown]);
  const list = needsYouList(requests, 5);
  if (!list.total) return null;
  const answer = async (id: string, action: "approve" | "deny") => {
    setBusy(id);
    try {
      await window.botkins.respond(id, { action });
    } catch (e) {
      fail(e);
    } finally {
      setBusy(undefined);
    }
  };
  return (
    <div className="needs-you" ref={box}>
      <button type="button" className="needs-you-button" aria-expanded={shown} aria-label={needsYouTitle(list.total)} title={needsYouTitle(list.total)} onClick={() => setShown(!shown)}>
        <BellRing size={18} />
        <span className="count-badge waiting" aria-hidden="true">
          {list.total}
        </span>
      </button>
      {shown && (
        <section className="needs-you-list" aria-label={needsYouTitle(list.total)}>
          <h3>{needsYouTitle(list.total)}</h3>
          <ul>
            {list.rows.map(({ request, inline }) => {
              const bot = bots.find((b) => b.id === request.botId);
              return (
                <li key={request.id}>
                  <button
                    type="button"
                    className="needs-you-open"
                    onClick={() => {
                      setShown(false);
                      if (request.chatId) open(request.chatId);
                    }}
                  >
                    {bot && <BotAvatar bot={bot} size={24} state="waiting" />}
                    <span>
                      <strong>{request.title}</strong>
                      <small>{(bot?.name ?? "A bot") + " needs you"}</small>
                    </span>
                  </button>
                  {inline && (
                    <span className="needs-you-actions">
                      <button type="button" className="secondary" disabled={busy === request.id} aria-label={"Deny " + request.title} onClick={() => void answer(request.id, "deny")}>
                        Deny
                      </button>
                      <button type="button" className="primary" disabled={busy === request.id} aria-label={"Allow " + request.title} onClick={() => void answer(request.id, "approve")}>
                        Allow
                      </button>
                    </span>
                  )}
                </li>
              );
            })}
          </ul>
          {list.more > 0 && <p className="needs-you-more">{list.more} more in Work</p>}
        </section>
      )}
    </div>
  );
}
