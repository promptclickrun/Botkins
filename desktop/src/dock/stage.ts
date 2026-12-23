// The dock's motion: springs that move glass and faces together. One frame loop, which runs only
// while something moves and stops by itself, so a dock at rest costs no frames at all. React says
// where things belong (`to`) and the stage takes them there, from wherever they are.
//
// Lengths are CSS pixels from the resting glass's own top left corner, so nothing here knows how big
// the window is or which way it opened (`origin` does).
import { createGlass, type Glass, type GlassLook, type GlassShape } from "./glass.ts";

export type Feel = { /** Seconds to get there. */ time?: number; /** 1 comes to rest without passing it. */ damp?: number };

/** A damped spring, stepped finely enough to stay steady however long a frame took. */
export class Spring {
  v: number;
  t: number;
  s = 0;
  time: number;
  damp: number;
  private fine: number;
  constructor(at: number, time = 0.44, damp = 0.8, fine = 0.02) {
    this.v = this.t = at;
    this.time = time;
    this.damp = damp;
    this.fine = fine;
  }
  to(target: number, feel?: Feel) {
    this.t = target;
    if (feel?.time) this.time = feel.time;
    if (feel?.damp) this.damp = feel.damp;
  }
  jump(target: number) {
    this.v = this.t = target;
    this.s = 0;
  }
  /** True while it moves. */
  step(dt: number, still: boolean): boolean {
    if (this.v === this.t && this.s === 0) return false;
    if (still) {
      this.jump(this.t);
      return true;
    }
    const w = (Math.PI * 2) / this.time, n = Math.max(1, Math.ceil(dt / 0.004)), h = dt / n;
    for (let i = 0; i < n; i++) {
      this.s += (w * w * (this.t - this.v) - 2 * this.damp * w * this.s) * h;
      this.v += this.s * h;
    }
    if (Math.abs(this.t - this.v) < this.fine && Math.abs(this.s) < this.fine * 12) this.jump(this.t);
    return true;
  }
}

const GEOMETRY = ["x", "y", "w", "h", "r"] as const;
type PieceAt = Partial<Record<(typeof GEOMETRY)[number] | "o" | "melt", number>>;
export type PieceInit = PieceAt & {
  /** Drawn as glass: how much of what is behind it stays hidden, 0 to 1, and how deep its edge is. */
  glass?: { body: number; bevel?: number };
  feel?: Feel;
};

const set = (element: HTMLElement, x: number, y: number, extra = "") => (element.style.transform = `translate(${x.toFixed(2)}px,${y.toFixed(2)}px)${extra}`);

/** A box of the dock: glass, a plain panel, or only what lies in it. `x` and `y` are its middle. */
export class Piece {
  readonly p: Record<(typeof GEOMETRY)[number] | "o" | "melt", Spring>;
  readonly glass?: { body: number; bevel: number };
  readonly element: HTMLElement | null;
  private stage: Stage;
  constructor(stage: Stage, element: HTMLElement | null, at: PieceInit) {
    this.stage = stage;
    this.element = element;
    const { time = 0.44, damp = 0.8 } = at.feel ?? {};
    const spring = (key: (typeof GEOMETRY)[number]) => new Spring(at[key] ?? 0, time, damp);
    this.p = { x: spring("x"), y: spring("y"), w: spring("w"), h: spring("h"), r: spring("r"), o: new Spring(at.o ?? 1, 0.2, 1, 0.004), melt: new Spring(at.melt ?? 0, 0.4, 1) };
    if (at.glass) this.glass = { body: at.glass.body, bevel: at.glass.bevel ?? 16 };
  }
  to(at: PieceAt, feel?: Feel) {
    for (const key of Object.keys(at) as (keyof PieceAt)[]) this.p[key].to(at[key]!, key === "o" || key === "melt" ? undefined : feel);
    // There from now on, so a field that opens can take the keyboard before its first frame.
    if (at.o) this.draw();
    this.stage.wake();
    return this;
  }
  jump(at: PieceAt) {
    for (const key of Object.keys(at) as (keyof PieceAt)[]) this.p[key].jump(at[key]!);
    this.stage.wake(true);
    return this;
  }
  /** Out of a place it grew from, and there at once: the glass there opens to let it out. */
  from(at: PieceAt) {
    if (this.p.o.t === 0) this.jump(at);
    return this;
  }
  get there() {
    return this.p.o.t > 0;
  }
  step(dt: number, still: boolean) {
    let moved = false;
    for (const key in this.p) moved = this.p[key as keyof Piece["p"]].step(dt, still) || moved;
    return moved;
  }
  draw() {
    const { element, p } = this;
    if (!element) return;
    const w = Math.max(0, p.w.v), h = Math.max(0, p.h.v), seen = (p.o.v > 0.01 || p.o.t > 0) && w > 1 && h > 1;
    set(element, p.x.v - w / 2, p.y.v - h / 2);
    Object.assign(element.style, { width: w.toFixed(2) + "px", height: h.toFixed(2) + "px", borderRadius: Math.min(p.r.v, w / 2, h / 2).toFixed(1) + "px", opacity: p.o.v.toFixed(3), visibility: seen ? "visible" : "hidden" });
  }
}

type FaceAt = Partial<Record<"x" | "y" | "scale" | "o", number>>;
/** A bot's face on the stage. `y` is where it stands, so it stretches and squashes from its feet. */
export class Face {
  readonly p: Record<"x" | "y" | "scale" | "o" | "squash", Spring>;
  /** Added to the springs by a call or a drag, while there is one. */
  lift = 0;
  lean = 0;
  readonly element: HTMLElement | null;
  readonly size: number;
  private stage: Stage;
  constructor(stage: Stage, element: HTMLElement | null, size: number, at: FaceAt) {
    this.stage = stage;
    this.element = element;
    this.size = size;
    this.p = { x: new Spring(at.x ?? 0, 0.46, 0.8), y: new Spring(at.y ?? 0, 0.44, 0.74), scale: new Spring(at.scale ?? 1, 0.42, 0.74, 0.0006), o: new Spring(at.o ?? 1, 0.2, 1, 0.004), squash: new Spring(0, 0.26, 0.42, 0.0006) };
  }
  to(at: FaceAt, feel?: Feel) {
    for (const key of Object.keys(at) as (keyof FaceAt)[]) this.p[key].to(at[key]!, key === "o" ? undefined : feel);
    this.stage.wake();
    return this;
  }
  jump(at: FaceAt) {
    for (const key of Object.keys(at) as (keyof FaceAt)[]) this.p[key].jump(at[key]!);
    this.stage.wake(true);
    return this;
  }
  hop(height = 8) {
    if (this.stage.still) return;
    this.p.y.s -= height * 26;
    this.p.squash.s += 2.2;
    this.stage.wake();
  }
  press() {
    if (this.stage.still) return;
    this.p.squash.s -= 2.4;
    this.stage.wake();
  }
  step(dt: number, still: boolean) {
    let moved = false;
    for (const key in this.p) moved = this.p[key as keyof Face["p"]].step(dt, still) || moved;
    return moved;
  }
  draw() {
    if (!this.element) return;
    const { p, size } = this, squash = Math.max(-0.3, Math.min(0.3, p.squash.v + this.lift)), scale = p.scale.v;
    set(this.element, p.x.v - size / 2, p.y.v - size * 0.94, ` rotate(${this.lean.toFixed(2)}deg) scale(${(scale * (1 - squash * 0.6)).toFixed(4)},${(scale * (1 + squash)).toFixed(4)})`);
    this.element.style.opacity = p.o.v.toFixed(3);
    this.element.style.visibility = p.o.v > 0.01 ? "visible" : "hidden";
  }
}

export type Look = { dark: boolean; opaque: boolean; outline: boolean };
const LIGHT = [1, 0.985, 0.99], DARK = [0.118, 0.098, 0.133];

export class Stage {
  private pieces = new Map<string, Piece>();
  private faces = new Map<string, Face>();
  private glass: Glass | null = null;
  private frame = 0;
  /** Inside a frame. What moves something there is drawn by the frame that follows, and never asks for one of its own. */
  private drawing = false;
  private again = false;
  private last = 0;
  private dirty = true;
  private ended = false;
  private resting: (() => void) | null = null;
  private seconds = 0;
  private reduce = window.matchMedia("(prefers-reduced-motion: reduce)");
  /** Where the resting glass's corner is in the window. */
  origin = { x: 0, y: 0 };
  look: Look = { dark: false, opaque: false, outline: false };
  glow: readonly number[] = [1, 0.62, 0.74];
  glowAmount = new Spring(0, 0.35, 1, 0.004);
  /** Runs in every frame while there is one. Answers whether it wants another. What it moves (`to`) gets one too, so it must leave alone what is already there. */
  tick: ((seconds: number, dt: number) => boolean) | null = null;

  readonly root: HTMLElement;
  constructor(root: HTMLElement, canvas: HTMLCanvasElement) {
    this.root = root;
    try {
      this.glass = createGlass(canvas, () => this.plain());
    } catch (error) {
      console.warn("The dock draws plain panels:", error);
    }
    if (!this.glass) this.plain();
    document.addEventListener("visibilitychange", this.seen);
    this.reduce.addEventListener("change", this.seen);
  }
  private plain() {
    this.glass = null;
    this.root.dataset.plain = "";
  }
  private seen = () => {
    if (document.hidden) {
      cancelAnimationFrame(this.frame);
      this.frame = 0;
      this.finish();
    } else this.wake(true);
  };
  /** A hidden window draws no frames, so nobody waits there for the last one: everything is where it belongs, now. */
  private finish() {
    const then = this.resting;
    if (!then) return;
    this.glowAmount.step(1 / 60, true);
    for (const one of [...this.pieces.values(), ...this.faces.values()]) {
      one.step(1 / 60, true);
      one.draw();
    }
    this.dirty = true;
    this.resting = null;
    then();
  }
  /** The person asked for less motion: everything is where it belongs at once. */
  get still() {
    return this.reduce.matches;
  }
  piece(name: string, at: PieceInit) {
    const piece = new Piece(this, this.root.querySelector<HTMLElement>(`[data-piece="${name}"]`), at);
    this.pieces.set(name, piece);
    piece.draw();
    return piece;
  }
  face(name: string, size: number, at: FaceAt) {
    const face = new Face(this, this.root.querySelector<HTMLElement>(`[data-face="${CSS.escape(name)}"]`), size, at);
    this.faces.set(name, face);
    face.draw();
    return face;
  }
  forget(name: string) {
    this.pieces.delete(name);
    this.faces.delete(name);
  }
  /** The window has another size or opened another way. Drawn at once, so the glass stays where it is on the screen. */
  place(x: number, y: number) {
    this.origin = { x, y };
    this.glass?.resize();
    this.root.style.transform = `translate(${x}px,${y}px)`;
    this.paint();
  }
  /** Calls once, when everything has come to rest (or now, if it has). */
  whenStill(then: (() => void) | null) {
    this.resting = then;
    if (then && document.hidden) this.finish();
    else if (then) this.wake(true);
  }
  wake(dirty = false) {
    if (dirty) this.dirty = true;
    if (this.drawing) {
      this.again = true;
      return;
    }
    if (this.frame || this.ended || document.hidden) return;
    this.last = 0;
    this.frame = requestAnimationFrame(this.run);
  }
  private run = (time: number) => {
    this.frame = 0;
    if (this.ended) return;
    const dt = this.last ? Math.min(0.05, (time - this.last) / 1000) : 1 / 60;
    this.last = time;
    this.seconds += dt;
    this.drawing = true;
    this.again = false;
    let moving = this.glowAmount.step(dt, this.still);
    if (this.tick) moving = this.tick(this.seconds, dt) || moving;
    if (moving) this.dirty = true;
    for (const piece of this.pieces.values())
      if (piece.step(dt, this.still)) {
        moving = true;
        if (piece.glass) this.dirty = true;
        piece.draw();
      }
    for (const face of this.faces.values()) {
      if (face.step(dt, this.still)) moving = true;
      if (moving) face.draw();
    }
    if (this.dirty) this.paint();
    this.drawing = false;
    if (moving || this.again) this.frame = requestAnimationFrame(this.run);
    else if (this.resting) {
      const then = this.resting;
      this.resting = null;
      then();
    }
  };
  private paint() {
    this.dirty = false;
    if (!this.glass) return;
    const color = this.look.dark ? DARK : LIGHT;
    const shapes: GlassShape[] = [];
    for (const { glass, p } of this.pieces.values())
      if (glass && p.o.v > 0.02 && p.w.v > 3 && p.h.v > 3) shapes.push({ x: p.x.v, y: p.y.v, w: p.w.v, h: p.h.v, r: p.r.v, melt: p.melt.v, bevel: glass.bevel, tint: [...color, this.look.opaque ? 1 : glass.body * p.o.v] });
    const look: GlassLook = { dark: this.look.dark, outline: this.look.outline, glow: this.glow, glowAmount: this.glowAmount.v };
    this.glass.draw(shapes, this.origin, look);
  }
  end() {
    this.ended = true;
    cancelAnimationFrame(this.frame);
    document.removeEventListener("visibilitychange", this.seen);
    this.reduce.removeEventListener("change", this.seen);
    this.glass?.drop();
    // Whoever waits for it to come to rest waits no longer: the dock still closes when its style changes on the way.
    const then = this.resting;
    this.resting = null;
    then?.();
  }
}
