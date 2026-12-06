// Find in chat on the phone (the desktop app's ⌘F, desktop/src/ChatFind.tsx): which rows of the
// transcript hold the words, and which of them is shown. Plain logic, so tests/chat-find.test.ts
// runs it; the bar is ChatFindBar.tsx and the list scrolls in ChatScreen.tsx.
import { create } from "zustand";

/** The rows find reads: a message, or text a bot wrote before it moved on. */
export type FindRow = { key: string; kind: string; message?: { role: string; text: string }; text?: string };

const fold = (text: string) => text.toLocaleLowerCase().normalize("NFKD").replace(/\p{M}/gu, "");

/**
 * The keys of the rows that hold `query`, ignoring case and accents, newest first (the list's own
 * order: it is inverted). Commands are left out, as on the computer.
 */
export function findMatches(rows: readonly FindRow[], query: string): string[] {
  const needle = fold(query.trim());
  if (!needle) return [];
  const out: string[] = [];
  for (const row of rows) {
    const text = row.kind === "message" ? (row.message?.role === "command" ? "" : row.message?.text) : row.kind === "text" ? row.text : "";
    if (text && fold(text).includes(needle)) out.push(row.key);
  }
  return out;
}

/** The next match going up the chat (older, `dir` 1) or down (newer, -1), wrapping round. */
export function stepMatch(count: number, at: number, dir: 1 | -1): number {
  if (count <= 0) return 0;
  return (((at + dir) % count) + count) % count;
}

/** The match shown once the list of matches changes: the same place while it is still there, else the last one; 0 with none. */
export function clampMatch(count: number, at: number): number {
  return count <= 0 ? 0 : Math.max(0, Math.min(at, count - 1));
}

/**
 * Whether the list moves to `key`, given the match it showed last (`shown`), and what to remember.
 * The same match again doesn't move it (a streaming reply changes rows, not the match). No match
 * (find closed, the words cleared, nothing found) forgets the last, so finding it again moves again.
 */
export function followMatch(shown: string | undefined, key: string | undefined): { move: boolean; shown: string | undefined } {
  if (!key) return { move: false, shown: undefined };
  return { move: shown !== key, shown: key };
}

/** "3 of 12", "No matches", or nothing before a word is typed. */
export function findLabel(count: number, at: number, query: string): string {
  if (!query.trim()) return "";
  return count ? Math.min(at, count - 1) + 1 + " of " + count : "No matches";
}

/** The find bar's state: one chat at a time. Named like a hook for the React Compiler (AGENTS.md). */
export const useChatFind = create<{ chatId: string | null; query: string; at: number; count: number }>(() => ({ chatId: null, query: "", at: 0, count: 0 }));

export const openChatFind = (chatId: string) => useChatFind.setState({ chatId, query: "", at: 0, count: 0 });
export const closeChatFind = () => useChatFind.setState({ chatId: null, query: "", at: 0, count: 0 });
