import { useLayoutEffect, useMemo, useRef, useState, type TextareaHTMLAttributes, type RefObject } from "react";
import { Link2, Code2, SquareCode, Undo2, Redo2, List, ListOrdered, Quote, FileCode2 } from "lucide-react";
import { actions, activeFormats, atomicEdit, carryFormat, format, History, project, type Action, type Carry, type DraftRange, type Format } from "./shared/authoring";
import "./authoring.css";

const symbols = {
  link: Link2,
  code: Code2,
  fence: SquareCode,
  undo: Undo2,
  redo: Redo2,
  bullet: List,
  number: ListOrdered,
  quote: Quote,
  source: FileCode2,
};
const shortcuts: Record<string, Action> = { b: "bold", i: "italic", k: "link", "`": "code", z: "undo" };
const shifted: Record<string, Action> = { s: "strike", m: "source", z: "redo" };
export type MessageInput = Pick<HTMLTextAreaElement, "selectionStart" | "selectionEnd" | "setSelectionRange" | "focus" | "value" | "getClientRects">;

type Props = Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, "onChange" | "value"> & {
  value: string;
  tokens?: string[];
  input?: RefObject<MessageInput | null>;
  change: (text: string, caret: number) => void;
  caret?: (position: number) => void;
};

// The browser still does layout, hit testing, selection, dictation and IME in
// one textarea. The ink beneath it uses the same glyph metrics and scroll.
export function MarkdownField({ value, change, input, tokens = [], caret, ...props }: Props) {
  const field = useRef<HTMLTextAreaElement>(null);
  const ink = useRef<HTMLDivElement>(null);
  const [raw, setRaw] = useState(false);
  const [open, setOpen] = useState(false);
  const [composition, setComposition] = useState<string | null>(null);
  const history = useRef(new History());
  const pending = useRef<DraftRange | null>(null);
  const previous = useRef(value);
  const insertion = useRef<number | undefined>(undefined);
  const carry = useRef<Carry | undefined>(undefined);
  const [on, setOn] = useState("");
  const view = useMemo(() => project(value, raw, tokens), [value, raw, tokens]);
  const tagged = view.spans.some(s => s.kind === "mention");
  const styled = !!view.parts.length && composition === null;
  function selection() {
    const el = field.current;
    if (!el) return { text: value, start: value.length, end: value.length };
    const point = insertion.current;
    if (point !== undefined && el.selectionStart === el.selectionEnd && view.toView(point) === el.selectionStart)
      return { text: value, start: point, end: point };
    return {
      text: value,
      start: view.toSource(el.selectionStart),
      end: view.toSource(el.selectionEnd, el.selectionEnd !== el.selectionStart),
    };
  }
  function select(start: number, end: number) {
    insertion.current = start === end ? start : undefined;
    field.current?.setSelectionRange(view.toView(start), view.toView(end));
  }
  // The tools show what the next character gets. Only worked out while they are open.
  function showActive() {
    setOn(open && !raw ? activeFormats(selection(), carry.current, tokens).join(" ") : "");
  }
  function sync() {
    if (ink.current && field.current) {
      ink.current.scrollTop = field.current.scrollTop;
      ink.current.style.width = field.current.clientWidth + "px";
    }
  }
  useLayoutEffect(() => {
    if (input)
      input.current = {
        focus: () => field.current?.focus(),
        getClientRects: () => field.current!.getClientRects(),
        value,
        get selectionStart() {
          return selection().start;
        },
        get selectionEnd() {
          return selection().end;
        },
        setSelectionRange: select,
      };
    const range = pending.current;
    if (range?.text === value) select(range.start, range.end);
    else if (previous.current !== value) insertion.current = undefined;
    if (!range && previous.current && !value) {
      history.current = new History();
      setOpen(false);
    }
    previous.current = value;
    pending.current = null;
    showActive();
    sync();
    return () => {
      if (input) input.current = null;
    };
  });
  useLayoutEffect(() => {
    const observer = new ResizeObserver(sync);
    if (field.current) observer.observe(field.current);
    return () => observer.disconnect();
  }, []);

  const before = useRef<DraftRange | null>(null);
  function commit(next: DraftRange, prior?: DraftRange) {
    if (props.maxLength && next.text.length > props.maxLength) return;
    if (prior && prior.text !== next.text) history.current.record(prior);
    pending.current = next;
    change(next.text, next.end);
  }
  function typed(el: HTMLTextAreaElement) {
    const prior = before.current ?? { text: value, start: value.length, end: value.length };
    before.current = null;
    const edit = view.edit(el.value, el.selectionStart, insertion.current);
    const whole = atomicEdit(prior, edit.text, tokens);
    const typing = whole || raw ? { next: whole ?? edit } : carryFormat(prior, edit, carry.current, tokens);
    carry.current = typing.carry;
    commit(typing.next, prior);
  }
  function run(action: Action) {
    const current = selection();
    field.current?.focus();
    if (action === "source") {
      pending.current = current;
      setRaw((v) => !v);
      return;
    }
    if (action === "undo" || action === "redo") {
      const item = history.current[action](current);
      if (item) commit(item);
      return;
    }
    const carried = carry.current;
    carry.current = undefined;
    // Turned off after a space: what comes next is plain. Nothing in the text changes.
    if (carried && activeFormats(current, carried, tokens).includes(action as Format)) return showActive();
    const next = format(current, action, tokens);
    if (next.text === value) {
      select(next.start, next.end);
      return showActive();
    }
    if (action === "link" && next.text.length > value.length) setRaw(true);
    commit(next, current);
  }
  return (
    <div className="authoring">
      {open && (
        <div className="author-tools" role="group" aria-label="Formatting">
          {actions.map(([action, glyph, label]) => {
            const Icon = action in symbols ? symbols[action as keyof typeof symbols] : null;
            return (
              <button
                key={action}
                type="button"
                className={"fmt-" + action}
                aria-label={label}
                title={label}
                aria-pressed={action === "source" ? raw : on.split(" ").includes(action) || undefined}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => run(action)}
              >
                {Icon ? <Icon size={15} aria-hidden /> : glyph}
              </button>
            );
          })}
        </div>
      )}
      <div className={"author-field" + (styled ? " has-format" : "") + (styled && tagged ? " has-inline-tags" : "")}>
        {styled && (
          <div aria-hidden ref={ink} className="author-ink composer-highlights">
            {view.parts.map((part, i) => (
              part.style.includes("author-mention") ? (
                <mark key={i} className="prompt-tag"><span>{part.text[0]}</span>{part.text.slice(1)}</mark>
              ) : (
                <span key={i} className={part.style}>
                  {tagged ? part.text.split(/([/@#])/).map((piece, j) => j % 2 ? <span key={j} className="plain-sigil">{piece}</span> : piece) : part.text}
                </span>
              )
            ))}
            {"\u200b"}
          </div>
        )}
        <textarea
          {...props}
          value={composition ?? view.text}
          ref={field}
          onScroll={sync}
          onPointerDown={() => {
            insertion.current = carry.current = undefined;
          }}
          onBeforeInput={() => {
            if (composition === null) before.current = selection();
          }}
          onCompositionStart={(e) => {
            before.current = selection();
            setComposition(e.currentTarget.value);
          }}
          onCompositionEnd={(e) => {
            setComposition(null);
            typed(e.currentTarget);
          }}
          onChange={(e) => {
            if (composition !== null) setComposition(e.target.value);
            else typed(e.target);
          }}
          onSelect={() => {
            caret?.(selection().start);
            showActive();
          }}
          onKeyDown={(e) => {
            if (/^(Arrow|Home|End|Page)/.test(e.key)) insertion.current = carry.current = undefined;
            if (e.nativeEvent.isComposing || composition !== null) return;
            before.current = selection();
            const action = (e.ctrlKey || e.metaKey) && !e.altKey && (e.shiftKey ? shifted : shortcuts)[e.key.toLowerCase()];
            if (action) {
              e.preventDefault();
              e.stopPropagation();
              run(action);
              return;
            }
            if (open && e.key === "Escape") {
              e.preventDefault();
              setOpen(false);
              return;
            }
            props.onKeyDown?.(e);
          }}
        />
      </div>
      <button
        type="button"
        className="format-toggle"
        title="Format message"
        aria-label="Format message"
        aria-expanded={open}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => {
          setOpen(!open);
          field.current?.focus();
        }}
      >
        {raw ? "M↓" : "Aa"}
      </button>
    </div>
  );
}
