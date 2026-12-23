type Point = { x: number; y: number };
type Size = { width: number; height: number };

/** Ignore the margins on press. A captured pointer can drag all the way to an edge. */
export function normalizedImagePoint(
  clientX: number, clientY: number, box: Size & { left: number; top: number },
  naturalWidth: number, naturalHeight: number, captured = false,
): Point | null {
  if (box.width <= 0 || box.height <= 0 || naturalWidth <= 0 || naturalHeight <= 0) return null;
  const scale = Math.min(box.width / naturalWidth, box.height / naturalHeight);
  const width = naturalWidth * scale;
  const height = naturalHeight * scale;
  const x = (clientX - box.left - (box.width - width) / 2) / width;
  const y = (clientY - box.top - (box.height - height) / 2) / height;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  if (!captured && (x < 0 || x > 1 || y < 0 || y > 1)) return null;
  return { x: Math.min(1, Math.max(0, Number(x.toFixed(4)))), y: Math.min(1, Math.max(0, Number(y.toFixed(4)))) };
}

type Touch = Point & { kind: "touch"; gestureId: string; phase: "begin" | "move" | "end" | "cancel" };
type Pointer = number | string;
type Contact = { pointer: Pointer; gestureId: string; start: Point; last: Point; at: number };
type Command = { kind: "text"; text: string } | { kind: "key"; key: "home" | "lock" | "back" | "backspace" | "enter" };
type Action = Touch | Command | ({ kind: "tap" } & Point)
  | { kind: "swipe"; x1: number; y1: number; x2: number; y2: number; durationMs: number };
type Mode = "touch" | "actions";

export function simulatorReadiness(
  frame: { inputMode?: Mode | "preparing" | "unavailable"; inputError?: string } | null,
  supportsTouch: boolean,
): { mode: Mode | null; notice: string } {
  if (!frame) return { mode: null, notice: "" };
  const { inputMode, inputError } = frame;
  if (inputMode === "preparing") return { mode: null, notice: inputError || "Preparing simulator controls…" };
  if (inputMode === "unavailable") return { mode: null, notice: inputError || "Simulator controls are unavailable. Check Settings › Bot access on the computer running it." };
  return { mode: supportsTouch && inputMode === "touch" ? "touch" : "actions", notice: inputError || "" };
}

type Options = {
  mode: Mode;
  swipeThreshold?: number;
  send(action: Action): Promise<{ ok: boolean }>;
  onError(message: string): void;
  onDelivered(action: Action): void;
};

let sequence = 0;

/** One queue per simulator. Keep the next press behind the previous release even over a slow Link. */
export function createSimulatorInput(options: Options) {
  let contact: Contact | null = null;
  let pending: Action[] = [];
  // The physical pointer may already be on a later press while Link is still sending this one.
  let held: Touch | null = null;
  let sending: Action | null = null;
  let disposed = false;

  function discard(gestureId: string) {
    if (contact?.gestureId === gestureId) contact = null;
    pending = pending.filter((item) => item.kind !== "touch" || item.gestureId !== gestureId);
  }

  async function drain() {
    if (sending) return;
    while (pending.length) {
      const action = pending.shift()!;
      sending = action;
      held = action.kind === "touch" && (action.phase === "begin" || action.phase === "move") ? action : null;
      try {
        const result = await options.send(action);
        if (!result?.ok) throw new Error("The simulator didn't accept the input. Try again.");
        if (!disposed && (action.kind !== "touch" || action.phase === "end")) options.onDelivered(action);
      } catch (e) {
        if (!disposed) options.onError(e instanceof Error ? e.message : String(e));
        if (action.kind !== "touch") continue;
        held = null;
        discard(action.gestureId);
        // The computer might have applied the event before its reply was lost.
        if (action.phase !== "cancel") {
          try { await options.send({ ...action, phase: "cancel" }); } catch { /* Keep the original failure. */ }
        }
      }
    }
    sending = null;
  }

  function enqueue(action: Action) {
    pending.push(action);
    void drain();
  }

  function touch(phase: Touch["phase"], { gestureId, last }: Contact) {
    const tail = pending[pending.length - 1];
    if (phase === "move" && tail?.kind === "touch" && tail.phase === "move" && tail.gestureId === gestureId) pending.pop();
    enqueue({ kind: "touch", gestureId, phase, ...last });
  }

  function cancel(pointer?: Pointer) {
    if (!contact || (pointer !== undefined && pointer !== contact.pointer)) return;
    const current = contact;
    discard(current.gestureId);
    if (held?.gestureId === current.gestureId) touch("cancel", current);
  }

  return {
    action(command: Command) {
      if (disposed) return;
      // The draft stays editable until its acknowledgement. Don't send a double submit twice.
      if (command.kind === "text" && [sending, ...pending].some((a) => a?.kind === "text" && a.text === command.text)) return;
      cancel();
      enqueue(command);
    },
    begin(pointer: Pointer, point: Point) {
      if (disposed || contact) return false;
      const at = Date.now();
      const gestureId = `${at.toString(36)}-${++sequence}-${Math.random().toString(36).slice(2)}`;
      contact = { pointer, gestureId, start: point, last: point, at };
      if (options.mode === "touch") touch("begin", contact);
      return true;
    },
    move(pointer: Pointer, point: Point) {
      if (!contact || contact.pointer !== pointer) return;
      contact.last = point;
      if (options.mode === "touch") touch("move", contact);
    },
    end(pointer: Pointer, point: Point) {
      if (!contact || contact.pointer !== pointer) return false;
      const { start, at } = contact;
      if (options.mode === "touch") {
        contact.last = point;
        touch("end", contact);
      } else if (Math.hypot(point.x - start.x, point.y - start.y) > (options.swipeThreshold ?? 0.03)) {
        const durationMs = Math.min(1400, Math.max(120, Date.now() - at));
        enqueue({ kind: "swipe", x1: start.x, y1: start.y, x2: point.x, y2: point.y, durationMs });
      } else {
        enqueue({ kind: "tap", ...point });
      }
      contact = null;
      return true;
    },
    cancel,
    dispose() {
      if (disposed) return;
      disposed = true;
      contact = null;
      pending = held ? [{ ...held, phase: "cancel" }] : [];
      void drain();
    },
  };
}
