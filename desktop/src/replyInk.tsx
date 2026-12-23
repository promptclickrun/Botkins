// The soft edge of a reply on its way (Settings › Chat › Animate replies). shared/replyPace.ts decides when
// text comes and how fast its letters start; this finds the new letters in a block's rendered text and wraps
// only those words. Each is a span whose opacity CSS animates once (markdown.css), so there is no
// frame loop here, and the words before them are plain text in their final place.
import { useState, type ReactNode } from "react";
import { cleanCut, REPLY_FADE, type Release } from "./shared/replyPace";

type Node = { type: string; value?: string; tagName?: string; children?: Node[]; properties?: Record<string, unknown> };
/** Letters `from` to `to` of a block's rendered text: one starts every `pace` ms, from `start`. */
type Run = { from: number; to: number; start: number; pace: number };

/** What comes in whole, without a fade. */
const WHOLE = new Set(["pre", "table"]);
/** What fades as one word: code, a file, a person's tag. */
/** Words that start within one frame of each other share a span. */
const FRAME_MS = 16;
const oneWord = (node: Node) => node.tagName === "code" || (node.tagName === "span" && !!node.properties && Object.keys(node.properties).some((key) => key.startsWith("data")));
const words = (node: Node): string => node.value ?? (node.children ?? []).map(words).join("");
/** A block's rendered text, without what comes in whole. */
export const inkText = (node: Node): string =>
  node.type === "text" ? node.value ?? "" : WHOLE.has(node.tagName ?? "") ? "" : (node.children ?? []).map(inkText).join("");

/** The newest letters of one block, kept from one release to the next. */
export class Ink {
  private text: string | undefined;
  private runs: Run[] = [];

  /** The block now reads `text`. `seen` is what the person had seen of it when it is new here. Writing the same text again changes nothing. */
  write(text: string, release: Release | undefined, seen: () => string) {
    if (text === this.text) return;
    const before = this.text ?? seen();
    let same = 0;
    while (same < before.length && same < text.length && before[same] === text[same]) same++;
    while (same > 0 && !cleanCut(text, same)) same--;
    this.text = text;
    if (!release) {
      this.runs = [];
      return;
    }
    this.runs = this.runs.flatMap((run) => (run.from >= same || run.start + (run.to - run.from) * run.pace + REPLY_FADE.LETTER_MS <= release.at ? [] : [{ ...run, to: Math.min(run.to, same) }]));
    if (same === text.length) return;
    const last = this.runs.at(-1);
    this.runs.push({ from: same, to: text.length, pace: release.pace, start: Math.max(release.at, last ? last.start + (last.to - last.from) * last.pace : 0) });
  }

  /** Whether every letter has come in. The block is then drawn as plain text. */
  rests(now: number) {
    return this.text !== undefined && this.runs.every((run) => run.start + (run.to - run.from) * run.pace + REPLY_FADE.LETTER_MS <= now);
  }

  /** When the letter at `index` starts, or undefined if it is at rest. */
  private startOf(index: number): number | undefined {
    const run = this.runs.find((r) => index >= r.from && index < r.to);
    return run && run.start + (index - run.from) * run.pace;
  }

  /** The frame it starts in, counted from its run, so the same words share a span each time they are drawn. */
  private frameOf(index: number): string | undefined {
    const at = this.runs.findIndex((r) => index >= r.from && index < r.to);
    const run = this.runs[at];
    return run && run.start + ":" + Math.floor(((index - run.from) * run.pace) / FRAME_MS);
  }

  /** Wraps the new words of a rendered block. */
  mark(tree: Node) {
    const first = this.runs[0]?.from;
    if (first === undefined) return;
    let at = 0;
    const wrap = (from: number, children: Node[]): Node => ({ type: "element", tagName: "span", properties: { "data-ink": this.startOf(from), "data-ink-at": from }, children });
    const walk = (node: Node) => {
      node.children = node.children?.flatMap((child): Node[] => {
        if (WHOLE.has(child.tagName ?? "")) return [child];
        const from = at;
        if (child.type === "text" || oneWord(child)) {
          const value = words(child);
          at += value.length;
          if (at <= first || !value.trim()) return [child];
          if (child.type !== "text") return this.startOf(from) === undefined ? [child] : [wrap(from, [child])];
          const out: Node[] = [];
          let start = Math.max(0, first - from);
          let frame: string | undefined;
          if (start) out.push({ type: "text", value: value.slice(0, start) });
          for (const [word] of value.slice(start).matchAll(/\s*\S+\s*$|\s*\S+|\s+/g)) {
            // A script without spaces fades a few characters at a time.
            for (let cut = 0; cut < word.length; ) {
              let end = Math.min(word.length, cut + 12);
              while (end < word.length && !cleanCut(word, end)) end++;
              if (!/[^\u0000-\u024f\u0370-\u052f\u0590-\u08ff]/.test(word)) end = word.length;
              const begin = from + start + cut;
              const piece: Node = { type: "text", value: word.slice(cut, end) };
              const next = this.frameOf(begin);
              if (next !== undefined && next === frame) out.at(-1)!.children![0]!.value += piece.value!;
              else out.push(next === undefined ? piece : wrap(begin, [piece]));
              frame = next;
              cut = end;
            }
            start += word.length;
          }
          return out;
        }
        walk(child);
        return [child];
      });
    };
    walk(tree);
  }
}

/** One new word. It works its delay out once, so drawing it again never starts it over. */
export function InkWord({ start, children }: { start: number; children?: ReactNode }) {
  const [delay] = useState(() => Math.min(600, Math.round(start - Date.now())));
  return <span className="ink-word" style={{ animationDelay: delay + "ms" }}>{children}</span>;
}
