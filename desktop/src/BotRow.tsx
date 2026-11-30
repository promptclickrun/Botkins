// The row of bots over a chat, as on the phone's first tab: the bot whose chat is open stands large
// in the middle with its name tag under it, and the others stand small on either side, in the side
// list's order. It takes the place of the chat's title when the side list is collapsed on Main, so
// the bots are one click away without the list. A small face opens that bot's chat; the large one
// opens its page. Faces hold still except the large one (the bot you are with moves).
import { type KeyboardEvent } from "react";
import { Plus } from "lucide-react";
import { activityLabel, BotAvatar, botActivity, type AvatarState } from "./Avatar";
import { arrangeBots, type PageActions } from "./Pages";
import { unreadBotIds } from "./unread";
import type { Bot, State } from "./types";
import "./botrow.css";

/** The row's sizes: the bot on show against the others, as on the phone (mobile/src/features/home/strip.ts). */
export const ROW = { face: 88, small: 34 } as const;

/** The bots of the row, in the side list's order: the primary bot, the pinned ones, each section's, then the rest. Hidden bots are left out. */
export function rowBots(state: Pick<State, "bots" | "sections">): Bot[] {
  const { primary, pinned, sections, rest } = arrangeBots(state as State);
  return [primary, ...pinned, ...sections.flatMap((s) => s.bots), ...rest].filter((b): b is Bot => !!b && !b.hidden);
}

/** The bot one step before (-1) or after (1) `id` in the row, or undefined at that end. */
export function rowStep(bots: Bot[], id: string, by: -1 | 1): Bot | undefined {
  const at = bots.findIndex((b) => b.id === id);
  return at < 0 ? undefined : bots[at + by];
}

export function BotRow({
  state,
  bot,
  face,
  actions,
  canAdd,
}: {
  state: State;
  /** The bot whose chat is open. */
  bot: Bot;
  /** What that bot is doing now. */
  face: AvatarState;
  actions: Pick<PageActions, "botChat" | "botPage" | "addBot">;
  canAdd?: boolean;
}) {
  const bots = rowBots(state);
  const at = bots.findIndex((b) => b.id === bot.id);
  const before = at < 0 ? [] : bots.slice(0, at);
  const after = at < 0 ? bots : bots.slice(at + 1);
  const unread = unreadBotIds(state.chats);
  const small = (b: Bot) => {
    const activity = botActivity(state, b.id);
    const waiting = activity === "waiting" || activity === "needs-input";
    const note = waiting ? "needs you" : activityLabel(activity) || (unread.has(b.id) ? "unread" : "");
    return (
      <button key={b.id} type="button" className="botrow-face" aria-label={b.name + (note ? ", " + note.toLowerCase() : "")} title={b.name + (note ? " · " + note : "")} onClick={() => actions.botChat(b)}>
        <BotAvatar bot={b} state={activity} size={ROW.small} badge={false} />
        {(waiting || unread.has(b.id)) && <i className={"botrow-dot" + (waiting ? " waiting" : "")} aria-hidden="true" />}
      </button>
    );
  };
  // Left and Right change bots from anywhere in the row, as a swipe does on the phone.
  function keys(e: KeyboardEvent) {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    const next = rowStep(bots, bot.id, e.key === "ArrowLeft" ? -1 : 1);
    if (!next) return;
    e.preventDefault();
    actions.botChat(next);
  }
  const status = activityLabel(face);
  return (
    <div className="botrow" role="group" aria-label="Your bots" onKeyDown={keys}>
      <div className="botrow-side before">{before.map(small)}</div>
      <button type="button" className="botrow-on" aria-label={bot.name + ", open its page"} title={bot.name + "'s page"} onClick={() => actions.botPage(bot.id)}>
        <BotAvatar key={bot.id} bot={bot} state={face} size={ROW.face} animated badge={false} />
        <span className="botrow-tag">
          <strong>{bot.name}</strong>
          {(status || bot.role) && <small className={status ? "doing" : undefined}>{status || bot.role}</small>}
        </span>
      </button>
      <div className="botrow-side after">
        {after.map(small)}
        {canAdd && (
          <button type="button" className="botrow-face botrow-add" aria-label="Add a bot" title="Add a bot" onClick={actions.addBot}>
            <Plus size={15} />
          </button>
        )}
      </div>
    </div>
  );
}
