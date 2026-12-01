// The row of bots over a chat, as on the phone's first tab: the bot whose chat is open stands large
// in the middle with its name tag under it, and the others stand small on either side, in the side
// list's order. It takes the place of the chat's title when the side list is collapsed on Main, so
// the bots are one click away without the list. A small face opens that bot's chat; the large one
// opens its page. Faces hold still except the large one (the bot you are with moves).
import { type DragEvent, type KeyboardEvent, useState } from "react";
import { Plus } from "lucide-react";
import { activityLabel, BotAvatar, botActivity, type AvatarState } from "./Avatar";
import { arrangeBots, type PageActions } from "./Pages";
import { unreadBotIds } from "./unread";
import { desktopBotRefs, desktopCarouselRef, orderedRowBots } from "./botRowOrder";
import type { Bot, State } from "./types";
import "./botrow.css";

/** The row's sizes: the bot on show against the others, as on the phone (mobile/src/features/home/strip.ts). */
export const ROW = { face: 88, small: 34 } as const;

const CAROUSEL_DRAG_TYPE = "application/x-botkins-carousel";
export { desktopBotRefs, desktopCarouselRef };

/** The bots of the row, in the side list's order (with synced `settings.carouselOrder` applied). Hidden bots are left out. */
export function rowBots(state: Pick<State, "bots" | "sections"> & Partial<Pick<State, "settings" | "remote">>): Bot[] {
  const { primary, pinned, sections, rest } = arrangeBots(state as State);
  const base = [primary, ...pinned, ...sections.flatMap((s) => s.bots), ...rest].filter((b): b is Bot => !!b && !b.hidden);
  return orderedRowBots(base, state);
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
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const unified = state.remote?.unified === true;

  function reorderTo(sourceId: string, targetId: string, afterTarget: boolean) {
    const from = bots.findIndex((b) => b.id === sourceId);
    const to = bots.findIndex((b) => b.id === targetId);
    if (from < 0 || to < 0 || sourceId === targetId) return;
    if (!unified && (from === 0 || (to === 0 && !afterTarget))) return;
    const next = bots.filter((b) => b.id !== sourceId);
    const targetIdx = next.findIndex((b) => b.id === targetId);
    const insertAt = Math.max(unified ? 0 : 1, targetIdx + (afterTarget ? 1 : 0));
    next.splice(insertAt, 0, bots[from]);
    const refs = next.map((b) => desktopCarouselRef(b, state));
    const prior = state.settings?.carouselOrder ?? [];
    const known = new Set(refs);
    let idx = 0;
    const merged = [...prior.map((id) => (known.has(id) ? refs[idx++] : id)), ...refs.slice(idx)];
    void window.botkins.setPreferences({ carouselOrder: merged }).catch(() => {});
    if (!unified) {
      const hidden = state.bots.filter((b) => b.hidden).map((b) => b.id);
      const allIds = [...next.map((b) => b.id), ...hidden];
      if (allIds.length === state.bots.length && allIds.some((id, i) => id !== state.bots[i]?.id)) {
        void window.botkins.reorderBots(allIds).catch(() => {});
      }
    }
  }

  const dragProps = (b: Bot) => {
    const movable = unified || b.id !== bots[0]?.id;
    return {
      draggable: movable,
      "data-drag-over": dropTarget === b.id || undefined,
      onDragStart(e: DragEvent<HTMLElement>) {
        if (!movable) return;
        e.dataTransfer.setData(CAROUSEL_DRAG_TYPE, b.id);
        e.dataTransfer.effectAllowed = "move";
        setDraggingId(b.id);
      },
      onDragEnd() {
        setDraggingId(null);
        setDropTarget(null);
      },
      onDragOver(e: DragEvent<HTMLElement>) {
        if (!e.dataTransfer.types.includes(CAROUSEL_DRAG_TYPE) || draggingId === b.id) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "move";
        setDropTarget(b.id);
      },
      onDrop(e: DragEvent<HTMLElement>) {
        if (!e.dataTransfer.types.includes(CAROUSEL_DRAG_TYPE)) return;
        e.preventDefault();
        const sourceId = e.dataTransfer.getData(CAROUSEL_DRAG_TYPE);
        const rect = e.currentTarget.getBoundingClientRect();
        const afterTarget = e.clientX > rect.left + rect.width / 2;
        setDraggingId(null);
        setDropTarget(null);
        if (sourceId && sourceId !== b.id) reorderTo(sourceId, b.id, afterTarget);
      },
    };
  };

  const small = (b: Bot) => {
    const activity = botActivity(state, b.id);
    const waiting = activity === "waiting" || activity === "needs-input";
    const note = waiting ? "needs you" : activityLabel(activity) || (unread.has(b.id) ? "unread" : "");
    return (
      <button key={b.id} type="button" className={"botrow-face" + (draggingId === b.id ? " dragging" : "")} aria-label={b.name + (note ? ", " + note.toLowerCase() : "")} title={b.name + (note ? " · " + note : "")} onClick={() => actions.botChat(b)} {...dragProps(b)}>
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
      <button type="button" className={"botrow-on" + (draggingId === bot.id ? " dragging" : "")} aria-label={bot.name + ", open its page"} title={bot.name + "'s page"} onClick={() => actions.botPage(bot.id)} {...dragProps(bot)}>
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
