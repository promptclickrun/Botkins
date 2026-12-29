// A run may have several speakers, several replies and several parts of one
// reply. Only the host knows which parts belong together. Never group by time
// or words. The absolute row number still addresses reactions and attachments.
type Part = {
  role: string;
  interim?: boolean;
  runId?: string;
  botId?: string;
  answerId?: string;
  answerGroup?: string;
  answerPartCount?: number;
  segmentId?: string;
  text?: string;
};

function sameGroup(a: Part | undefined, b: Part): boolean {
  return (
    !!a &&
    !!(a.answerId || a.answerGroup) &&
    !!a.runId &&
    a.role === "assistant" &&
    b.role === "assistant" &&
    !b.interim &&
    (a.answerId || a.answerGroup) === (b.answerId || b.answerGroup) &&
    a.runId === b.runId &&
    a.botId === b.botId
  );
}

export function sameAnswer(a: Part | undefined, b: Part): boolean {
  return !a?.interim && sameGroup(a, b);
}

// An explicit work update can fall between final segments. Only a marked
// row in this exact group can be skipped. Never step over a user correction.
export function answerUpdate(a: Part, b: Part): boolean {
  return !!a.interim && !!a.segmentId && sameGroup(a, b);
}

export function answerStart(messages: readonly Part[], last: number): number {
  const part = messages[last];
  let first = last;
  if (!part?.answerId && !part?.answerGroup) return last;
  for (let i = last - 1; i >= 0; i--) {
    const earlier = messages[i];
    if (sameAnswer(earlier, part)) first = i;
    else if (!answerUpdate(earlier, part)) break;
  }
  return first;
}

/** Only request an older page when the entire live tail belongs to a
 * single, explicitly counted reply and cannot hold all its parts. Stop
 * at corrections, speaker changes, legacy rows and inconsistent counts. */
export function earlierAnswer(messages: readonly Part[], from: number): string | undefined {
  if (from <= 0) return;
  const end = messages.at(-1);
  const count = end?.answerPartCount;
  if (!end?.answerId || end.interim || !count || count < 2 || !Number.isSafeInteger(count) || count > from + messages.length) return;
  const parts = new Set<string>();
  for (const part of messages) {
    if (!part.segmentId) return;
    if (answerUpdate(part, end)) continue;
    if (!sameAnswer(part, end)) return;
    parts.add(part.segmentId);
    if (parts.size === count) return;
  }
  return end.answerId;
}

/** Wait for the beginning of a paged reply. Indexes remain absolute so
 * prepending history doesn't change the intended landing position. */
export function replyPosition(messages: readonly Part[], last: number, from: number): number | undefined {
  if (last === messages.length - 1 && earlierAnswer(messages, from)) return;
  return from + answerStart(messages, last);
}

/** One pass in transcript order. Avoid allocating a set for older chats.
 * Only suppress re-delivered final segments. A draft must never hide a reply. */
export function replayedPart() {
  let seen: Set<string> | undefined;
  return (part: Part) => {
    if (!part.segmentId || !part.runId || part.interim || part.role !== "assistant") return false;
    const key = JSON.stringify([part.runId, part.botId, part.segmentId]);
    if (seen?.has(key)) return true;
    (seen ??= new Set()).add(key);
    return false;
  };
}

/** The /copy command on the displayed computer. A single message's menu
 * still copies only that row. Keep this in step with bk_core::rules. */
export function latestReply(messages: readonly Part[]): string | undefined {
  for (let last = messages.length - 1; last >= 0; last--) {
    const part = messages[last];
    if (part.role !== "assistant" || part.interim || !part.text) continue;
    const first = answerStart(messages, last);
    if (first === last) return part.text;
    const repeated = replayedPart();
    const text: string[] = [];
    for (let i = first; i <= last; i++) {
      const message = messages[i];
      if (!message.interim && message.text && !repeated(message)) text.push(message.text);
    }
    return text.join("\n\n");
  }
}
