// Droplet: one drop of glass with a bot in it. A click buds off Message and Talk, the message field
// flows out of its side, and in a call the drop swells and moves with the voice. Dragged, it trails
// behind the pointer and is left exactly where it is let go.
import { AudioLines, MessageCircle } from "lucide-react";
import { useLayoutEffect, useRef } from "react";
import type { Dock } from "./model";
import { Badge, callIt, CallMark, CallPanel, FaceArt, FaceTray, Field, Reply, roomOf, speaksUp, StageRoot, traySize, useGrip, useHeight, useStage } from "./parts";
import type { Face, Piece } from "./stage";

const MID = 44, DROP = 84, FACE = 66, GAP = 10, FIELD = 364, CALL = 380;
type Held = Record<"drop" | "tail" | "msg" | "talk" | "field" | "tray" | "card" | "call", Piece> & { face: Face; lobes: Piece[] };

export default function Droplet({ dock }: { dock: Dock }) {
  const { at, mode, entry, choosing } = dock;
  const held = useRef<Held | null>(null);
  const [fieldRef, fieldHeight] = useHeight<HTMLElement>();
  const [cardRef, cardHeight] = useHeight<HTMLElement>();
  const latest = useRef(dock);
  latest.current = dock;
  const { root, canvas, stage } = useStage(dock, (made) => {
    const clear = { body: 0.34, bevel: 24 }, solid = { body: 0.93, bevel: 14 };
    const here = { x: MID, y: MID };
    held.current = {
      drop: made.piece("drop", { ...here, w: DROP, h: DROP, r: 90, glass: clear, feel: { time: 0.5, damp: 0.62 } }),
      tail: made.piece("tail", { ...here, w: 60, h: 60, r: 60, melt: 44, glass: clear, feel: { time: 0.26, damp: 0.8 } }),
      lobes: [0, 1, 2].map((i) => made.piece("lobe" + i, { ...here, w: 0, h: 0, r: 90, melt: 40, glass: clear, feel: { time: 0.16, damp: 0.85 } })),
      msg: made.piece("msg", { ...here, w: 40, h: 44, r: 22, melt: 26, o: 0, glass: solid }),
      talk: made.piece("talk", { ...here, w: 40, h: 44, r: 22, melt: 26, o: 0, glass: solid }),
      field: made.piece("field", { ...here, w: 60, h: 56, r: 28, melt: 22, o: 0, glass: solid }),
      tray: made.piece("tray", { ...here, w: 60, h: 40, r: 26, melt: 22, o: 0, glass: solid }),
      card: made.piece("card", { ...here, w: 60, h: 40, r: 26, melt: 22, o: 0, glass: { body: 0.95, bevel: 16 } }),
      call: made.piece("call", { ...here, w: 60, h: 40, r: 28, melt: 22, o: 0, glass: solid }),
      face: made.face("bot", FACE, { x: MID, y: MID + FACE * 0.46 }),
    };
    // The drop follows a drag and a voice; nothing here runs while neither is on.
    made.tick = (seconds, dt) => {
      const h = held.current!, { dragging, speed, mode, call } = latest.current;
      const { x, y } = speed.current, ease = Math.exp(-dt * 9);
      speed.current = { x: x * ease, y: y * ease };
      const pull = Math.hypot(x, y), reach = Math.min(20, pull * 1.5);
      const drawn = pull > 0.05 && !made.still;
      if (drawn) h.tail.to({ x: h.drop.p.x.v - (x / pull) * reach, y: h.drop.p.y.v - (y / pull) * reach });
      else if (h.tail.p.x.t !== h.drop.p.x.v || h.tail.p.y.t !== h.drop.p.y.v) h.tail.to({ x: h.drop.p.x.v, y: h.drop.p.y.v });
      h.face.lean = drawn ? Math.max(-14, Math.min(14, x * 0.9)) : 0;
      const live = mode === "call" && call?.status === "live" && !made.still;
      const loud = live ? Math.min(1, call.level * 2.2) : 0;
      h.face.lift = live && call.speaking === "bot" ? loud * 0.1 : 0;
      h.lobes.forEach((lobe, i) => {
        // Out of a call there are none: they shrink once, and then nothing here asks for another frame.
        if (!live && lobe.p.w.t === 0) return;
        if (lobe.p.w.v === 0) lobe.jump({ x: h.drop.p.x.v, y: h.drop.p.y.v });
        const turn = seconds * (call?.speaking === "bot" ? 1.4 : -0.9) + i * 2.094, size = live ? h.drop.p.w.v * (0.72 + loud * 0.2) : 0, far = size * (0.12 + loud * 0.17);
        lobe.to({ x: h.drop.p.x.v + Math.cos(turn) * far, y: h.drop.p.y.v + Math.sin(turn) * far, w: size, h: size });
      });
      return drawn || live || dragging;
    };
  });

  const side = at.align === "end" ? -1 : 1, down = at.dir === "down" ? 1 : -1, centered = at.align === "center";
  const span = DROP + GAP + FIELD;
  // The middle of everything that opens: under the drop where there is room, else from its near edge inward.
  const middle = centered ? MID : MID + side * (span / 2 - DROP / 2);
  const calling = mode === "call", chatting = mode === "chat", options = mode === "options";
  const tray = traySize(dock.entries.length, span - 20);
  const several = dock.entries.length > 1;
  const showTray = several && (options || (chatting && choosing));
  const reply = speaksUp(dock);
  const { top, bottom } = roomOf(dock);
  // A longer draft makes the field grow away from the edge of the screen.
  const tall = chatting ? Math.max(56, fieldHeight) : 56;
  const start = MID + down * (Math.max(DROP / 2, tall - 28) + 12);
  const most = Math.max(140, down > 0 ? bottom - start : start - top);
  const dropX = chatting && centered ? middle - span / 2 + DROP / 2 : calling && !centered ? MID + side * 20 : MID;
  useLayoutEffect(() => {
    const h = held.current;
    if (!stage || !h) return;
    const dropY = calling ? MID + down * 20 : MID;
    const size = calling ? 118 : DROP;
    h.drop.to({ x: dropX, y: dropY, w: size, h: size });
    h.face.to({ x: dropX, y: dropY + FACE * (calling ? 0.62 : 0.46), scale: calling ? 1.36 : 1 });
    const away = { x: dropX, y: dropY, w: 36, h: 36, o: 0, melt: 26 }, out = { time: 0.3, damp: 1 };
    // Message and Talk bud off: one on each side where there is room, else both toward the middle of the screen.
    const buds = [[h.msg, 126, centered ? -1 : side, centered ? 0 : -25], [h.talk, 96, side, centered ? 0 : 25]] as const;
    buds.forEach(([piece, w, to, y], i) => {
      if (options) piece.from({ x: MID, y: MID, w: 44, h: 44, melt: 34 }).to({ x: MID + to * (DROP / 2 + GAP + w / 2), y: MID + y, w, h: 44, o: 1, melt: 2 }, { time: 0.48 + i * 0.07, damp: 0.62 });
      else piece.to(away, out);
    });
    if (chatting) h.field.from({ x: MID, y: MID, w: 60, h: 50 }).to({ x: dropX + side * (DROP / 2 + GAP + FIELD / 2), y: MID + (down * (tall - 56)) / 2, w: FIELD, h: tall, o: 1, melt: 18 }, { time: 0.5, damp: 0.74 });
    else h.field.to(away, out);
    const under = (height: number, from = start) => from + (down * height) / 2;
    if (showTray) h.tray.from({ x: dropX, y: MID, w: 50, h: 40 }).to({ x: centered || chatting ? middle : MID + side * (tray.w / 2 - DROP / 2), y: under(tray.h, options && !centered ? MID + down * 60 : start), w: tray.w, h: tray.h, o: 1, melt: 4 }, { time: 0.54, damp: 0.7 });
    else h.tray.to(away, out);
    if (reply && cardHeight) h.card.from({ x: dropX, y: MID, w: 60, h: 44 }).to({ x: middle, y: under(cardHeight), w: span, h: cardHeight, o: 1, melt: 6, r: 26 }, { time: 0.5, damp: 0.78 });
    else h.card.to(away, out);
    if (calling) h.call.from({ x: dropX, y: dropY, w: 60, h: 40 }).to({ x: middle, y: dropY + down * (size / 2 + 14 + 38), w: CALL, h: 76, o: 1, melt: 14 }, { time: 0.54, damp: 0.7 });
    else h.call.to(away, out);
  }, [stage, mode, choosing, reply, fieldHeight, cardHeight, at, dock.entries.length]);

  useLayoutEffect(() => {
    if (chatting && dock.sending) held.current?.face.hop(6);
  }, [dock.sending]);

  const grip = useGrip(dock, {
    press: () => held.current?.face.press(),
    tap: () => {
      if (mode === "rest" && dock.call) return dock.resume();
      if (mode !== "rest") return dock.leave();
      held.current?.face.hop();
      // Something is waiting: that is what a click is for. Otherwise the choices.
      if (entry.next || entry.status.tone === "answer") dock.openChat(entry.bot);
      else dock.enter("options");
    },
    hold: () => void dock.talk(),
  });
  return (
    <StageRoot dock={dock} refs={{ root, canvas }}>
      <div data-piece="tail" aria-hidden="true" />
      {[0, 1, 2].map((i) => <div key={i} data-piece={"lobe" + i} aria-hidden="true" />)}
      <div data-piece="msg" className="dock-piece" data-hit={options || undefined}>
        <button type="button" className="dock-action" inert={!options} onClick={() => dock.openChat(entry.bot)}><MessageCircle size={18} aria-hidden="true" />Message</button>
      </div>
      <div data-piece="talk" className="dock-piece" data-hit={options || undefined}>
        <button type="button" className="dock-action" inert={!options} onClick={() => void dock.talk()}><AudioLines size={18} aria-hidden="true" />Talk</button>
      </div>
      <div data-piece="field" className="dock-piece" data-hit={chatting || undefined}><Field dock={dock} on={chatting} width={FIELD} switcher height={fieldRef} /></div>
      <FaceTray dock={dock} on={showTray} size={tray} />
      <Reply dock={dock} width={span} most={most} height={cardRef} />
      <CallPanel dock={dock} width={CALL} />
      <button type="button" data-piece="drop" className="dock-drop" data-hit="" aria-label={callIt(entry, dock) + ". Open the dock"} aria-expanded={mode !== "rest"} title="Click to open, hold to talk, drag to move" {...grip}>
        {mode === "rest" && <Badge entry={entry} />}
      </button>
      <FaceArt dock={dock} entry={entry} size={FACE} />
      <CallMark dock={dock} x={dropX + 30} y={MID + 30} />
    </StageRoot>
  );
}
