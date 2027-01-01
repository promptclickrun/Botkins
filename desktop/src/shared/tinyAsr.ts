// TinyASR c2e03f2, web/index.html. The native manifest test checks this list.
export const languages = ["en", "ru", "uk", "es", "it", "pt", "uz-Latn", "uz-Latin-Russian", "uz-Cyrl", "fa", "km", "ar", "ar-EG", "ar-Levantine", "ar-Gulf", "ar-IQ", "ar-MA", "ar-DZ", "ar-TN", "ar-LY", "ar-SD", "ar-YE", "ar-MR", "id", "ms", "fr", "de", "zh-Hans", "zh-Hant", "tr", "az", "hi", "hi-Deva", "mr", "mr-Deva", "ur", "pl", "cs", "sk", "bg", "sr", "sr_latn", "hr", "bs", "sl", "mk", "ko", "vi", "nl", "sv", "no-Bokmål", "no-Nynorsk", "da", "is", "af", "ja", "ja-Hira", "ja-Kana", "he", "kk", "ky", "th", "lo", "my", "gu", "bn", "pa", "si", "or", "as", "ta", "te", "kn", "ml", "hu", "fi", "et", "ro", "sq", "el", "ka", "hy", "yue", "lt", "lv", "ku-Kurmanji", "ku-Sorani", "tt", "ba", "mn", "tg", "tk", "am", "be"];
export function languageName(tag: string) {
  const [base, ...qualifier] = tag.split(/[-_]/);
  let name = base.toUpperCase();
  try { name = new Intl.DisplayNames(["en"], { type: "language" }).of(base) || name; } catch { /* older Hermes */ }
  return qualifier.length ? name + " (" + qualifier.join("-") + ")" : name;
}
export type AsrRequest = { op: "open" | "push" | "finish" | "cancel" | "check" | "install" | "remove" | "abort" | "neuInfo" | "neuDownload" | "neuProgress"; encoder?: boolean; japanese?: boolean; id: number; lang?: string; pcm?: string };
export type AsrResponse = { bytes?: number; received?: number; text?: string; error?: boolean; installed?: boolean; endpoint?: boolean };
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

// Native code owns all download URLs, paths and hashes. Only these subsets
// are selectable. No remote manifest or inference token is needed.
export const neuPacks = [
  { value: "base", label: "Presets" },
  { value: "base-ja", label: "Presets and Japanese" },
  { value: "base-encoder", label: "Presets and voice creation" },
  { value: "base-ja-encoder", label: "All languages and voice creation" },
];
const components = (value: string) => ({ encoder: value.includes("-encoder"), japanese: value.includes("-ja") });
export async function neuBytes(bridge: Bridge, value: string) {
  const result = await bridge({ op: "neuInfo", id: asrId(), ...components(value) });
  return result.bytes ?? 0;
}
export function downloadNeu(bridge: Bridge, value: string, size: number, note: (text: string) => void) {
  const id = asrId();
  let closed = false;
  const progress = () => void bridge({ op: "neuProgress", id }).then(({ received }) => {
    if (!closed && received != null) note("Downloading " + Math.min(100, Math.floor(100 * received / size)) + "%");
  }).catch(() => {});
  note("Downloading…");
  const timer = setInterval(progress, 350);
  const done = checked(bridge, { op: "neuDownload", id, ...components(value) }).then(() => {
    if (!closed) note("Model verified and installed.");
  }).finally(() => { closed = true; clearInterval(timer); });
  return { done, cancel() {
    if (!closed) void bridge({ op: "abort", id }).catch(() => {});
    closed = true;
    clearInterval(timer);
  } };
}

// Installation swaps the whole directory. Preserve optional files used by other bots.
export function requiredVoicePack(status: { ready?: boolean; japanese?: boolean; clone?: boolean }, language: string, create: boolean) {
  if (status.ready && (language !== "ja" || status.japanese) && (!create || status.clone)) return "";
  return "base" + (language === "ja" || status.japanese ? "-ja" : "") + (create || status.clone ? "-encoder" : "");
}
