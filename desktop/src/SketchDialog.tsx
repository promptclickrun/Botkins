import { useEffect, useRef, useState, type PointerEvent } from "react";
import { createPortal } from "react-dom";
import { Eraser, Highlighter, PenTool, Redo2, Undo2 } from "lucide-react";
import { useAsk } from "./Pages";
import type { DraftAttachment } from "./draftStore";
import "./sketch.css";

const tools = { Pen: PenTool, Highlighter, Eraser };
type Tool = keyof typeof tools;
type Stroke = { tool: Tool; color: string; path: Path2D };

function paint(canvas: HTMLCanvasElement, strokes: Stroke[]) {
  const ctx = canvas.getContext("2d")!;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.lineJoin = ctx.lineCap = "round";
  for (const { tool, color, path } of strokes) {
    ctx.globalCompositeOperation = tool === "Eraser" ? "destination-out" : "source-over";
    ctx.lineWidth = tool === "Pen" ? 5 : tool === "Highlighter" ? 28 : 42;
    ctx.globalAlpha = tool === "Highlighter" ? .36 : 1;
    ctx.strokeStyle = color;
    ctx.stroke(path);
  }
}

/** Measure the remaining ink after erasures, not the pointer trail. */
function crop(canvas: HTMLCanvasElement) {
  const { width, height } = canvas;
  const pixels = canvas.getContext("2d")!.getImageData(0, 0, width, height).data;
  let left = width, right = -1, top = height, bottom = -1;
  for (let i = 3; i < pixels.length; i += 4) {
    if (!pixels[i]) continue;
    const x = (i >> 2) % width, y = Math.floor((i >> 2) / width);
    left = Math.min(left, x);
    right = Math.max(right, x);
    top = Math.min(top, y);
    bottom = y;
  }
  if (right < 0) throw new Error("Draw something before adding your sketch.");
  const padding = Math.round(24 * width / canvas.clientWidth);
  left = Math.max(0, left - padding);
  top = Math.max(0, top - padding);
  const paper = document.createElement("canvas");
  paper.width = Math.min(width, right + 1 + padding) - left;
  paper.height = Math.min(height, bottom + 1 + padding) - top;
  const ctx = paper.getContext("2d")!;
  ctx.fillStyle = "white";
  ctx.fillRect(0, 0, paper.width, paper.height);
  ctx.drawImage(canvas, -left, -top);
  return paper;
}

export function SketchDialog({ add, close }: { add: (file: DraftAttachment) => void; close: () => void }) {
  const panel = useRef<HTMLDialogElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const active = useRef<{ pointer: number; stroke: Stroke } | null>(null);
  const [strokes, setStrokes] = useState<Stroke[]>([]);
  const [redo, setRedo] = useState<Stroke[]>([]);
  const [tool, setTool] = useState<Tool>("Pen");
  const [color, setColor] = useState("#121212");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const dialogs = useAsk();
  useEffect(() => {
    const dialog = panel.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  useEffect(() => { paint(canvas.current!, strokes); }, [strokes]);

  function point(event: PointerEvent<HTMLCanvasElement>) {
    const { currentTarget: paper, clientX, clientY } = event;
    const rect = paper.getBoundingClientRect();
    return { x: (clientX - rect.left) * paper.width / rect.width, y: (clientY - rect.top) * paper.height / rect.height };
  }
  function start(event: PointerEvent<HTMLCanvasElement>) {
    if (busy || active.current || event.button !== 0) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    setError("");
    const { x, y } = point(event);
    const path = new Path2D();
    path.moveTo(x, y);
    path.lineTo(x + .01, y);
    active.current = { pointer: event.pointerId, stroke: { tool, color, path } };
    paint(event.currentTarget, [...strokes, active.current.stroke]);
  }
  function move(event: PointerEvent<HTMLCanvasElement>) {
    if (active.current?.pointer !== event.pointerId) return;
    const { x, y } = point(event);
    active.current.stroke.path.lineTo(x, y);
    paint(event.currentTarget, [...strokes, active.current.stroke]);
  }
  function finish(event: PointerEvent<HTMLCanvasElement>) {
    if (active.current?.pointer !== event.pointerId) return;
    setStrokes([...strokes, active.current.stroke]);
    setRedo([]);
    active.current = null;
  }
  async function cancel() {
    if (busy) return;
    if ((!strokes.length && !redo.length && !active.current) || await dialogs.ask({ title: "Discard this sketch?", confirm: "Discard", danger: true })) close();
  }
  async function save() {
    const view = canvas.current;
    if (!view || active.current || busy) return;
    setBusy(true);
    try {
      const paper = crop(view);
      const preview = paper.toDataURL("image/png");
      const bytes = Uint8Array.from(atob(preview.split(",")[1]), c => c.charCodeAt(0));
      const file = await window.botkins.savePastedFile({ name: `sketch-${crypto.randomUUID()}.png`, type: "image/png", bytes });
      if (canvas.current === view) add({ ...file, preview });
    } catch (reason) {
      if (canvas.current === view) setError(reason instanceof Error ? reason.message : "Couldn’t attach the sketch. Try again.");
    } finally {
      if (canvas.current === view) setBusy(false);
    }
  }
  return createPortal(<dialog className="sketch-dialog" aria-label="Draw a sketch" ref={panel} onCancel={e => { e.preventDefault(); void cancel(); }}>
    {dialogs.node}
    <header>
      <button type="button" disabled={busy} onClick={cancel}>Cancel</button>
      <button type="button" disabled={busy || !strokes.length} onClick={save}>Add</button>
    </header>
    <canvas ref={canvas} aria-label="Sketch canvas" width={1440} height={880} onPointerDown={start} onPointerMove={move}
      onPointerUp={finish} onLostPointerCapture={finish} onPointerCancel={finish} />
    {error && <p role="alert">{error}</p>}
    <fieldset disabled={busy} aria-label="Drawing tools">
      <button type="button" aria-label="Undo" title="Undo" disabled={!strokes.length} onClick={() => {
        setRedo([...redo, strokes.at(-1)!]); setStrokes(strokes.slice(0, -1));
      }}><Undo2 size={18} /></button>
      <button type="button" aria-label="Redo" title="Redo" disabled={!redo.length} onClick={() => {
        setStrokes([...strokes, redo.at(-1)!]); setRedo(redo.slice(0, -1));
      }}><Redo2 size={18} /></button>
      {(["Pen", "Highlighter", "Eraser"] as const).map(name => {
        const Icon = tools[name];
        return <button key={name} type="button" title={name} aria-label={name} aria-pressed={tool === name} onClick={() => setTool(name)}><Icon size={18} /></button>;
      })}
      <input type="color" aria-label="Ink color" value={color} onChange={e => { setColor(e.target.value); if (tool === "Eraser") setTool("Pen"); }} />
    </fieldset>
  </dialog>, document.body);
}
