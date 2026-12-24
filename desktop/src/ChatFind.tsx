// Find in chat (Cmd/Ctrl+F): a bar over the transcript that marks matches with the CSS Custom
// Highlight API. Ranges point into the rendered messages; their DOM is never changed.
import { useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { ChevronDown, ChevronUp, X } from "lucide-react";

const ALL = "botkins-find";
const ACTIVE = "botkins-find-active";

type HighlightCtor = new (...ranges: Range[]) => unknown;
type Registry = { set(name: string, value: unknown): void; delete(name: string): void };

function registry(): { Highlight: HighlightCtor; highlights: Registry } | null {
  const Highlight = (globalThis as { Highlight?: HighlightCtor }).Highlight;
  const highlights = (globalThis as { CSS?: { highlights?: Registry } }).CSS?.highlights;
  return Highlight && highlights ? { Highlight, highlights } : null;
}

/** Where `query` appears in `text`, ignoring case. Matches don't overlap. */
export function matchOffsets(text: string, query: string): number[] {
  const needle = query.toLocaleLowerCase();
  if (!needle) return [];
  const hay = text.toLocaleLowerCase();
  const out: number[] = [];
  for (let at = hay.indexOf(needle); at !== -1; at = hay.indexOf(needle, at + needle.length)) out.push(at);
  return out;
}

/** Text ranges of every match inside the transcript's messages, in document order. */
function findRanges(root: HTMLElement, query: string): Range[] {
  const ranges: Range[] = [];
  if (!query) return ranges;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement;
      if (!parent || !parent.closest("article")) return NodeFilter.FILTER_REJECT;
      if (parent.closest("script, style, textarea, input, [hidden], [aria-hidden='true']")) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node.nodeValue ?? "";
    for (const at of matchOffsets(text, query)) {
      const range = document.createRange();
      range.setStart(node, at);
      range.setEnd(node, at + query.length);
      ranges.push(range);
    }
  }
  return ranges;
}

export function ChatFind({
  openFind,
  root,
  chatId,
  onScreen,
  onSearching,
  indexed,
  locate,
  reveal,
}: {
  /** The transcript's scroller. */
  root: RefObject<HTMLElement | null>;
  openFind?: RefObject<(() => void) | null>;
  chatId: string;
  onScreen: boolean;
  onSearching?: (active: boolean) => void;
  indexed?: readonly { text: string }[];
  locate?: (index: number) => void;
  /** Called before a match is scrolled to, so the chat stops following the latest message. */
  reveal: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const [ranges, setRanges] = useState<Range[]>([]);
  const input = useRef<HTMLInputElement>(null);
  const supported = registry() !== null;
  const searching = open && !!query;
  useLayoutEffect(() => { onSearching?.(searching); }, [searching, onSearching]);

  function show() {
    setOpen(true);
    requestAnimationFrame(() => {
      input.current?.focus();
      input.current?.select();
    });
  }
  useImperativeHandle(openFind, () => show, []);

  useEffect(() => {
    if (!onScreen) return;
    const keys = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.repeat) return;
      // Cmd/Ctrl+Shift+F belongs to the opened panel's full screen (src/panelOpen.ts).
      if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey || e.key.toLowerCase() !== "f") return;
      // A full-screen panel or another dialog keeps its own keys.
      if (document.querySelector("dialog[open]")) return;
      e.preventDefault();
      show();
    };
    window.addEventListener("keydown", keys);
    return () => window.removeEventListener("keydown", keys);
  }, [onScreen]);

  useEffect(() => {
    setOpen(false);
    setQuery("");
  }, [chatId]);

  // Recount when the query changes and when the transcript does (a reply streams in, a row opens).
  useEffect(() => {
    const el = root.current;
    if (!open || !el || !query) {
      setRanges([]);
      return;
    }
    let frame = 0;
    const recount = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => setRanges(findRanges(el, query)));
    };
    recount();
    const watch = new MutationObserver(recount);
    watch.observe(el, { childList: true, subtree: true, characterData: true });
    return () => {
      cancelAnimationFrame(frame);
      watch.disconnect();
    };
  }, [open, query, root, chatId]);

  useEffect(() => setActive(0), [query]);
  // Messages outside the sliding DOM window have no Range. Keep counts per row so even
  // a single-letter query doesn't allocate a Range (or an object) for every match.
  const matches = useMemo(() => {
    if (!indexed || !query) return;
    let count = 0;
    const rows = indexed.flatMap((message, index) => {
      const length = matchOffsets(message.text ?? "", query).length;
      count += length;
      return length ? [{ index, start: count - length, end: count }] : [];
    });
    return count ? { count, rows } : undefined;
  }, [indexed, query]);
  const count = matches?.count ?? ranges.length;
  const current = count ? Math.min(active, count - 1) : -1;
  const match = matches?.rows.find(row => row.end > current);
  const selected = match ? ranges.filter(range =>
    range.startContainer.parentElement?.closest('[id^="message-"]')?.id === `message-${chatId}-${match.index}`
  )[current - match.start] : ranges[current];

  useLayoutEffect(() => {
    const reg = registry();
    if (!reg) return;
    if (!open || !ranges.length) {
      reg.highlights.delete(ALL);
      reg.highlights.delete(ACTIVE);
      return;
    }
    reg.highlights.set(ALL, new reg.Highlight(...ranges));
    if (selected) reg.highlights.set(ACTIVE, new reg.Highlight(selected));
    return () => {
      reg.highlights.delete(ALL);
      reg.highlights.delete(ACTIVE);
    };
  }, [open, ranges, selected]);

  // Only a move by the person scrolls; a recount while a reply streams leaves the view alone.
  const go = (step: number) => {
    if (!count) return;
    const next = (current + step + count) % count;
    setActive(next);
    if (!matches) scrollTo(ranges[next]);
  };
  const scrollTo = (range: Range) => {
    const scroller = root.current;
    if (!scroller || !range.startContainer.isConnected) return;
    reveal();
    const box = range.getBoundingClientRect();
    const view = scroller.getBoundingClientRect();
    if (box.top >= view.top + 40 && box.bottom <= view.bottom - 40) return;
    scroller.scrollTop += box.top - view.top - scroller.clientHeight / 2 + box.height / 2;
  };
  const shownFirst = useRef("");
  const located = useRef("");
  useEffect(() => {
    if (match && open) {
      const key = JSON.stringify([query, current, match.index]);
      if (selected && shownFirst.current !== key) {
        shownFirst.current = key;
        scrollTo(selected);
      } else if (!selected && located.current !== key && shownFirst.current !== key) {
        located.current = key;
        reveal();
        locate?.(match.index);
      }
      return;
    }
    if (!ranges.length || shownFirst.current === query) return;
    shownFirst.current = query;
    scrollTo(ranges[0]);
  }, [ranges, query, match, selected, current, open, locate]);
  useEffect(() => {
    if (!open) shownFirst.current = located.current = "";
  }, [open]);

  if (!open) return null;
  const close = () => {
    setOpen(false);
    shownFirst.current = "";
  };
  return (
    <div className="chat-find blg-surface" role="search" aria-label="Find in chat">
      <input
        ref={input}
        type="search"
        aria-label="Find in chat"
        placeholder={supported ? "Find in chat" : "Find in chat (not supported here)"}
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            go(e.shiftKey ? -1 : 1);
          } else if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            close();
          }
        }}
      />
      <small className="chat-find-count" aria-live="polite">
        {query ? (count ? `${current + 1}/${count}` : "0/0") : ""}
      </small>
      <button className="icon-btn" aria-label="Previous match" title="Previous (Shift+Enter)" disabled={!count} onClick={() => go(-1)}>
        <ChevronUp size={15} />
      </button>
      <button className="icon-btn" aria-label="Next match" title="Next (Enter)" disabled={!count} onClick={() => go(1)}>
        <ChevronDown size={15} />
      </button>
      <button className="icon-btn" aria-label="Close find" title="Close (Esc)" onClick={close}>
        <X size={15} />
      </button>
    </div>
  );
}
