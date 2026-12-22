import { ChevronDown, Sparkles } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { BotAvatar } from "./Avatar";
import type { Bot } from "./types";
import "./project-workspace.css";

/**
 * The bot the next message in a channel goes to: a chip in the composer that opens the list of
 * the channel's bots. The person's pick stays for the messages after it.
 */
export function AgentPicker({ bots, value, pick, coordinatorId }: { bots: Bot[]; value: Bot | undefined; pick: (botId: string) => void; coordinatorId?: string }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => !box.current?.contains(e.target as Node) && setOpen(false);
    const key = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("pointerdown", away);
    document.addEventListener("keydown", key);
    return () => { document.removeEventListener("pointerdown", away); document.removeEventListener("keydown", key); };
  }, [open]);
  return (
    <span ref={box} style={{ position: "relative" }}>
      <button type="button" className="composer-agent" aria-haspopup="menu" aria-expanded={open} aria-label={"Bot for this message: " + (value?.name ?? "none")} title="Bot for this message" onClick={() => setOpen(!open)}>
        {value && <BotAvatar bot={value} size={22} animated={false} />}
        <span>{value?.name ?? "Choose a bot"}</span>
        {value && value.id === coordinatorId && <Sparkles size={12} strokeWidth={2.4} aria-label="Lead" className="composer-agent-mark" />}
        <ChevronDown size={13} aria-hidden="true" />
      </button>
      {open && (
        <div className="project-agent-menu" role="menu" aria-label="Bots">
          {bots.map((bot) => (
            <button key={bot.id} type="button" role="menuitemradio" aria-checked={bot.id === value?.id} onClick={() => { pick(bot.id); setOpen(false); }}>
              <BotAvatar bot={bot} size={24} animated={false} />
              <span>
                {bot.name}
                {(bot.id === coordinatorId || bot.role) && <small>{bot.id === coordinatorId ? "Lead" + (bot.role ? " · " + bot.role : "") : bot.role}</small>}
              </span>
            </button>
          ))}
        </div>
      )}
    </span>
  );
}
