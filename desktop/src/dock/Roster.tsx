// Roster: every bot in one bar, larger under the pointer, each with what it is doing. Picking one
// turns the bar into that bot's, with the message field between it and the others. At the side of
// the screen the bar stands on end and the field opens beside it.
import { LayoutGrid } from "lucide-react";
import { Fragment, useLayoutEffect, useRef, useState } from "react";
import type { Dock, Entry } from "./model";
import { Badge, callIt, CallMark, CallPanel, FaceArt, Field, Reply, roomOf, speaksUp, StageRoot, useGrip, useHeight, useStage } from "./parts";
import type { Face, Piece } from "./stage";

const THICK = 74, CELL = 58, EDGE = 10, FACE = 46, MOST = 8, WIDE = 516, FIELD = 380, CARD = 452;
type Held = Record<"bar" | "field" | "card" | "tip" | "call", Piece> & { faces: Map<string, Face> };

export default function Roster({ dock }: { dock: Dock }) {
  const { at, mode, entry, entries, vertical } = { ...dock, vertical: dock.at.vertical };
  // With more bots than places, the last place says how many more there are.
  const more = entries.length > MOST ? entries.length - (MOST - 1) : 0;
  const shown = more ? entries.slice(0, MOST - 1) : entries;
  const long = 2 * EDGE + CELL * Math.min(MOST, Math.max(1, entries.length));
  const cell = (i: number) => (vertical ? { x: THICK / 2, y: EDGE + CELL * (i + 0.5) } : { x: EDGE + CELL * (i + 0.5), y: THICK / 2 });
  const held = useRef<Held | null>(null);
  const [fieldRef, fieldHeight] = useHeight<HTMLElement>();
  const [cardRef, cardHeight] = useHeight<HTMLElement>();
  const [tip, setTip] = useState<Entry | null>(null);
  const latest = useRef(dock);
  latest.current = dock;
  const rest = { x: vertical ? THICK / 2 : long / 2, y: vertical ? long / 2 : THICK / 2, w: vertical ? THICK : long, h: vertical ? long : THICK };
  const { root, canvas, stage } = useStage(dock, (made) => {
    const solid = { body: 0.93, bevel: 14 };
    held.current = {
      bar: made.piece("bar", { ...rest, r: 37, glass: { body: 0.72, bevel: 18 }, feel: { time: 0.46, damp: 0.7 } }),
      field: made.piece("field", { ...rest, w: 60, h: 56, r: 28, melt: 20, o: 0, ...(vertical && { glass: solid }) }),
      card: made.piece("card", { ...rest, w: 80, h: 40, r: 26, melt: 24, o: 0, glass: { body: 0.95, bevel: 16 } }),
      tip: made.piece("tip", { ...rest, w: 80, h: 34, r: 17, melt: 14, o: 0, glass: { body: 0.95, bevel: 9 } }),
      call: made.piece("call", { ...rest, w: 60, h: 56, r: 28, melt: 20, o: 0, ...(vertical && { glass: solid }) }),
      faces: new Map(),
    };
    made.tick = (seconds, dt) => {
      const h = held.current!, { mode, call, entry, speed, dragging } = latest.current;
      const { x } = speed.current;
      speed.current = { x: x * Math.exp(-dt * 9), y: 0 };
      const swings = Math.abs(x) > 0.05 && !made.still;
      const live = mode === "call" && call?.status === "live" && !made.still, loud = live && call.speaking === "bot" ? Math.min(1, call.level * 2.2) : 0;
      for (const [id, face] of h.faces) {
        const talks = live && id === entry.bot.id;
        face.lift = talks ? loud * 0.12 : 0;
        face.lean = swings ? Math.max(-16, Math.min(16, -x)) : talks ? Math.sin(seconds * 2.2) * loud * 6 : 0;
      }
      return live || swings || dragging;
    };
  });
  const ids = shown.map((one) => one.bot.id).join("\n");
  useLayoutEffect(() => {
    const h = held.current;
    if (!stage || !h) return;
    for (const id of h.faces.keys()) if (!shown.some((one) => one.bot.id === id)) {
      h.faces.delete(id);
      stage.forget("bot-" + id);
    }
    shown.forEach((one, i) => {
      const { x, y } = cell(i);
      if (!h.faces.has(one.bot.id)) h.faces.set(one.bot.id, stage.face("bot-" + one.bot.id, FACE, { x, y: y + FACE * 0.46 }));
    });
  }, [stage, ids]);

  const down = at.dir === "down" ? 1 : -1, inward = at.align === "end" ? -1 : 1;
  const calling = mode === "call", chatting = mode === "chat", busy = calling || chatting;
  const reply = speaksUp(dock);
  // Along the top or bottom the bar itself widens. At a side it stays, and the field opens next to it.
  const middle = vertical ? (inward > 0 ? THICK + 10 + CARD / 2 : -10 - CARD / 2) : at.align === "center" ? long / 2 : at.align === "start" ? WIDE / 2 : long - WIDE / 2;
  // A call has the whole bar.
  const others = calling ? [] : shown.filter((one) => one.bot.id !== entry.bot.id).slice(0, 5);
  const minis = others.length ? others.length * 32 + 10 : 0;
  const height = calling ? 60 : Math.max(52, fieldHeight);
  const fieldAt = vertical
    ? { x: inward > 0 ? THICK + 10 + FIELD / 2 : -10 - FIELD / 2, y: down > 0 ? height / 2 + 4 : long - 4 - height / 2, w: FIELD }
    : { x: middle - WIDE / 2 + 70 + (WIDE - 78 - minis) / 2, y: THICK / 2 + (down * (height - 52)) / 2, w: WIDE - 78 - minis };
  const barHeight = vertical ? long : busy ? Math.max(THICK, height + 22) : THICK;
  const { top, bottom } = roomOf(dock);
  const start = vertical ? fieldAt.y + down * (height / 2 + 12) : THICK / 2 + down * (barHeight - THICK / 2 + 10);
  const most = Math.max(140, down > 0 ? bottom - start : start - top);
  const over = tip && mode === "rest" && !dock.dragging ? shown.findIndex((one) => one.bot.id === tip.bot.id) : -1;
  useLayoutEffect(() => {
    const h = held.current;
    if (!stage || !h) return;
    const wide = busy && !vertical;
    h.bar.to({ x: wide ? middle : rest.x, y: wide ? THICK / 2 + (down * (barHeight - THICK)) / 2 : rest.y, w: wide ? WIDE : rest.w, h: barHeight });
    shown.forEach((one, i) => {
      const face = h.faces.get(one.bot.id), mine = one.bot.id === entry.bot.id;
      if (wide) {
        const at = others.findIndex((other) => other.bot.id === one.bot.id);
        if (mine) face?.to({ x: middle - WIDE / 2 + 39, y: THICK / 2 + FACE * 0.52, scale: 1.16, o: 1 });
        else face?.to(at < 0 ? { o: 0 } : { x: middle + WIDE / 2 - minis + 12 + at * 32, y: THICK / 2 + 14, scale: 0.6, o: 1 });
        return;
      }
      const { x, y } = cell(i), near = over < 0 ? 0 : Math.max(0, 1 - Math.abs(i - over) / 2);
      const grow = 1 + near * 0.26 + (busy && mine ? 0.18 : 0);
      face?.to({ x, y: y + FACE * 0.46 + (vertical ? 0 : near * 2), scale: grow, o: 1 }, { time: 0.34, damp: 0.7 });
    });
    const away = { x: fieldAt.x, y: fieldAt.y, w: 60, h: 40, o: 0, melt: 20 }, out = { time: 0.28, damp: 1 };
    const grown = { ...fieldAt, h: height, o: 1, melt: 8 }, from = { x: rest.x, y: fieldAt.y, w: 60, h: 48 };
    if (chatting) h.field.from(from).to(grown, { time: 0.48, damp: 0.78 });
    else h.field.to(away, out);
    if (calling) h.call.from(from).to(grown, { time: 0.48, damp: 0.78 });
    else h.call.to(away, out);
    if (reply && cardHeight) h.card.from({ x: middle, y: THICK / 2, w: 90, h: 40 }).to({ x: middle, y: start + (down * cardHeight) / 2, w: CARD, h: cardHeight, o: 1, melt: 8 }, { time: 0.52, damp: 0.76 });
    else h.card.to({ x: middle, y: vertical ? fieldAt.y : THICK / 2, w: 80, h: 36, o: 0, melt: 24 }, out);
    if (over >= 0) {
      const { x, y } = cell(over), w = tipWidth(tip!);
      const to = vertical ? { x: x + inward * (THICK / 2 + 10 + w / 2), y } : { x: long < 260 ? long / 2 : Math.max(w / 2, Math.min(long - w / 2, x)), y: y + down * (THICK / 2 + 8 + 17) };
      h.tip.from({ x, y, w: 40, h: 30 }).to({ ...to, w, h: 34, o: 1, melt: 4 }, { time: 0.3, damp: 0.78 });
    } else h.tip.to({ o: 0 });
  }, [stage, ids, mode, entry.bot.id, over, reply, height, cardHeight, at]);
  useLayoutEffect(() => {
    if (dock.sending) held.current?.faces.get(entry.bot.id)?.hop(8);
  }, [dock.sending]);

  const rim = useGrip(dock, {});
  // On the bot it is with, or at the end of the bar where that bot isn't shown.
  const callAt = dock.caller ? shown.findIndex((one) => one.bot.id === dock.caller!.bot.id) : -1;
  const mark = busy && !vertical ? (dock.caller?.bot.id === entry.bot.id ? { x: middle - WIDE / 2 + 39 + 20, y: THICK / 2 + 20 } : { x: middle + WIDE / 2 - 12, y: 6 })
    : callAt < 0 ? { x: rest.x + rest.w / 2 - 12, y: rest.y - rest.h / 2 + 8 } : { x: cell(callAt).x + 18, y: cell(callAt).y + 18 };
  return (
    <StageRoot dock={dock} refs={{ root, canvas }}>
      <Reply dock={dock} width={CARD} most={most} height={cardRef} />
      <div data-piece="tip" className="dock-piece dock-tip" aria-hidden="true">{tip && <><b>{tip.bot.name}</b> {tip.status.label}</>}</div>
      <div data-piece="bar" className="dock-piece" data-hit=""><span className="dock-rim" {...rim} /></div>
      <div role="group" aria-label="Your bots" onPointerLeave={() => setTip(null)}>
        {shown.map((one, i) => (
          <Fragment key={one.bot.id}>
            <Pick dock={dock} entry={one} spot={busy && !vertical ? null : cell(i)} over={setTip} pick={() => {
              held.current?.faces.get(one.bot.id)?.hop();
              if (dock.call && one.bot.id === dock.caller?.bot.id && mode !== "call") dock.resume();
              else dock.openChat(one.bot);
            }} press={() => held.current?.faces.get(one.bot.id)?.press()} />
            <FaceArt dock={dock} entry={one} size={FACE} name={"bot-" + one.bot.id} />
          </Fragment>
        ))}
        {more > 0 && !(busy && !vertical) && (
          <button type="button" className="dock-more" data-hit="" style={{ left: cell(MOST - 1).x - CELL / 2, top: cell(MOST - 1).y - CELL / 2 }} aria-label={"See " + more + " more bots in Botkins"} onClick={() => dock.openBotkins()}>
            <LayoutGrid size={18} aria-hidden="true" />+{more}
          </button>
        )}
      </div>
      <div data-piece="field" className="dock-piece dock-well" data-hit={chatting || undefined}><Field dock={dock} on={chatting} width={fieldAt.w} height={fieldRef} /></div>
      <CallPanel dock={dock} width={fieldAt.w} />
      <CallMark dock={dock} {...mark} />
      {busy && !vertical && (
        <div role="group" aria-label="Other bots">
          {others.map((one, i) => (
            <button key={one.bot.id} type="button" className="dock-switch" data-hit="" style={{ left: middle + WIDE / 2 - minis + 12 + i * 32 - 16, top: THICK / 2 - 22 }} aria-label={callIt(one)} title={one.bot.name} onClick={() => dock.openChat(one.bot)} />
          ))}
        </div>
      )}
    </StageRoot>
  );
}

const ruler = document.createElement("canvas").getContext("2d");
function tipWidth({ bot, status }: Entry) {
  if (!ruler) return 160;
  ruler.font = `650 14px ${getComputedStyle(document.documentElement).getPropertyValue("--face-display") || "system-ui"}`;
  return Math.min(300, Math.ceil(ruler.measureText(bot.name + "  " + status.label).width) + 30);
}

/** A bot's place in the bar: the button is where its face rests, and the face is drawn over it. */
function Pick({ dock, entry, spot, over, pick, press }: { dock: Dock; entry: Entry; spot: { x: number; y: number } | null; over: (entry: Entry | null) => void; pick: () => void; press: () => void }) {
  const grip = useGrip(dock, { tap: pick, press, hold: () => void dock.talk(entry.bot) });
  if (!spot) return null;
  return (
    <button type="button" className="dock-pick" data-hit="" style={{ left: spot.x - CELL / 2, top: spot.y - CELL / 2 }} aria-label={callIt(entry, dock)} aria-pressed={dock.mode !== "rest" && entry.bot.id === dock.entry.bot.id}
      onPointerEnter={() => over(entry)} onFocus={(event) => "keys" in document.documentElement.dataset && event.currentTarget.matches(":focus-visible") && over(entry)} onBlur={() => over(null)} {...grip}>
      <Badge entry={entry} />
    </button>
  );
}
