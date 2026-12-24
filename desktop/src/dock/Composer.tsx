// Composer: the bot stands on a message field that is always ready. The reply hangs from the glass,
// and in a call the field itself becomes the call.
import { useLayoutEffect, useRef } from "react";
import type { Dock } from "./model";
import { Badge, callIt, CallMark, CallPanel, FaceArt, FaceTray, Field, Reply, roomOf, speaksUp, StageRoot, traySize, useGrip, useHeight, useStage } from "./parts";
import type { Face, Piece } from "./stage";

const TALL = 140, BAR = 60, FACE = 84, CARD = 420;
type Held = Record<"bar" | "tray" | "card", Piece> & { face: Face };

export default function Composer({ dock }: { dock: Dock }) {
  const { at, mode, entry, choosing } = dock;
  const wide = at.rest.bar.width;
  const held = useRef<Held | null>(null);
  const [fieldRef, fieldHeight] = useHeight<HTMLElement>();
  const [cardRef, cardHeight] = useHeight<HTMLElement>();
  const latest = useRef(dock);
  latest.current = dock;
  const { root, canvas, stage } = useStage(dock, (made) => {
    const bar = { x: wide / 2, y: TALL - BAR / 2 };
    held.current = {
      bar: made.piece("bar", { ...bar, w: wide, h: BAR, r: 30, glass: { body: 0.92, bevel: 16 }, feel: { time: 0.44, damp: 0.66 } }),
      tray: made.piece("tray", { ...bar, w: 80, h: 40, r: 26, melt: 22, o: 0, glass: { body: 0.93, bevel: 14 } }),
      card: made.piece("card", { ...bar, w: 80, h: 40, r: 26, melt: 24, o: 0, glass: { body: 0.95, bevel: 16 } }),
      face: made.face("bot", FACE, { x: wide / 2, y: TALL - BAR + 5 }),
    };
    made.tick = (seconds, dt) => {
      const h = held.current!, { mode, call, speed, dragging } = latest.current;
      const { x } = speed.current;
      speed.current = { x: x * Math.exp(-dt * 9), y: 0 };
      const swings = Math.abs(x) > 0.05 && !made.still;
      const live = mode === "call" && call?.status === "live" && !made.still, loud = live && call.speaking === "bot" ? Math.min(1, call.level * 2.2) : 0;
      h.face.lift = loud * 0.12;
      h.face.lean = swings ? Math.max(-16, Math.min(16, -x)) : live ? Math.sin(seconds * 2.2) * loud * 5 : 0;
      return live || swings || dragging;
    };
  });
  const down = at.dir === "down" ? 1 : -1;
  const middle = at.align === "center" ? wide / 2 : at.align === "start" ? CARD / 2 : wide - CARD / 2;
  const calling = mode === "call", showTray = mode === "chat" && choosing, reply = speaksUp(dock);
  const tray = traySize(dock.entries.length, CARD - 40);
  const height = calling ? 68 : Math.max(BAR, fieldHeight);
  const { top, bottom } = roomOf(dock);
  // Below the bar, or above the bot's head: never over either.
  const start = down > 0 ? TALL + (height - BAR) + 12 : -8;
  const most = Math.max(140, down > 0 ? bottom - start : start - top);
  useLayoutEffect(() => {
    const h = held.current;
    if (!stage || !h) return;
    // The bar grows away from the bot, who stays standing on its top edge.
    h.bar.to({ x: wide / 2, y: TALL - BAR + height / 2, w: wide, h: height });
    const away = { x: middle, y: TALL - BAR / 2, w: 80, h: 36, o: 0, melt: 24 }, out = { time: 0.3, damp: 1 };
    const from = { x: wide / 2, y: down > 0 ? TALL - 20 : 20, w: 90, h: 36 };
    if (showTray) h.tray.from(from).to({ x: middle, y: start + (down * tray.h) / 2, w: tray.w, h: tray.h, o: 1, melt: 6 }, { time: 0.52, damp: 0.7 });
    else h.tray.to(away, out);
    if (reply && cardHeight) h.card.from(from).to({ x: middle, y: start + (down * cardHeight) / 2, w: CARD, h: cardHeight, o: 1, melt: 8 }, { time: 0.52, damp: 0.76 });
    else h.card.to(away, out);
  }, [stage, mode, choosing, reply, height, cardHeight, at, dock.entries.length]);
  useLayoutEffect(() => {
    if (dock.sending) held.current?.face.hop(9);
  }, [dock.sending]);

  const grip = useGrip(dock, {
    press: () => held.current?.face.press(),
    tap: () => {
      held.current?.face.hop();
      if (mode === "rest" && dock.call) return dock.resume();
      if (mode === "rest") dock.openChat(entry.bot);
      else if (mode === "chat") dock.leave();
    },
    hold: () => void dock.talk(),
  });
  // The glass between the controls takes hold of the dock too.
  const rim = useGrip(dock, {});
  return (
    <StageRoot dock={dock} refs={{ root, canvas }}>
      <FaceTray dock={dock} on={showTray} size={tray} />
      <Reply dock={dock} width={CARD} most={most} height={cardRef} />
      <div data-piece="bar" className="dock-piece dock-bar" data-hit="">
        <span className="dock-rim" {...rim} />
        <div className="dock-swap" data-on={!calling || undefined}><Field dock={dock} on={!calling} width={wide} switcher height={fieldRef} /></div>
        <div className="dock-swap" data-on={calling || undefined}><CallPanel dock={dock} width={wide} piece={null} /></div>
      </div>
      <button type="button" className="dock-stand" data-hit="" style={{ left: wide / 2 - FACE / 2, top: 0, width: FACE, height: TALL - BAR }} aria-label={callIt(entry, dock) + ". Open the chat"} aria-expanded={mode !== "rest"} title="Click to open, hold to talk, drag to move" {...grip}>
        {mode === "rest" && <Badge entry={entry} />}
      </button>
      <FaceArt dock={dock} entry={entry} size={FACE} />
      <CallMark dock={dock} x={wide / 2 + 44} y={TALL - BAR - 14} />
    </StageRoot>
  );
}
