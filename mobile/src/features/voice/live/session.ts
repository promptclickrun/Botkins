// One provider session with one audio endpoint. React UI and the Watch companion both use this
// controller, so transcript/history, tools and turn control cannot drift between devices.
import type { Calls, LiveProvider } from "@/link/types";
import { loadDevicePrefs, useDevicePrefs } from "@/state/devicePrefs";
import { authorizeAI, onWithdrawal } from '@/state/aiChoice';
import { AI_OFF_ERROR, AI_OFF_HERE } from '../../../../link-host/ai-sharing.mjs';
import { activeFor, visualTurn, cancelQuestion } from '@/state/assist';
import { grantFor } from '@/device/policy';
import { callHost, holdBackgroundLink } from "@/state/link";
import { useChatPrefs } from "@/state/chatPrefs";
import { showToast, useApp } from "@/state/store";
import { unscopeId } from "@/state/unified";
import { askWaitMs, VOICE_CALL } from "../../../../link-host/voice-call.mjs";
import { VoiceTurns } from "../../../../link-host/voice-history.mjs";
import { CallOutput } from "./routing";
import { callRoutes } from "../../../../modules/botkins-audio";
import { VoiceHistoryWriter } from "./history";
import { boundedLiveContext } from "./context";
import { type ChatCall, chatTools, followChat, type Kit, type Line, type LiveStatus, type LiveTransport, planFor, socketTransport, watchRtcTransport, webrtcTransport } from "./index";
import type { Connect, InputMode, WatchRtcLike } from "./types";
import { chatAccess } from "../chatAccess";
import { traceVoice } from "./trace";
import { phoneCallProblem, type VoiceCaption } from "../phase";
import { readLocation } from "../location";
import { duplexAudio, webrtcModule } from "../native";
import { loadPhoneVoice, usePhoneVoice } from "../prefs";
import { isVoiceHostActive, liveProviderFor, resolveVoiceHost, sharingOff, voiceCapability, voiceSettings } from "../state";
import { stopSpeech } from "../tts";

const UPDATE_APP = "Update the app to use this live voice.";

export type LiveAudioEndpoint = NonNullable<Kit["duplex"]>;
export type LiveSessionState = {
  status: LiveStatus;
  problem: string | null;
  started: boolean;
  muted: boolean;
  speaker: boolean;
  input: InputMode;
  holding: boolean;
  level: number;
  metered: boolean;
  /** The voice's own sound is heard now (not the microphone). */
  botSound: boolean;
  savesTurns: boolean;
  savesHistory: boolean;
  /** The bot works on something in this chat now, also after the voice went back to listening. */
  working: boolean;
  /** The newest line each side said, for the live caption (line 2). */
  captions: VoiceCaption[];
};
type Listener = (state: LiveSessionState) => void;

export type LiveSessionOptions = {
  chatId: string;
  botId: string;
  computer: string;
  provider: LiveProvider;
  kit: Kit;
  savesTurns: boolean;
  savesHistory: boolean;
  /** The person is driving: it always listens hands-free, and a computer with "voice-place-v1" picks its words for that. */
  place?: "car";
  /** Rewords what the app tells the voice about the bot's work, for where the person is. */
  words?: (text: string) => string;
};

/** Calls that have the phone's sound now. A new one waits for them, so neither closes the other's audio session. */
const sounding = new Set<object>();
/** A talk by turns that keeps the sound open counts as a call here. Answers with how to give it back. */
export function holdSound(): () => void {
  const holder = {};
  sounding.add(holder);
  return () => void sounding.delete(holder);
}
/** Resolves once no call on this phone has the sound, or after `ms`. */
export async function voiceQuiet(ms = 2_000): Promise<void> {
  for (const until = Date.now() + ms; sounding.size && Date.now() < until; ) await new Promise((resolve) => setTimeout(resolve, 50));
}

const connect: Connect = (url, protocols, headers) => {
  const NativeSocket = WebSocket as unknown as new (url: string, protocols?: string[] | null, options?: { headers: Record<string, string> } | null) => import("./types").SocketLike & { binaryType: string };
  const socket = new NativeSocket(url, protocols ?? null, headers ? { headers } : null);
  socket.binaryType = "arraybuffer";
  return socket;
};

/** The normal iPhone kit. A Watch call replaces `duplex` (and the WebRTC endpoint when needed). */
export function phoneLiveKit(route: (speaker: boolean) => Promise<void>): Kit {
  return { callRoutes, webrtc: webrtcModule(), duplex: duplexAudio(), connect, route };
}

/** A companion endpoint uses the same socket transports, with Watch-owned input/output. */
export function companionLiveKit(duplex: LiveAudioEndpoint, watchRtc: WatchRtcLike | null): Kit {
  return { webrtc: null, duplex, watchRtc, connect, route: async () => {} };
}

export function selectedLiveProvider(botId: string): LiveProvider | null {
  return liveProviderFor(botId);
}

export class LiveSessionController {
  private state: LiveSessionState;
  private listeners = new Set<Listener>();
  private transport: LiveTransport | null = null;
  private offs: (() => void)[] = [];
  private sessionId: string | null = null;
  private remoteEnded = false;
  private writer: VoiceHistoryWriter | null = null;
  /** The bot's work, followed for this call. A ChatGPT voice has none here: its computer does it. */
  private work: ChatCall | null = null;
  private ended = false;
  private started = false;
  private releaseBackgroundHold: (() => void) | null = null;
  private errorTimer: ReturnType<typeof setTimeout> | null = null;
  private output = new CallOutput();
  private lastMeter = 0;
  private readonly hostId: string | null;
  private readonly rawChatId: string;
  private readonly rawBotId: string;

  constructor(private readonly options: LiveSessionOptions) {
    this.hostId = resolveVoiceHost({
      chatId: options.chatId,
      botId: options.botId,
      hostId: options.computer,
    });
    this.rawChatId = unscopeId(options.chatId);
    this.rawBotId = unscopeId(options.botId);
    this.state = {
      status: "starting",
      problem: null,
      started: false,
      muted: false,
      speaker: false,
      input: "conversation",
      holding: false,
      level: 0,
      metered: false,
      botSound: false,
      savesTurns: options.savesTurns,
      savesHistory: options.savesHistory,
      working: false,
      captions: [],
    };
  }

  subscribe(listener: Listener) {
    this.listeners.add(listener);
    listener(this.state);
    return () => void this.listeners.delete(listener);
  }

  get current() {
    return this.state;
  }

  get session() {
    return this.sessionId;
  }

  private update(next: Partial<LiveSessionState>) {
    this.state = { ...this.state, ...next };
    for (const listener of this.listeners) listener(this.state);
  }

  private sameComputer = () => isVoiceHostActive(this.hostId);

  private endRemote(id: string) {
    const hostId = this.hostId;
    if (!hostId || this.remoteEnded) return;
    this.remoteEnded = true;
    void (this.writer?.flush() ?? Promise.resolve()).then(() => {
      if (this.sameComputer()) return callHost<void>(hostId, "link.voice.endLive", id);
    }).catch(() => {});
  }

  private attach(next: LiveTransport, history: {
    heard(line: Line): void;
    inputItem(id: string): void;
  }) {
    this.transport = next;
    // Muted while it was still connecting: the microphone opens shut.
    if (this.state.muted) next.mute(true);
    const routes = this.options.kit.callRoutes;
    if (routes) {
      const refresh = () => {
        if (this.ended || !this.output.devicesChanged(routes.accessory())) return;
        this.update({ speaker: this.output.speaker });
        void Promise.resolve(next.setSpeaker(this.output.speaker)).catch(() => {});
      };
      const subscription = routes.addListener("devicesChanged", refresh);
      this.offs.push(() => subscription.remove());
      refresh();
    }
    this.offs.push(
      next.on("status", (status) => {
        if (status === "ended") { this.end(this.state.problem ?? undefined); return; }
        this.update({ status });
      }),
      next.on("line", (line) => {
        this.caption(line);
        history.heard(line);
      }),
      next.on("level", (level) => {
        const now = Date.now();
        if (now - this.lastMeter < 80) return;
        this.lastMeter = now;
        this.update({ level: Math.max(0, Math.min(level, 1)), metered: true });
      }),
      next.on("botSound", (botSound) => this.update({ botSound })),
      next.on("inputItem", history.inputItem),
      next.on("error", (problem) => {
        this.update({ problem: phoneCallProblem(problem, next.soundError) });
        if (this.errorTimer) clearTimeout(this.errorTimer);
        this.errorTimer = setTimeout(() => {
          if (!this.ended && next.status !== "ended") this.update({ problem: null });
          this.errorTimer = null;
        }, 5_000);
      }),
    );
  }

  async start() {
    if (this.started || this.ended) return;
    this.started = true;
    const { chatId, provider } = this.options;
    const hostId = this.hostId;
    if (!hostId || !this.sameComputer()) {
      this.end("That computer is not connected.");
      return;
    }
    const plan = planFor(provider, this.options.kit);
    if (!useApp.getState().hostedDemo && !await authorizeAI()) {
      this.end(AI_OFF_ERROR);return;
    }
    if(this.ended || !this.sameComputer())return;
    this.offs.push(onWithdrawal(()=>this.end('Permission withdrawn.')));
    if (!plan) {
      this.end(UPDATE_APP);
      return;
    }
    stopSpeech();
    this.releaseBackgroundHold ??= holdBackgroundLink(this.options.kit.watchRtc ? "watch" : "voice");
    this.offs.push(
      useApp.subscribe(() => {
        if (this.ended) return;
        if (!this.sameComputer()) this.end("The computer is no longer connected.");
        // The sound goes from this phone straight to the provider, so the computer can't stop it.
        else if (sharingOff({ hostId })) this.end(AI_OFF_HERE);
      }),
    );
    sounding.add(this);
    this.update({ started: true });
    traceVoice("call-started");

    // "voice-call-v1": the computer gives the voice the tools for the work under way.
    const calls = voiceCapability(VOICE_CALL, { hostId });
    const asked = calls ? { call: true as const, ...(provider === "codex" && { delivery: useChatPrefs.getState().busyDelivery ?? "steer" }) } : {};
    const { place } = this.options;
    const where = place && voiceCapability("voice-place-v1", { hostId }) ? { place } : {};
    const writer = new VoiceHistoryWriter(
      async (line) => {
        if (!this.sameComputer()) throw new Error("Computer changed.");
        if (line.who === "bot" && this.sessionId) {
          await callHost<void>(hostId, "recordVoiceLine", this.rawChatId, line.id, line.text, line.final, { role: "assistant", sessionId: this.sessionId, afterVoiceId: line.afterVoiceId, ...(line.runId && calls && { runId: line.runId }) });
        } else {
          await callHost<void>(hostId, "recordVoiceLine", this.rawChatId, line.id, line.text, line.final);
        }
      },
      () => showToast("Couldn't save a voice message to this chat.", "error"),
    );
    this.writer = writer;

    let turns: VoiceTurns | undefined;
    const history = () => turns ??= new VoiceTurns(this.sessionId!);
    let lastSpeech: Line | undefined;
    let claimed: string | undefined;
    const heard = (line: Line) => {
      if (!this.sessionId || (provider === "codex" && (this.options.savesTurns || (line.who === "you" && this.options.savesHistory)))) return;
      if (this.options.savesTurns) {
        const turn = history();
        if (line.who === "you") writer.put({ ...line, id: turn.input("input-" + line.id) });
        else {
          if (line.reads) turn.tell(line.reads);
          const { afterVoiceId, runId } = turn.output(line.id);
          writer.put({ ...line, id: this.sessionId + ":output-" + line.id, afterVoiceId, runId });
          if (line.final) turn.finishOutput(line.id);
        }
      } else if (line.who === "you" && this.options.savesHistory) {
        lastSpeech = { ...line, id: this.sessionId + ":" + line.id };
        writer.put(lastSpeech);
      }
    };
    const inputItem = (item: string) => {
      if (activeFor(hostId,chatId,this.rawBotId))cancelQuestion();
      if (this.sessionId && this.options.savesTurns && provider !== "codex") history().start("input-" + item);
    };
    const chat = chatAccess(chatId, hostId);
    const words = this.options.words ?? ((text: string) => text);
    const work = provider === "codex" ? null : (this.work = followChat(chat, {
      waitMs: askWaitMs(provider),
      drives: this.options.place === "car",
      // Each step of a late answer leaves a mark without its words (trace.ts), so a silent call can be followed.
      tell: async (text, about) => {
        traceVoice("answer-offered", text.length);
        const took = (await this.transport?.tell(words(text), about)) ?? false;
        traceVoice(took ? "answer-told" : "answer-refused");
        return took;
      },
    }));
    const works = () => {
      const now = chat.read();
      if (!now || this.ended || now.busy === this.state.working) return;
      traceVoice(now.busy ? "work-began" : "work-ended");
      this.update({ working: now.busy });
    };
    this.offs.push(useApp.subscribe((state, before) => void (state.parts.live !== before.parts.live && works())));
    works();
    const regular = work ? chatTools(work.work, (text) => {
      if (this.options.savesTurns && this.sessionId) return { voiceId: history().claim() };
      if (!lastSpeech || lastSpeech.id === claimed || lastSpeech.text.trim() !== text.trim()) return chat.tag();
      claimed = lastSpeech.id;
      return { voiceId: claimed };
    }) : async () => "The computer runs this voice's tools.";
    const run:typeof regular = async(name,args)=>{
      const screen = activeFor(hostId,chatId,this.rawBotId);
      if(!screen || name!=='ask_bot' || typeof args.message!=='string')return words(await regular(name,args));
      if(this.ended || !this.sameComputer())return 'The call ended.';
      try { return await visualTurn(screen,args.message,true); }
      catch { return 'No reliable current view. Ask the person to show the relevant screen again. Do not infer a step from history.'; }
    };
    let held: LiveTransport | null = null;
    try {
      // Load local voice prefs and optional bounded location concurrently so neither serializes call startup.
      const voicePrefsReady = loadPhoneVoice().catch(() => {});
      const contextReady = boundedLiveContext(
        () => loadDevicePrefs().then(() => {
          const {sources,limits}=useDevicePrefs.getState();
          const access=grantFor(sources,limits,hostId,this.rawBotId,'location','read');
          return useApp.getState().hostedDemo || !access.allowed || access.ask ? {} : sources;
        }),
        readLocation,
      ).catch(() => undefined);
      // Keep the local track closed until the saved input mode is known. No
      // peer can receive audio before negotiation has applied that mode.
      let mode: InputMode = "push";
      const syncMode = (target: LiveTransport | null) => {
        const loaded = this.options.place === "car" ? "conversation" : usePhoneVoice.getState().liveInput;
        if (loaded !== mode) {
          mode = loaded;
          target?.setInput(mode);
        }
        if (this.state.input !== mode) this.update({ input: mode });
      };

      if (this.ended || !this.sameComputer()) {
        if (!this.ended) this.end("The computer is no longer connected.");
        return;
      }
      if (plan === "offer") {
        const negotiate = async (sdp: string) => {
          const context = await contextReady;
          if (this.ended || !this.sameComputer()) throw new Error("The call has ended.");
          const session = await callHost<ReturnType<Calls["link.voice.live"]>>(hostId, "link.voice.live", {
            chatId: this.rawChatId,
            botId: this.rawBotId,
            provider,
            sdp,
            ...asked,
            ...where,
            ...(context && { context }),
          });
          this.sessionId = session.id;
          if (this.ended || !this.sameComputer()) {
            this.endRemote(session.id);
            throw new Error("The call has ended.");
          }
          await voicePrefsReady;
          syncMode(held);
          if (this.ended || !this.sameComputer()) {
            this.endRemote(session.id);
            throw new Error("The call has ended.");
          }
          if (session.kind !== "webrtc") throw new Error(UPDATE_APP + ".");
          return session;
        };
        const language = voiceSettings({ hostId })?.stt.language;
        const next = this.options.kit.watchRtc
          ? watchRtcTransport(this.options.kit, negotiate, run, language, provider)
          : webrtcTransport(this.options.kit, negotiate, run, language, provider);
        held = next;
        next.setInput(mode);
        this.attach(next, { heard, inputItem });
        void voicePrefsReady.then(() => {
          if (!this.ended && held === next) syncMode(next);
        });
        await next.start();
      } else {
        const context = await contextReady;
        if (this.ended || !this.sameComputer()) {
          if (!this.ended) this.end("The computer is no longer connected.");
          return;
        }
        const session = await callHost<ReturnType<Calls["link.voice.live"]>>(hostId, "link.voice.live", {
          chatId: this.rawChatId,
          botId: this.rawBotId,
          provider,
          ...asked,
          ...where,
          ...(context && { context }),
        });
        this.sessionId = session.id;
        if (this.ended || !this.sameComputer()) {
          this.endRemote(session.id);
          if (!this.ended) this.end("The computer is no longer connected.");
          return;
        }
        await voicePrefsReady;
        syncMode(null);
        if (this.ended || !this.sameComputer()) {
          this.endRemote(session.id);
          if (!this.ended) this.end("The computer is no longer connected.");
          return;
        }
        const next = socketTransport(session, this.options.kit, run);
        if (!next) throw new Error(UPDATE_APP);
        held = next;
        next.setInput(mode);
        this.attach(next, { heard, inputItem });
        await next.start();
      }
      if (this.ended) held.end();
    } catch (error) {
      if (this.ended) return;
      this.end(phoneCallProblem(error, held?.soundError));
    }
  }

  toggleMute() {
    const muted = !this.state.muted;
    this.update({ muted });
    this.transport?.mute(muted);
  }

  toggleSpeaker() {
    this.output.toggle();
    const speaker = this.output.speaker;
    this.update({ speaker });
    void Promise.resolve(this.transport?.setSpeaker(speaker)).catch(() => {});
  }

  setSpeaker(on: boolean) {
    if (this.output.speaker === on) return;
    this.output.setSpeaker(on);
    this.update({ speaker: on });
    void Promise.resolve(this.transport?.setSpeaker(on)).catch(() => {});
  }

  /** The working sound plays `ms` now: the call's microphone is closed for it. */
  holdMic(ms: number) {
    this.transport?.holdMic?.(ms);
  }

  /** The caption follows the newest line of each side; only the last two are kept. */
  private caption(line: Line) {
    const role = line.who === "you" ? "user" : "assistant";
    const text = line.text.trim();
    if (!text) return;
    const others = this.state.captions.filter((caption) => caption.role !== role);
    this.update({ captions: [...others, { role, text }] });
  }

  /** The dock shows listening at once; the transport stops the voice after. */
  interrupt() {
    if(this.hostId && activeFor(this.hostId,this.options.chatId,this.rawBotId))cancelQuestion();
    if (this.state.status === "speaking" || this.state.status === "thinking") this.update({ status: "listening", botSound: false });
    this.transport?.interrupt();
  }

  /** Holding the strip is the person's turn: it interrupts the bot, and the dock shows listening at once. */
  press() {
    if (this.state.holding || !this.started || this.ended) return;
    if(this.hostId && activeFor(this.hostId,this.options.chatId,this.rawBotId))cancelQuestion();
    const speaking = this.state.status === "speaking" || this.state.status === "thinking";
    this.update(speaking ? { holding: true, status: "listening", botSound: false } : { holding: true });
    this.transport?.press();
  }

  release() {
    if (!this.state.holding) return;
    this.update({ holding: false });
    this.transport?.release();
  }

  end(reason?: string) {
    if(this.hostId && activeFor(this.hostId,this.options.chatId,this.rawBotId))cancelQuestion();
    if (this.ended) return;
    this.ended = true;
    traceVoice("call-ended");
    this.releaseBackgroundHold?.();
    this.releaseBackgroundHold = null;
    if (this.errorTimer) clearTimeout(this.errorTimer);
    this.errorTimer = null;
    // Only this call stops listening: the bot works on.
    this.work?.end();
    this.work = null;
    this.transport?.end();
    // Native audio stops after this returns. A second stop is harmless, and it answers once the sound is really free.
    void Promise.resolve(this.options.kit.duplex?.stop()).catch(() => {}).then(() => sounding.delete(this));
    for (const off of this.offs) off();
    this.offs = [];
    this.options.kit.callRoutes?.endCall?.();
    const id = this.sessionId;
    if (id) this.endRemote(id);
    this.update({ status: "ended", started: false, holding: false, problem: reason ?? this.state.problem });
    this.transport = null;

  }
}
