import { Capture, type Bridge } from "./shared/tinyAsr";
import { stopReading } from "./voice";

declare global {
  interface Window { tinyAsr?: Bridge }
}

export function localChoice(key: string) {
  try { return localStorage.getItem("botkins.voice." + key) ?? ""; }
  catch { return ""; }
}

let active: TinyMic | null = null;
export const capturing = () => !!active;

export class TinyMic {
  private stream?: MediaStream;
  private ctx?: AudioContext;
  private timer?: ReturnType<typeof setTimeout>;
  private volume = 0;
  private capture: Capture;
  private closed = false;

  constructor(private lang: string, preview: (text: string, endpoint: boolean) => void, private failed: () => void) {
    this.capture = new Capture(window.tinyAsr!, preview, failed);
  }

  async start() {
    if (active || !window.tinyAsr) throw new Error();
    active = this;
    stopReading();
    await this.capture.open(this.lang);
    if (this.closed) return;
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, channelCount: 1 } });
    if (this.closed) return stream.getTracks().forEach(track => track.stop());
    this.stream = stream;
    stream.getTracks().forEach(track => track.onended = this.failed);
    const ctx = this.ctx = new AudioContext({ sampleRate: 16000 });
    await ctx.audioWorklet.addModule(new URL("./pcm-capture.js", document.baseURI).href);
    if (this.closed) return;
    const node = new AudioWorkletNode(ctx, "botkins-pcm-capture", { processorOptions: { rate: 16000 } });
    node.onprocessorerror = this.failed;
    node.port.onmessage = (event: MessageEvent<ArrayBuffer>) => {
      if (this.closed) return;
      let peak = 0;
      for (const sample of new Int16Array(event.data)) peak = Math.max(peak, Math.abs(sample));
      this.volume = peak / 32768;
      this.capture.push(btoa(String.fromCharCode(...new Uint8Array(event.data))));
    };
    ctx.createMediaStreamSource(stream).connect(node);
    const quiet = ctx.createGain();
    quiet.gain.value = 0;
    node.connect(quiet).connect(ctx.destination);
    this.timer = setTimeout(this.failed, 100000);
    await ctx.resume();
  }
  level() { return this.volume; }
  private release() {
    if (active === this) active = null;
    this.closed = true;
    clearTimeout(this.timer);
    this.stream?.getTracks().forEach(track => track.stop());
    void this.ctx?.close().catch(() => {});
    this.ctx = undefined;
  }
  cancel() {
    this.release();
    void this.capture.cancel();
  }
  finish() {
    this.release();
    return this.capture.finish();
  }
}
