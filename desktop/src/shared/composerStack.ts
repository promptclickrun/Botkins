// The one calm slot over the message box. A bot's request, a side answer, queued messages and the
// helpers out working used to stack as three or four banners; now they share one card, and only one
// of them is open at a time: the request when there is one (it waits on the person), else the side
// answer, else the queue. The rest stay as one short line each in the card's foot. Platform-neutral:
// the phone re-exports it (features/chat/composerStack.ts); test/composer-stack.test.mjs runs it.

export type StackPart = "request" | "side" | "queue" | "workers";

export type StackInput = {
  /** Requests waiting in this chat. */
  requests: number;
  /** A side answer (/btw) is shown. */
  side: boolean;
  /** Messages waiting to be sent. */
  queued: number;
  /** Helpers still out working for this chat. */
  workers: number;
  /** The part the person opened from the card's foot, if any. */
  picked?: StackPart;
};

export type Stack = {
  /** The part drawn whole, or null with nothing to show. */
  open: StackPart | null;
  /** The other parts, as one line each in the foot, in this order. */
  folded: StackPart[];
};

const ORDER: StackPart[] = ["request", "side", "queue", "workers"];

const present = (input: StackInput, part: StackPart) =>
  part === "request" ? input.requests > 0 : part === "side" ? input.side : part === "queue" ? input.queued > 0 : input.workers > 0;

/** What the slot shows. A request always comes first: an answer is owed. Workers never open (their row is one line already). */
export function composerStack(input: StackInput): Stack {
  const here = ORDER.filter((part) => present(input, part));
  if (!here.length) return { open: null, folded: [] };
  const openable: StackPart[] = here.filter((part) => part !== "workers");
  const open = input.requests > 0 ? "request" : input.picked && openable.includes(input.picked) ? input.picked : (openable[0] ?? null);
  return { open, folded: here.filter((part) => part !== open) };
}

/** A folded part's line: "2 queued", "1 more request", "Side answer", "3 out working". */
export function stackLine(part: StackPart, input: StackInput, open: StackPart | null): string {
  if (part === "request") {
    const n = open === "request" ? input.requests - 1 : input.requests;
    return n === 1 ? (open === "request" ? "1 more request" : "1 request") : n + (open === "request" ? " more requests" : " requests");
  }
  if (part === "side") return "Side answer";
  if (part === "queue") return input.queued + " queued";
  return input.workers + " out working";
}

/**
 * ArrowUp in an empty message box (desktop): it moves focus to the request's first button, so an
 * approval is answered from the keyboard. Only with an empty box, no menu open and a request shown.
 */
export const focusRequestOnArrowUp = (input: { key: string; empty: boolean; menuOpen: boolean; request: boolean; modifiers: boolean }) =>
  input.key === "ArrowUp" && input.empty && !input.menuOpen && input.request && !input.modifiers;
