// What the car does, step by step: opening the app, a tap on a bot, Mute, End, a phone call in between,
// the cable coming out. Pure logic over a few functions it is given (index.ts wires the real ones), so
// tests/car.test.ts can play every order of events.
//
// Rules it keeps:
//  · Only opening the app (with the setting on) or a tap on a bot starts a call. Connecting never does.
//  · One call at a time. What a call says after it ended or was replaced changes nothing.
//  · Every way out ends the call and lets go of the sound.
import type { LiveSessionState } from "@/features/voice/live/session";
import { type CarBot, type CarEmpty, carProblemLine, type CarState, carState, INTERRUPTION_MS } from "./model";

export type CarScreen =
  | { kind: "empty"; reason: CarEmpty }
  | { kind: "team"; bots: CarBot[]; alert?: string }
  /** No `bot`: the app was just opened and its main bot isn't known yet. */
  | { kind: "voice"; bot?: CarBot; state: CarState };

export type CarCallState = Pick<LiveSessionState, "status" | "muted" | "working"> & { problem?: unknown };
export type CarCall = { mute(on: boolean): void; end(): void };
export type CarTeam = {
  bots: CarBot[];
  /** Who listens at once. Missing when the person's main bot isn't there now: another bot never takes its place unasked. */
  main?: CarBot;
  empty: CarEmpty;
};

export type CarDeps = {
  show(screen: CarScreen): void;
  /** Reads what this phone saved: pairings, choices, the last team. */
  boot(): Promise<void>;
  /** Asks the computer for what is new. */
  sync(): Promise<unknown>;
  team(): CarTeam;
  /** "Start listening when CarPlay opens". */
  listens(): boolean;
  /** Starts a call. `state` hears it until it ended; a rejection is a call that never began. */
  call(bot: CarBot, state: (state: CarCallState) => void): CarCall;
  /** Lets go of the audio session, so music comes back. */
  release(): void;
};

type Active = { bot: CarBot; call?: CarCall; state: CarState; muted: boolean; held: boolean; timer?: ReturnType<typeof setTimeout> };

export class CarSession {
  private connected = false;
  private front = false;
  private active: Active | null = null;
  /** Changes with everything the person does, so an answer to an older step is dropped. */
  private turn = 0;
  private failed: CarBot | null = null;
  private alert: string | undefined;
  private screen: CarScreen | null = null;

  constructor(private readonly deps: CarDeps) {}

  get talking() {
    return !!this.active;
  }

  /**
   * Botkins came to the front in the car. `returned`: CarPlay brought it back by itself (after a phone
   * call, or because it was in front when the car was last unplugged), and nobody opened it.
   */
  async opened(returned = false): Promise<void> {
    this.connected = this.front = true;
    if (this.active) return;
    const turn = ++this.turn;
    const listens = !returned && this.deps.listens();
    this.alert = undefined;
    this.show(listens ? { kind: "voice", state: "connecting" } : { kind: "empty", reason: "loading" });
    await this.deps.boot().catch(() => {});
    if (!this.waits(turn)) return;
    // The choice is only known for sure once this phone's own storage was read.
    const listen = !returned && this.deps.listens();
    if (!this.deps.team().bots.length) {
      await this.deps.sync().catch(() => {});
      if (!this.waits(turn)) return;
    }
    const { main } = this.deps.team();
    if (listen && main) return this.start(main);
    this.showTeam();
    void this.deps.sync().catch(() => {});
  }

  /** Another app is in front in the car. A talk goes on; an opening that hasn't begun one doesn't. */
  away() {
    this.front = false;
    if (!this.active) this.turn++;
  }

  /** The car is gone. */
  closed() {
    this.connected = this.front = false;
    this.turn++;
    this.alert = undefined;
    this.failed = null;
    this.screen = null;
    this.hangUp();
  }

  /** A tap on a bot. */
  tap(id: string) {
    if (this.active || !this.front) return;
    const bot = this.deps.team().bots.find((item) => item.id === id);
    if (bot) this.start(bot);
    else this.showTeam();
  }

  mute() {
    const active = this.active;
    if (!active?.call) return;
    active.muted = !active.muted;
    active.call.mute(active.muted || active.held);
  }

  /** End, and the team button: the sound stops and the team shows. The bot's work goes on in its thread. */
  end() {
    this.turn++;
    this.alert = undefined;
    this.hangUp();
    this.showTeam();
  }

  /** Voice moved to the phone, which has the sound now. */
  moved() {
    if (!this.active) return;
    this.turn++;
    this.hangUp(false);
    this.showTeam();
  }

  retry() {
    const bot = this.failed;
    this.alert = undefined;
    if (this.active || !this.front) return;
    const { bots, main } = this.deps.team();
    const again = bot && [...bots, ...(main ? [main] : [])].find((item) => item.id === bot.id);
    if (again) this.start(again);
    else this.showTeam();
  }

  dismiss() {
    this.alert = undefined;
    if (!this.active) this.showTeam();
  }

  /** A phone call or Siri has the sound. The microphone stays shut until it is given back, and not for long. */
  interrupted(began: boolean) {
    const active = this.active;
    if (!active) return;
    clearTimeout(active.timer);
    active.held = began;
    active.call?.mute(active.muted || active.held);
    if (began) active.timer = setTimeout(() => { if (this.active === active) this.end(); }, INTERRUPTION_MS);
  }

  /** The bots, a computer or a choice changed. */
  refresh() {
    if (this.connected && !this.active && (this.screen?.kind === "team" || (this.screen?.kind === "empty" && this.screen.reason !== "loading"))) this.showTeam();
  }

  private waits(turn: number) {
    return this.turn === turn && this.front && !this.active;
  }

  private start(bot: CarBot) {
    this.turn++;
    this.alert = undefined;
    this.failed = null;
    const active: Active = { bot, state: "connecting", muted: false, held: false };
    this.active = active;
    this.show({ kind: "voice", bot, state: "connecting" });
    active.call = this.deps.call(bot, (state) => {
      if (this.active !== active) return;
      if (state.status === "ended") {
        this.turn++;
        this.hangUp();
        if (state.problem) {
          this.failed = bot;
          this.alert = carProblemLine(state.problem);
        }
        this.showTeam();
        return;
      }
      const next = carState(state);
      if (next === active.state) return;
      active.state = next;
      this.show({ kind: "voice", bot, state: next });
    });
  }

  private hangUp(release = true) {
    const active = this.active;
    if (!active) return;
    this.active = null;
    clearTimeout(active.timer);
    active.call?.end();
    if (release) this.deps.release();
  }

  private showTeam() {
    if (!this.connected) return;
    const { bots, empty } = this.deps.team();
    this.show(bots.length ? { kind: "team", bots, ...(this.alert && { alert: this.alert }) } : { kind: "empty", reason: empty });
  }

  private show(screen: CarScreen) {
    this.screen = screen;
    this.deps.show(screen);
  }
}
