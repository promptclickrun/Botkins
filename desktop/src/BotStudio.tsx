import { useEffect, useId, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { FaceMarket } from "./FaceMarket";
import { useFaces } from "./downloadedFaces";
import { Plus, Shuffle, Sparkles, Undo2 } from "lucide-react";
import { GenerateAvatar, useSavedAvatars, type AvatarHost } from "./GenerateAvatar";
import { BotAvatar, type AvatarState } from "./Avatar";
import { CUSTOM, EYES, HEADS, PALETTES, TEMPLATES, colorsOf, eyesOf, headName, headOf, paletteName, randomLook, sameLook, type FourColors, type Head } from "./botkins";
import { ColorSliders, parseHex } from "./ColorSliders";
import { PARTS, type Draft, editDraft, partAt, recentColors, settleDrag, startDraft, swatchesFor, undoDraft } from "./shared/botStudio";
import { drawingOf, partsOf } from "./studioHit";
import type { BotLook, LookEyes } from "./types";
import "./botStudio.css";

export { randomLook };

/** States the preview acts out when it is clicked beside its parts, in turn. */
const SHOWS: AvatarState[] = ["like", "thinking", "coding", "love", "browsing", "laugh", "completed"];
const TABS = ["Character", "Eyes", "Colors"] as const;
type Tab = (typeof TABS)[number];

/** A look with these eyes. Oval is the character's own, so it is left out. */
function withEyes(look: BotLook, eyes: LookEyes): BotLook {
  const { eyes: _, ...rest } = look;
  return eyes === "oval" ? rest : { ...rest, eyes };
}
/** A look in a kit palette: its colors go, its eyes stay. */
function inPalette(look: BotLook, palette: string): BotLook {
  const { colors: _, ...rest } = look;
  return { ...rest, palette };
}
const inColors = (look: BotLook, colors: FourColors): BotLook => ({ ...look, palette: CUSTOM, colors });
const inPart = (look: BotLook, part: number, hex: string) => inColors(look, colorsOf(look).map((color, i) => (i === part ? hex : color)) as FourColors);

/** Arrow keys move through a group laid out as a grid; Home and End jump. */
function rove(e: KeyboardEvent<HTMLElement>) {
  const items = [...e.currentTarget.querySelectorAll<HTMLElement>("[role=radio], [role=tab]")];
  const at = items.indexOf(document.activeElement as HTMLElement);
  if (at < 0) return;
  /** The choice nearest below (1) or above (-1). Other cells can share the grid, so rows are measured. */
  const row = (way: 1 | -1) => {
    const beyond = items.filter((item) => (item.offsetTop - items[at].offsetTop) * way > 0);
    const top = beyond.at(way > 0 ? 0 : -1)?.offsetTop;
    const distance = (item: HTMLElement) => Math.abs(item.offsetLeft - items[at].offsetLeft);
    return items.indexOf(beyond.filter((item) => item.offsetTop === top).sort((a, b) => distance(a) - distance(b))[0]);
  };
  const next =
    e.key === "ArrowRight" ? at + 1
    : e.key === "ArrowLeft" ? at - 1
    : e.key === "ArrowDown" ? row(1)
    : e.key === "ArrowUp" ? row(-1)
    : e.key === "Home" ? 0
    : e.key === "End" ? items.length - 1
    : -1;
  if (next < 0 || next >= items.length) return;
  e.preventDefault();
  items[next].focus();
  items[next].click();
}

/** A group where one choice is on, moved through with the arrow keys. `before` and `after` share its grid. */
function Choices<T extends string | number>({ label, className, items, value, onChange, before, after }: { label: string; className: string; items: { id: T; name: string; label?: string; art?: ReactNode }[]; value: T | undefined; onChange: (id: T) => void; before?: ReactNode; after?: ReactNode }) {
  const none = !items.some((item) => item.id === value);
  const framed = !!(before || after);
  const group = (
    <div className={framed ? "bs-group" : className} role="radiogroup" aria-label={label} onKeyDown={rove}>
      {items.map((item, index) => {
        const on = item.id === value;
        return (
          <button key={item.id} type="button" role="radio" aria-checked={on} aria-label={item.label} tabIndex={on || (none && !index) ? 0 : -1} onClick={() => onChange(item.id)}>
            {item.art}
            {item.name && <span>{item.name}</span>}
          </button>
        );
      })}
    </div>
  );
  if (!framed) return group;
  return (
    <div className={className}>
      {before}
      {group}
      {after}
    </div>
  );
}

/** The color code, which takes effect on Enter or when the field is left. */
function ColorCode({ value, onEnter }: { value: string; onEnter: (hex: string) => void }) {
  const [typed, setTyped] = useState<string>();
  const done = () => {
    const hex = typed === undefined ? null : parseHex(typed);
    setTyped(undefined);
    if (hex && hex !== value) onEnter(hex);
  };
  return (
    <input
      className="bs-code"
      aria-label="Color code"
      value={typed ?? value.toUpperCase()}
      spellCheck={false}
      autoComplete="off"
      maxLength={7}
      aria-invalid={typed !== undefined && !parseHex(typed) ? true : undefined}
      onChange={(e) => setTyped(e.target.value)}
      onBlur={done}
      onKeyDown={(e) => {
        if (e.key !== "Enter") return;
        e.preventDefault();
        done();
      }}
    />
  );
}

type Props = {
  value: BotLook;
  save: (look: BotLook) => void;
  /** `left` is what was discarded, for the caller to offer back. */
  cancel: (left?: Draft<BotLook>) => void;
  /** A look discarded earlier, taken back with its undo steps. */
  restored?: Draft<BotLook>;
  /** Disables Save while the caller stores the look. */
  saving?: boolean;
  downloads?: boolean;
  characters?: Head[];
  generator?: AvatarHost;
};

/**
 * Bot Studio: a full page over whatever opened it, with the bot large beside its controls. A click
 * on a part of the bot opens that part's color. It edits a draft; Save hands the look back and
 * Cancel (or Escape) discards it.
 */
export function BotStudio({ value, save, cancel, restored, saving, characters, downloads, generator }: Props) {
  const [draft, setDraft] = useState(() => restored ?? startDraft(value));
  const [generating, setGenerating] = useState(false);
  const ref = useRef<HTMLDialogElement>(null);
  const escape = useRef<(() => void) | null>(null);
  const id = useId();
  useEffect(() => {
    const d = ref.current;
    d?.showModal();
    return () => d?.close();
  }, []);
  const drawing = generating && !!generator;
  const leave = () => cancel(draft.past.length && !sameLook(draft.look, value) ? draft : undefined);
  const undo = () => setDraft(undoDraft);
  return createPortal(
    <dialog
      ref={ref}
      className="bot-studio"
      aria-labelledby={id}
      onCancel={(e) => {
        // Escape closes only the studio, never the sheet under it.
        e.preventDefault();
        e.stopPropagation();
        if (drawing) escape.current?.();
        else leave();
      }}
      onKeyDown={(e) => {
        // A text field keeps its own undo.
        if (e.key.toLowerCase() !== "z" || !(e.metaKey || e.ctrlKey) || e.shiftKey || drawing) return;
        if ((e.target as Element).matches("input:not([type=range]), textarea")) return;
        e.preventDefault();
        undo();
      }}
    >
      <header className="bs-top">
        <button type="button" className="set-button" onClick={leave}>
          Cancel
        </button>
        <button type="button" className="set-button bs-undo" aria-label="Undo" title="Undo" disabled={!draft.past.length || drawing} onClick={undo}>
          <Undo2 size={18} />
        </button>
        <h2 id={id} className="visually-hidden">Bot Studio</h2>
        <button type="button" className="set-button primary" disabled={saving || drawing} onClick={() => save(draft.look)}>
          {saving ? "Saving…" : "Save"}
        </button>
      </header>
      <Studio key={generator?.id} draft={draft} setDraft={setDraft} characters={characters} downloads={downloads} generator={generator} generating={drawing} setGenerating={setGenerating} escape={escape} />
    </dialog>,
    document.body,
  );
}

function Studio({ draft, setDraft, characters: bundled = HEADS, downloads = true, generator, generating, setGenerating, escape }: {
  draft: Draft<BotLook>;
  setDraft: (next: (from: Draft<BotLook>) => Draft<BotLook>) => void;
  downloads?: boolean;
  characters?: Head[];
  generator?: AvatarHost;
  generating: boolean;
  setGenerating: (on: boolean) => void;
  escape: RefObject<(() => void) | null>;
}) {
  const value = draft.look;
  const installed = useFaces();
  const library = useSavedAvatars(generator?.id);
  const characters = downloads ? [...bundled, ...[...installed.values()].filter((face) => !face.generated)] : bundled;
  const [tab, setTab] = useState<Tab>("Colors");
  const [part, setPart] = useState(-1);
  const [recent, setRecent] = useState<string[]>([]);
  const [market, setMarket] = useState(false);
  const [stage, setStage] = useState<HTMLDivElement | null>(null);
  const [show, setShow] = useState<{ state: AvatarState; n: number }>({ state: "idle", n: 0 });
  const [bounce, setBounce] = useState(0);
  // A reaction plays, then the preview goes back to idle.
  useEffect(() => {
    if (show.state === "idle") return;
    const timer = setTimeout(() => setShow((s) => ({ state: "idle", n: s.n })), 2600);
    return () => clearTimeout(timer);
  }, [show]);

  const change = (next: BotLook) => setDraft((from) => editDraft(from, next, sameLook));
  const pick = (next: BotLook) => {
    change(next);
    setBounce((n) => n + 1);
  };
  const dragFrom = useRef<BotLook | null>(null);
  const dragged = useRef("");

  const name = headName(value.head);
  const head = headOf(value.head);
  const has = partsOf(head.source);
  const open = part >= 0 && has[part] ? part : -1;
  const colors = colorsOf(value);
  const template = value.palette === CUSTOM ? TEMPLATES.find((t) => t.colors.every((color, i) => color === colors[i])) : undefined;

  const tap = (e: MouseEvent<HTMLButtonElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    // A key press has no place on the bot.
    const { eyes, alpha } = drawingOf(head.source, installed.get(value.head)?.geometry);
    const found = e.detail ? partAt(((e.clientX - box.left) / box.width) * 256, ((e.clientY - box.top) / box.height) * 256, eyes, alpha) : -1;
    if (found < 0) return setShow((s) => ({ state: SHOWS[s.n % SHOWS.length], n: s.n + 1 }));
    setTab("Colors");
    setPart(found);
    setBounce((n) => n + 1);
  };

  return (
    <div className="bs-body">
      <div className="bs-stage">
        {generating ? (
          <div ref={setStage} className="bs-drawing" />
        ) : (
          <>
            <button type="button" className="bs-preview" aria-label={"Preview: " + name + " in " + paletteName(value.palette) + ". Click a part to color it."} onClick={tap}>
              <span key={bounce} className={bounce ? "bs-bounce" : ""}>
                <BotAvatar key={show.n} look={value} state={show.state} size={320} animated badge />
              </span>
            </button>
            <strong className="look-name">{name}</strong>
            <p className="bs-hint">Click a part of your bot to color it</p>
            <div className="bs-actions">
              {generator && <button type="button" className="set-button" onClick={() => setGenerating(true)}><Sparkles size={16} />Generate avatar</button>}
              <button
                type="button"
                className="set-button"
                onClick={() => {
                  let next = randomLook(characters);
                  while (sameLook(next, value)) next = randomLook(characters);
                  pick(next);
                  setShow((s) => ({ state: "like", n: s.n + 1 }));
                }}
              >
                <Shuffle size={16} />Shuffle
              </button>
            </div>
          </>
        )}
      </div>

      <div className="bs-panel">
        {generating && generator ? (
          <GenerateAvatar key={generator.id} host={generator} look={value} name={name} stage={stage} escape={escape} cancel={() => setGenerating(false)} saved={(entry) => {
            library.add(entry);
            change({ head: entry.id, palette: "original" });
            setGenerating(false);
            setTab("Character");
          }} />
        ) : (
          <>
            <div className="bs-tabs" role="tablist" aria-label="Bot Studio" onKeyDown={rove}>
              {TABS.map((item) => (
                <button key={item} type="button" role="tab" aria-selected={tab === item} tabIndex={tab === item ? 0 : -1} onClick={() => setTab(item)}>
                  {item}
                </button>
              ))}
            </div>
            <div className="bs-scroll" role="tabpanel" aria-label={tab}>
              {library.error && <p role="alert">{library.error}</p>}
              {tab === "Character" && (
                <>
                  <Choices
                    label="Character"
                    className="bs-tiles"
                    value={value.head}
                    before={generator && (
                      <button type="button" aria-label="Generate a character" onClick={() => setGenerating(true)}>
                        <i className="bs-round" aria-hidden="true"><Sparkles size={22} /></i>
                        <span>Generate</span>
                      </button>
                    )}
                    after={(
                      <button type="button" aria-label="Get more characters" aria-expanded={market} onClick={() => setMarket(!market)}>
                        <i className="bs-round" aria-hidden="true"><Plus size={24} /></i>
                        <span>Get more</span>
                      </button>
                    )}
                    items={[
                      ...library.rows.map((row) => ({ id: row.id, name: row.name, art: <BotAvatar look={{ head: row.id, palette: "original" }} size={64} badge={false} /> })),
                      ...characters.map((item) => ({ id: item.id, name: item.name, art: <BotAvatar look={{ ...value, head: item.id }} size={64} badge={false} /> })),
                    ]}
                    onChange={(id) => pick(library.rows.some((row) => row.id === id) ? { head: id, palette: "original" } : { ...value, head: id })}
                  />
                  {market && <FaceMarket supported={downloads} select={(id) => change({ ...value, head: id })} />}
                </>
              )}
              {tab === "Eyes" && (
                <Choices
                  label="Eyes"
                  className="bs-tiles"
                  value={eyesOf(value)}
                  items={EYES.map((eyes) => ({ id: eyes.id, name: eyes.name, art: <BotAvatar look={withEyes(value, eyes.id)} size={72} badge={false} /> }))}
                  onChange={(eyes) => pick(withEyes(value, eyes))}
                />
              )}
              {tab === "Colors" && (
                <>
                  <Choices
                    label="Part to color"
                    className="bs-parts"
                    value={open}
                    items={[{ id: -1, name: "Sets" }, ...PARTS.map((item, index) => ({ id: index, name: item, label: item + " color, " + colors[index], art: <i style={{ background: colors[index] }} aria-hidden="true" /> })).filter((item) => has[item.id])]}
                    onChange={setPart}
                  />
                  {open < 0 ? (
                    <Choices
                      label="Palette"
                      className="bs-tiles"
                      value={template?.id ?? (value.palette === CUSTOM ? undefined : value.palette)}
                      items={[
                        ...PALETTES.map((palette) => ({ id: palette.id, name: palette.name, art: <BotAvatar look={inPalette(value, palette.id)} size={60} badge={false} /> })),
                        ...TEMPLATES.map((t) => ({ id: t.id, name: t.name, art: <BotAvatar look={inColors(value, [...t.colors])} size={60} badge={false} /> })),
                      ]}
                      onChange={(id) => {
                        const set = TEMPLATES.find((t) => t.id === id);
                        pick(set ? inColors(value, [...set.colors]) : inPalette(value, id));
                      }}
                    />
                  ) : (
                    <>
                      <Choices
                        label={PARTS[open] + " swatches"}
                        className="bs-swatches"
                        value={colors[open]}
                        items={swatchesFor(open, recent).map((hex) => ({ id: hex, name: "", label: PARTS[open] + " color " + hex.slice(1).toUpperCase(), art: <i style={{ background: hex }} aria-hidden="true" /> }))}
                        onChange={(hex) => {
                          setRecent((list) => recentColors(list, hex));
                          pick(inPart(value, open, hex));
                        }}
                        after={<ColorCode key={open} value={colors[open]} onEnter={(hex) => {
                          setRecent((list) => recentColors(list, hex));
                          pick(inPart(value, open, hex));
                        }} />}
                      />
                      <ColorSliders
                        key={"sliders" + open}
                        label={PARTS[open]}
                        value={colors[open]}
                        onStart={() => {
                          dragFrom.current ??= value;
                        }}
                        onChange={(hex) => {
                          dragged.current = hex;
                          setDraft((from) => ({ ...from, look: inPart(from.look, open, hex) }));
                        }}
                        onEnd={() => {
                          const start = dragFrom.current;
                          dragFrom.current = null;
                          const hex = dragged.current;
                          dragged.current = "";
                          if (!start || !hex) return;
                          setDraft((from) => settleDrag(from, start, sameLook));
                          setRecent((list) => recentColors(list, hex));
                        }}
                      />
                    </>
                  )}
                </>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}

/** What a caller shows after Cancel threw changes away, to take them back. */
export function StudioLeft({ undo }: { undo: () => void }) {
  return (
    <p className="bs-left" role="status">
      Changes discarded
      <button type="button" className="set-button" onClick={undo}>
        Undo
      </button>
    </p>
  );
}
