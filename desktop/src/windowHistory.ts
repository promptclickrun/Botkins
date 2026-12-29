import { useEffect, useMemo, useState } from "react";
import { answerStart, answerUpdate, earlierAnswer, latestReply, sameAnswer } from "./shared/answerParts.ts";
import type { Chat, Message, Run } from "./types";

export type HistoryPage = { from: number; total?: number; messages: Message[] };

type Match = { index: number; text: string };

/** One bounded read in flight, only while a search is open. A change of workspace,
 * query or permissions discards the old result and stops the scan at the next page. */
export function useHistorySearch(chats: readonly Chat[], query: string, palette: boolean) {
  const [result, setResult] = useState<{ chats: readonly Chat[]; search: string; hits: Map<string, Match> }>();
  const search = query.trim();
  useEffect(() => {
    if (search.length < (palette ? 2 : 1)) {
      setResult(undefined);
      return;
    }
    let current = true;
    const timer = setTimeout(async () => {
      const hits = new Map<string, Match>();
      const local = chats.filter(c => c.loaded?.local && !(palette && c.archived)).sort((a, b) => b.time - a.time);
      for (const chat of local) {
        let before = chat.loaded!.total;
        // Start recent. Asking about one chat never grants access to a different chat.
        while (before > 0 && current) {
          const page = await window.botkins.artifactMessagePage(chat.id, 0, {
            search, palette, before, fork: chat.activeFork ?? "",
          }).catch(() => null);
          if (!current) return;
          if (!page) break;
          if (page.index !== undefined) {
            hits.set(chat.id, { index: page.index, text: page.text ?? "" });
            break;
          }
          if (palette || page.from >= before) break;
          before = page.from;
        }
        if (palette && hits.size >= 6) break;
      }
      if (current) setResult({ chats, search, hits });
    }, 140);
    return () => { current = false; clearTimeout(timer); };
  }, [chats, search, palette]);
  return result?.chats === chats && result.search === search ? result.hits : undefined;
}

/** The local host accepts an exclusive cursor. Older hosts already expose a page around a target. */
export async function pageBefore(chat: Chat, before: number, projection?: "rail" | "find"): Promise<HistoryPage> {
  const page = await window.botkins.artifactMessagePage(chat.id, Math.max(0, before - 11),
    chat.loaded?.local ? { before, fork: chat.activeFork ?? "", projection } : undefined);
  if (!page || page.from < 0 || page.from >= before || page.from + page.messages.length < before) {
    throw new Error("The chat changed. Open it again to read earlier messages.");
  }
  return { from: page.from, messages: page.messages.slice(0, before - page.from) };
}

/** Loading a prefix is safe only as long as it ends in this answer. */
async function previousPart(chat: Chat, from: number, last: Message) {
  const page = await pageBefore(chat, from);
  const older = page.messages.at(-1);
  if (!older?.segmentId || !(sameAnswer(older, last) || answerUpdate(older, last))) {
    throw new Error("The reply changed. Open the chat again to see the whole reply.");
  }
  return page;
}

/** /copy on a paired computer reads the tail outside the mounted chat.
 * Load just the missing prefix and never put an incomplete note on the clipboard. */
export async function replyForCopy(chat: Chat): Promise<string | undefined> {
  let from = chat.loaded?.from ?? 0;
  let last = chat.messages.length - 1;
  while (last >= 0 && (chat.messages[last].role !== "assistant" || chat.messages[last].interim)) last--;
  const answer = chat.messages[last];
  if (!answer?.answerId || !answer.answerPartCount || answer.answerPartCount < 2) return latestReply(chat.messages);
  let messages = chat.messages.slice(0, last + 1);
  while (earlierAnswer(messages, from)) {
    const page = await previousPart(chat, from, answer);
    messages = page.messages.concat(messages);
    from = page.from;
  }
  const group = messages.slice(answerStart(messages, messages.length - 1));
  const ids = new Set(group.filter(m => !m.interim && m.segmentId).map(m => m.segmentId));
  if (ids.size !== answer.answerPartCount) throw new Error("I couldn't load the whole reply to copy it.");
  return latestReply(group);
}

/** Explicit copy/export only. Never return a partial transcript as a successful export. */
export async function transcript(chat: Chat): Promise<Message[]> {
  const clipped = chat.loaded?.local && !chat.loaded.open;
  const pages = clipped ? [] : [chat.messages];
  let cursor = clipped ? chat.loaded!.total : chat.loaded?.from ?? 0;
  while (cursor > 0) {
    const page = await pageBefore(chat, cursor);
    pages.push(page.messages);
    cursor = page.from;
  }
  return pages.length === 1 ? pages[0] : pages.reverse().flat();
}

type History = HistoryPage & { key: string };

type Selection = "recent" | "reply" | "updates";
type Selected = Message & { at: number };

// Detail panels can refer to a turn that is no longer in the tail. Read just the rows
// used by that panel, newest page first, and discard them on close or a change of fork.
async function selectRows(chat: Chat, select: Selection, current: () => boolean, run?: string) {
  let before = chat.loaded!.total;
  const pages: Selected[][] = [];
  let count = 0;
  while (current() && before > 0) {
    const page = await window.botkins.artifactMessagePage(chat.id, 0, { select, run, before, fork: chat.activeFork ?? "" });
    if (!page || page.from < 0 || page.from >= before) throw Error("This chat changed.");
    if (page.messages.length) pages.push(page.messages);
    count += page.messages.length;
    if ((select === "reply" && count > 0) || (select === "recent" && count >= 4)) break;
    before = page.from;
  }
  const rows = pages.reverse().flat();
  return select === "recent" ? rows.slice(-4) : rows;
}

export function usePanelRows(chat: Chat | undefined, select: Selection, run?: string) {
  const [read, setRead] = useState<{ chat: Chat; select: Selection; run?: string; rows: Selected[] }>();
  const local = chat?.loaded?.local && (!chat.loaded.open || chat.loaded.from > 0);
  const shown = useMemo(() => {
    if (!chat || (select !== "recent" && !run)) return [];
    const from = chat.loaded?.from ?? 0;
    const rows = chat.messages.flatMap((row, index) => {
      if (!row.text?.trim()) return [];
      if (select !== "recent" && (row.runId !== run || (select === "reply" ? row.role !== "assistant" || row.interim : !row.interim))) return [];
      return [{ ...row, at: index + from }];
    });
    return select === "recent" ? rows.slice(-4) : rows;
  }, [chat, select, run]);
  const needed = local && (select === "recent" ? shown.length < 4 : run && (select === "updates" || !chat?.loaded?.open || !shown.length));
  useEffect(() => {
    if (!chat || !needed) {
      setRead(undefined);
      return;
    }
    let current = true;
    void selectRows(chat, select, () => current, run).then(rows => {
      if (current) setRead({ chat, select, run, rows });
    }).catch(() => {});
    return () => { current = false; };
  }, [chat, needed, select, run]);
  return read && read.chat === chat && read.run === run && read.select === select ? read.rows : shown;
}

/** Keep the rows the reader requested only while that chat/fork is on screen.
 * Old edits invalidate their prefix. Ordinary appends leave the reading position alone. */
export function useHistory(preview: Chat, workspace: string, onScreen: boolean) {
  // A view signal may still be queued while the person opens a chat. Only fetch
  // the tail ourselves if the ordinary view patch hasn't arrived in the meantime.
  const [opening, setOpening] = useState<{ preview: Chat; chat: Chat }>();
  useEffect(() => {
    if (!onScreen || !preview.loaded?.local || preview.loaded.open || !preview.loaded.total) return;
    let current = true;
    const timer = setTimeout(() => {
      void pageBefore(preview, preview.loaded!.total).then(page => {
        if (current) setOpening({ preview, chat: { ...preview, messages: page.messages,
          loaded: { ...preview.loaded!, from: page.from, open: true } } });
      }).catch(() => {});
    }, 200);
    return () => { current = false; clearTimeout(timer); };
  }, [preview, onScreen, workspace]);
  const tail = opening?.preview === preview && onScreen ? opening.chat : preview;
  const [prefix, setPrefix] = useState<History & { overlap: Message[] }>();
  const key = JSON.stringify([workspace, tail.id, tail.activeFork, tail.loaded?.revision, tail.loaded?.open, onScreen]);
  const start = tail.loaded?.from ?? 0;
  const valid = prefix?.key === key && prefix.from <= start && prefix.from + prefix.messages.length >= start;
  const chat = useMemo(() => {
    if (!valid || !tail.loaded) return tail;
    const messages = prefix.messages.slice(0, start - prefix.from).concat(tail.messages);
    return { ...tail, messages, loaded: { ...tail.loaded, from: prefix.from } };
  }, [tail, prefix, valid, start]);
  useEffect(() => {
    if (prefix && !valid) setPrefix(undefined);
    // Save the last overlap so appends can't displace a row the reader loaded.
    else if (valid && prefix.overlap !== tail.messages) {
      setPrefix({ ...prefix, messages: chat.messages, overlap: tail.messages });
    }
  }, [prefix, valid, tail.messages, chat.messages]);
  function prepend(page: HistoryPage) {
    // Keep the overlap: if an append shifted the live tail while the request was in flight,
    // the rows displaced from it are still here.
    setPrefix({ key, from: page.from, messages: page.messages.concat(chat.messages), overlap: tail.messages });
  }

  // Opening a clipped preview is handled above. For a complete live page
  // starting halfway through an answer, fetch only its missing prefix.
  // A repeated snapshot must not reissue the same read after a failure.
  const from = chat.loaded?.from ?? 0;
  const answer = onScreen && from > (chat.canvasClear?.before ?? 0) && (!chat.loaded?.local || chat.loaded.open) ? earlierAnswer(chat.messages, from) : undefined;
  const request = answer && JSON.stringify([key, from, answer]);
  const [failed, setFailed] = useState<string>();
  useEffect(() => {
    if (!request) return;
    let current = true;
    const missing = () => { if (current) setFailed(request); };
    void previousPart(chat, from, chat.messages.at(-1)!).then(page => {
      if (current) prepend(page);
    }).catch(missing);
    return () => { current = false; };
  }, [request]);
  const earlier = onScreen && tail.loaded?.local && tail.loaded.open && from > 0 && (!request || failed === request);
  return { chat, earlier, prepend };
}

/** An old message on the rail needs its label, not every card and attachment.
 * Read one page at a time only after a scroll gesture or explicit Find. */
export function useTranscriptIndex(chat: Chat, mode?: "rail" | "find") {
  const [index, setIndex] = useState<History>();
  const key = JSON.stringify([chat.id, chat.activeFork, chat.loaded?.revision, mode]);
  const from = chat.loaded?.from ?? 0;
  const local = chat.loaded?.local && chat.loaded.open;
  const ready = index?.key === key && index.messages.length >= from;
  useEffect(() => {
    if (!mode || !local || !from) {
      setIndex(undefined);
      return;
    }
    if (ready) return;
    let current = true;
    void (async () => {
      const pages: Message[][] = [];
      let cursor = from;
      while (current && cursor) {
        const page = await pageBefore(chat, cursor, mode);
        cursor = page.from;
        pages.push(page.messages);
      }
      if (current) setIndex({ key, from: 0, messages: pages.reverse().flat() });
    })().catch(() => {});
    return () => { current = false; };
  }, [mode, key, ready, local, from, chat]);
  return useMemo(() => {
    if (!mode || !local) return;
    if (!from) return chat.messages;
    if (ready) return index.messages.slice(0, from).concat(chat.messages);
  }, [mode, local, from, ready, index, chat.messages]);
}

/** The host's summaries retain the full cost/route data. Only open activity needs step bodies. */
export function useRunDetails(rows: readonly Run[], ids: ReadonlySet<string>, chat: string, fork?: string) {
  const [details, setDetails] = useState<Map<Run, Run>>(() => new Map());
  const wanted = useMemo(() => rows.filter(row => row.windowDetail && ids.has(row.id)), [rows, ids]);
  useEffect(() => {
    const missing = wanted.filter(row => !details.has(row));
    if (!missing.length) {
      if (details.size !== wanted.length) setDetails(new Map(wanted.map(row => [row, details.get(row)!])));
      return;
    }
    let current = true;
    void (async () => {
      const next = new Map<Run, Run>();
      for (const row of wanted) if (details.has(row)) next.set(row, details.get(row)!);
      for (let i = 0; current && i < missing.length; i += 60) {
        const group = missing.slice(i, i + 60);
        const page = await window.botkins.artifactMessagePage(chat, 0, { runs: group.map(row => row.id), fork });
        for (const row of group) {
          const full = page.runs.find(run => run.id === row.id && run.chatId === row.chatId);
          next.set(row, full ?? row);
        }
      }
      if (current) setDetails(next);
    })().catch(() => {}); // A closed chat or a changed fork no longer grants this view.
    return () => { current = false; };
  }, [wanted, details, chat, fork]);
  return useMemo(() => details.size ? rows.map(row => details.get(row) ?? row) : rows, [rows, details]);
}

export function useRunDetail(row?: Run) {
  const rows = useMemo(() => row ? [row] : [], [row]);
  const ids = useMemo(() => new Set(rows.map(item => item.id)), [rows]);
  return useRunDetails(rows, ids, row?.chatId ?? "")[0] as Run | undefined;
}
