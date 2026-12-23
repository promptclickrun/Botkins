// Gemini Live over its WebSocket, with the single-use token in the address. The computer made the
// whole first message (`setup`). Message shapes are from the Live API pages and its reference,
// read 2026-11-19: audio in as `realtimeInput.audio`, sound out in `serverContent.modelTurn`.
// While the bot's sound plays (and for its echo after) the microphone is not sent (input.ts). Push
// to talk turns Gemini's own activity detection off and marks the person's turn with `activityStart`
// and `activityEnd` (the Live API capabilities page, "Disabling automatic VAD").
import { type InputMode, MicGate, micGateOptionsFor, pcmMs, RELEASE_TAIL_MS } from "./input";
import { type Connect, type DuplexLike, LiveBase, obj, OPEN, OutputLevel, parseJson, type SocketLike, str, type ToolRunner } from "./types";

export type GeminiSession = { url: string; setup: Record<string, unknown>; input: { sampleRate: number }; output: { sampleRate: number } };

/** The computer's setup, with Gemini's activity detection off for push to talk. */
export function withActivity(setup: Record<string, unknown>, mode: InputMode): Record<string, unknown> {
  if (mode !== "push") return setup;
  const inner = obj(setup.setup);
  const config = obj(inner.realtimeInputConfig);
  return { ...setup, setup: { ...inner, realtimeInputConfig: { ...config, automaticActivityDetection: { disabled: true } } } };
}

/** Turns a Gemini close reason into text the person can act on. */
export function formatGeminiCloseError(reason: string | undefined, beforeSetup: boolean): string {
  const text = reason?.trim() ?? "";
  if (/precondition/i.test(text)) {
    return "Gemini rejected a voice turn (precondition failed). Restart the call, or switch voice input mode in Settings.";
  }
  if (beforeSetup) return text ? "Gemini refused the call: " + text : "Gemini closed the connection.";
  return text ? "Gemini ended the call: " + text : "The call ended.";
}

export class GeminiTransport extends LiveBase {
  private socket: SocketLike | null = null;
  private subscriptions: { remove(): void }[] = [];
  private talking = new OutputLevel((on) => this.setStatus(on ? "speaking" : "listening"));
  protected override soundLost() {
    this.talking.level(0);
  }
  private turn = 0;
  private youOpen = false;
  private confirmedInput = "";
  private botOpen = false;
  private botLine = 0;
  private cancelled = new Set<string>();
  private speaker = false;
  private muted = false;
  private ready: (() => void) | null = null;
  /** The input mode sent in `setup`; Gemini does not allow changing VAD mode mid-session. */
  private sessionInput: InputMode | null = null;
  private setupDone = false;
  private activityOpen = false;
  /** Gemini is still sending the bot's turn. */
  private generating = false;
  /** The person cut the bot off: the rest of that turn is dropped until Gemini says it stopped. */
  private cutting = false;
  private sending: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly session: GeminiSession,
    private readonly audio: DuplexLike,
    private readonly connect: Connect,
    runTool: ToolRunner,
    now: () => number = Date.now,
  ) {
    super(runTool);
    this.gate = new MicGate("conversation", now, "drop", micGateOptionsFor(audio));
    this.clock = now;
  }

  override setInput(mode: InputMode) {
    // Gemini locks activity detection when setup is sent, so mid-call mode switches need a new session.
    if (this.sessionInput !== null) return;
    super.setInput(mode);
  }

  private send(message: Record<string, unknown>): boolean {
    if (this.socket?.readyState !== OPEN) return false;
    this.socket.send(JSON.stringify(message));
    return true;
  }

  protected override put(text: string): boolean {
    return this.setupDone && this.send({ clientContent: { turns: [{ role: "user", parts: [{ text }] }], turnComplete: true } });
  }

  start(): Promise<void> {
    this.sessionInput = this.input;
    this.setupDone = false;
    this.activityOpen = false;
    return new Promise((resolve, reject) => {
      let opened = false;
      const socket = this.connect(this.session.url);
      this.socket = socket;
      const timer = setTimeout(() => {
        this.ready = null;
        reject(new Error("Gemini didn't answer."));
        this.end();
      }, 15000);
      // Sound starts once Gemini says the setup took.
      this.ready = () => {
        clearTimeout(timer);
        this.ready = null;
        void this.startAudio().then(resolve, (error: unknown) => {
          reject(error);
          this.fail(error instanceof Error ? error.message : "The microphone could not start.");
        });
      };
      socket.onopen = () => {
        opened = true;
        this.send(withActivity(this.session.setup, this.sessionInput ?? this.input));
      };
      socket.onmessage = (event) => this.handle(event.data);
      socket.onerror = () => {
        if (!opened) {
          clearTimeout(timer);
          reject(new Error("Couldn't reach Gemini."));
        }
      };
      socket.onclose = (event) => {
        clearTimeout(timer);
        if (this.sending) {
          clearTimeout(this.sending);
          this.sending = null;
        }
        this.setupDone = false;
        this.activityOpen = false;
        const beforeSetup = Boolean(this.ready);
        if (typeof __DEV__ !== "undefined" && Boolean(__DEV__)) {
          console.warn("Gemini Live socket closed", { code: event.code, reason: event.reason ?? "" });
        }
        if (beforeSetup) {
          this.ready = null;
          reject(new Error(formatGeminiCloseError(event.reason, true)));
        } else if (!this.ended) this.fail(formatGeminiCloseError(event.reason, false));
      };
    });
  }

  private async startAudio() {
    const mimeType = "audio/pcm;rate=" + this.session.input.sampleRate;
    this.subscriptions.push(
      this.audio.addListener("frame", (frame) => {
        this.hears({ mic: this.muted ? 0 : frame.level });
        if (this.muted || !this.setupDone) return;
        const { send, barge } = this.gate.frame(frame.data, frame.level);
        // The person talked clearly over the bot: it stops here, and Gemini hears them and stops too.
        if (barge) this.interrupt();
        // In manual activity mode, Gemini rejects audio sent outside an open activityStart/activityEnd pair.
        if (this.sessionInput === "push" && !this.activityOpen) return;
        for (const data of send) this.send({ realtimeInput: { audio: { data, mimeType } } });
      }),
      this.audio.addListener("output", (event) => {
        this.hears({ out: event.level });
        this.gate.level(event.level);
        this.talking.level(event.level);
      }),
      // The phone could not keep the sound going (the microphone or the speaker was taken away for good).
      this.audio.addListener("interrupted", (event) => {
        if (event.failed && !this.ended) this.fail(event.problem ?? "The phone's sound stopped. End the call and try again.");
      }),
    );
    await this.audio.start({ inputRate: this.session.input.sampleRate, outputRate: this.session.output.sampleRate, speaker: this.speaker });
    this.setStatus("listening");
  }

  /** One message from Gemini. Public for the tests. */
  handle(data: unknown) {
    const message = parseJson(data);
    if (!message) return;
    if ("setupComplete" in message) {
      this.setupDone = true;
      this.ready?.();
      return;
    }
    const content = obj(message.serverContent);
    if (message.serverContent) {
      const input = str(obj(content.inputTranscription).text);
      const tentative = str(obj(content.interimInputTranscription).text);
      if (input || tentative) {
        if (!this.youOpen) {
          this.turn += 1;
          this.youOpen = true;
        }
        this.confirmedInput += input;
        this.line("you-" + this.turn, "you", this.confirmedInput + tentative);
      }
      if (obj(content.inputTranscription).finished === true) this.closeYou();
      const parts = Array.isArray(obj(content.modelTurn).parts) ? (obj(content.modelTurn).parts as unknown[]).map(obj) : [];
      for (const part of parts) {
        const sound = str(obj(part.inlineData).data);
        if (!sound) continue;
        this.generating = true;
        if (this.cutting) continue;
        this.voiceBegan();
        this.gate.queued(pcmMs(sound, this.session.output.sampleRate));
        this.audio.play(sound);
      }
      const output = str(obj(content.outputTranscription).text);
      if (output) {
        if (!this.botOpen) this.botLine++;
        this.botOpen = true;
        this.line("bot-" + this.botLine, "bot", output, { append: true });
      }
      if (obj(content.outputTranscription).finished === true) this.closeBot();
      // Gemini heard the person (only what the phone sent: never the bot's own sound).
      if (content.interrupted === true) {
        this.generating = false;
        this.cutting = false;
        this.audio.flush();
        this.gate.cut();
        this.closeBot();
        this.setStatus("listening");
      }
      if (content.turnComplete === true) {
        this.generating = false;
        this.cutting = false;
        this.closeYou();
        this.closeBot();
      }
    }
    if (message.toolCall) void this.runCalls(obj(message.toolCall));
    if (message.toolCallCancellation) for (const id of (obj(message.toolCallCancellation).ids as unknown[] | undefined) ?? []) this.cancelled.add(str(id));
  }

  private closeYou() {
    if (this.youOpen) this.line("you-" + this.turn, "you", "", { append: true, final: true });
    this.youOpen = false;
    this.confirmedInput = "";
  }
  private closeBot() {
    if (this.botOpen) this.line("bot-" + this.botLine, "bot", "", { append: true, final: true });
    this.botOpen = false;
  }

  private async runCalls(toolCall: Record<string, unknown>) {
    const calls = (Array.isArray(toolCall.functionCalls) ? toolCall.functionCalls : []).map(obj);
    const responses: Record<string, unknown>[] = [];
    for (const call of calls) {
      const id = str(call.id);
      const name = str(call.name);
      const result = await this.tool(name, obj(call.args));
      if (this.cancelled.has(id)) continue;
      responses.push({ id, name, response: result.error ? { error: result.output } : { result: result.output } });
    }
    if (responses.length) this.send({ toolResponse: { functionResponses: responses } });
  }

  mute(muted: boolean) {
    this.muted = muted;
    this.audio.setMuted(muted);
    // Tell Gemini the microphone went quiet only when automatic activity detection is active after setup.
    if (muted && this.setupDone && this.sessionInput === "conversation") this.send({ realtimeInput: { audioStreamEnd: true } });
  }

  interrupt() {
    if (this.ended) return;
    this.dropUnspoken();
    // Gemini has no call to stop a turn; what is left of it is dropped here until it says it stopped.
    this.cutting = this.generating;
    this.audio.flush();
    this.gate.cut();
    this.talking.stop();
    this.closeBot();
    this.setStatus("listening");
  }

  press() {
    if (this.sessionInput !== "push" || !this.setupDone || this.ended || this.gate.holding) return;
    if (this.sending) {
      // Pressed again before the release tail ended, so continue the already-open activity.
      clearTimeout(this.sending);
      this.sending = null;
    } else if (!this.activityOpen) {
      if (this.generating || this.gate.botSounding()) this.interrupt();
      // The start of the person's turn interrupts the bot on Gemini's side too (activityHandling's default).
      if (!this.send({ realtimeInput: { activityStart: {} } })) return;
      this.activityOpen = true;
    }
    this.dropUnspoken();
    this.gate.press();
    this.setStatus("listening");
  }

  release() {
    if (!this.gate.holding) return;
    this.gate.release();
    if (this.sessionInput !== "push" || !this.activityOpen || this.ended) return;
    if (this.sending) clearTimeout(this.sending);
    // Keep the activity open briefly for trailing microphone frames, then close it before dropping further audio.
    this.sending = setTimeout(() => {
      this.sending = null;
      if (this.ended || !this.setupDone || !this.activityOpen) return;
      this.activityOpen = false;
      this.send({ realtimeInput: { activityEnd: {} } });
    }, RELEASE_TAIL_MS);
  }

  setSpeaker(on: boolean) {
    if (on === this.speaker) return;
    this.speaker = on;
    // The sound module moves the route itself, without stopping the call.
    if (!this.ended) this.audio.setSpeaker(on);
  }

  protected close() {
    this.ready = null;
    this.setupDone = false;
    this.activityOpen = false;
    if (this.sending) clearTimeout(this.sending);
    this.sending = null;
    this.talking.stop();
    for (const subscription of this.subscriptions) subscription.remove();
    this.subscriptions = [];
    void this.audio.stop().catch(() => {});
    const socket = this.socket;
    this.socket = null;
    if (socket) {
      socket.onclose = null;
      socket.onmessage = null;
      socket.close(1000);
    }
  }
}
