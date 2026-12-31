export const languages = ["en", "es", "it", "pt", "fr", "de", "ru", "uk", "ar", "ja", "ko", "zh", "hi", "tr", "nl", "pl", "sv", "vi", "th", "he", "fi", "id"];
export type AsrRequest = { op: "open" | "push" | "finish" | "cancel" | "check" | "install" | "remove" | "abort"; id: number; lang?: string; pcm?: string };
export type AsrResponse = { text?: string; error?: boolean; installed?: boolean; endpoint?: boolean };
export type Bridge = (request: AsrRequest) => Promise<AsrResponse>;
let sequence = Date.now();
export const asrId = () => ++sequence;
export const packError = "TinyASR couldn’t start. Check the language pack in Voice settings.";
export async function checked(bridge: Bridge, request: AsrRequest) {
  const result = await bridge(request);
  if (!result || result.error) throw new Error(packError);
  return result;
}

// Serial delivery, with backpressure. Never submit partial words as the result.
export class Capture {
  readonly id = asrId();
  private tail = Promise.resolve();
  private pending = 0;
  private closed = false;
  private cancelled = false;
  private previous = "";
  private bridge: Bridge;
  private preview: (text: string, endpoint: boolean) => void;
  private failed: () => void;
  constructor(bridge: Bridge, preview: (text: string, endpoint: boolean) => void, failed: () => void) {
    this.bridge = bridge;
    this.preview = preview;
    this.failed = failed;
  }
  async open(lang: string) {
    await checked(this.bridge, { op: "open", lang, id: this.id });
    if (this.closed) await this.cancel();
  }
  push(pcm: string) {
    if (this.closed) return;
    if (++this.pending > 24) return this.fail();
    this.tail = this.tail.then(async () => {
      if (this.cancelled) return;
      const result = await checked(this.bridge, { op: "push", pcm, id: this.id });
      this.pending--;
      const text = result.text ?? "";
      if (!this.closed && (text !== this.previous || result.endpoint)) this.preview(text, !!result.endpoint);
      this.previous = text;
    }).catch(() => this.fail());
  }
  private fail() {
    if (this.cancelled) return;
    void this.cancel();
    this.failed();
  }
  async drain() { await this.tail; }
  async finish() {
    this.closed = true;
    await this.tail;
    if (this.cancelled) return "";
    const result = await checked(this.bridge, { op: "finish", id: this.id });
    return this.cancelled ? "" : result.text ?? "";
  }
  async cancel() {
    this.closed = this.cancelled = true;
    await this.bridge({ op: "cancel", id: this.id }).catch(() => {});
  }
}
