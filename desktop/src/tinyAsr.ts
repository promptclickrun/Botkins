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

  constructor(private lang: string, preview: (text: string) => void, private failed: () => void) {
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
    const node = ctx.createScriptProcessor(2048, 1, 1);
    node.onaudioprocess = event => {
      const samples = event.inputBuffer.getChannelData(0);
      const bytes = new DataView(new ArrayBuffer(samples.length * 2));
      let peak = 0;
      samples.forEach((sample, i) => {
        peak = Math.max(peak, Math.abs(sample));
        bytes.setInt16(i * 2, Math.max(-32768, Math.min(32767, sample * 32768)), true);
      });
      this.volume = peak;
      this.capture.push(btoa(String.fromCharCode(...new Uint8Array(bytes.buffer))));
    };
    ctx.createMediaStreamSource(stream).connect(node);
    node.connect(ctx.destination);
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
