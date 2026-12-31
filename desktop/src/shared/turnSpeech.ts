// Only the visible assistant text channel enters here. A turn can arrive first as a
// growing snapshot, then as committed updates, then again in the saved answer.
type Line = {
  role: string; text: string; runId?: string; botId?: string; interim?: boolean;
  voiceId?: string; voiceCaption?: string; answer?: unknown; receipt?: boolean;
  actionCard?: unknown; textFromCards?: boolean; fromRoutine?: unknown;
};

export function prose(line: Line) {
  return line.role === "assistant" && !line.voiceId && !line.voiceCaption && !line.answer &&
    !line.receipt && !line.actionCard && !line.textFromCards && !line.fromRoutine &&
    !!line.text?.trim() && line.text.trim() !== "[SILENT]";
}

// Do not send code, structured UI or an unfinished tag to a voice service.
function plain(text: string) {
  return text.slice(0, 12000).replace(/\x60\x60\x60[\s\S]*?(?:\x60\x60\x60|$)/g, " ")
    .replace(/\x60[^\x60]*(?:\x60|$)/g, " ").split(/[<{[]/u, 1)[0].trim();
}

export class TurnSpeech {
  private seen = new Set<string>();
  private left = 6000;
  private count = 0;

  // An unfinished sentence waits for a boundary, including across a reconnect.
  take(text: string, complete: boolean): string[] {
    const chunks: string[] = [];
    let rest = plain(text).replace(/\s+/g, " ");
    while (rest && this.left && this.count < 32) {
      const end = /[.!?。！？](?=\s|$)|[。！？]/u.exec(rest);
      let n = end ? end.index + 1 : rest.length;
      if (n > 320) {
        n = rest.lastIndexOf(" ", 320);
        if (n < 1) break;
      } else if (!complete && !end) break;
      const phrase = rest.slice(0, n).trim();
      rest = rest.slice(n).trimStart();
      const key = phrase.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
      if (!key || this.seen.has(key)) continue;
      if (phrase.length > this.left) break;
      this.seen.add(key);
      this.left -= phrase.length;
      this.count++;
      const last = chunks.length - 1;
      if (last >= 0 && chunks[last].length + phrase.length < 320) chunks[last] += " " + phrase;
      else chunks.push(phrase);
    }
    return chunks;
  }

  updates(lines: readonly Line[], run: string, stream: string, bot?: string) {
    const out: string[] = [];
    for (const line of lines.slice(-64)) {
      if (line.runId === run && line.interim && prose(line) && (!line.botId || line.botId === bot))
        out.push(...this.take(line.text, true));
    }
    return out.concat(this.take(stream, false));
  }
}

// The initial snapshot is history. Ignore older pages and repeated snapshots. Keep
// the ledger until the next turn, including the gap between stream end and save.
export class ChatSpeech {
  private run?: string;
  private start = -1;
  private turn = new TurnSpeech();
  private preview = "";
  private count = 0;

  advance(lines: readonly Line[], from: number, run: string | undefined, stream: string, bot: string | undefined, enabled: boolean) {
    const end = from + lines.length;
    const initial = this.start < 0;
    const fresh = !initial && end > this.start ? lines.slice(Math.max(0, this.start - from)) : [];
    this.start = Math.max(this.start, end);
    const out: { text: string; bot?: string; id: number }[] = [];
    const deliver = (parts: string[], owner?: string) => {
      if (enabled && !initial) for (const text of parts) out.push({ text, bot: owner, id: ++this.count });
    };
    const begin = (id: string) => {
      if (this.run === id) return;
      this.run = id;
      this.turn = new TurnSpeech();
      this.preview = "";
    };
    for (const line of fresh) {
      if (!prose(line)) continue;
      if (line.runId) begin(line.runId);
      if (!line.interim && (!line.runId || line.botId && line.botId !== bot)) deliver([line.text], line.botId ?? bot);
      else if (line.runId && (!line.botId || line.botId === bot)) deliver(this.turn.take(line.text, true), bot);
    }
    if (run && bot && stream && (run !== this.run || stream !== this.preview)) {
      begin(run);
      this.preview = stream;
      deliver(this.turn.take(stream, false), bot);
    }
    return out;
  }
}
