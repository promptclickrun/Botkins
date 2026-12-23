import { createContext, useCallback, useContext, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Switch } from "glisse";
import { ChevronRight } from "lucide-react";
import type { State } from "./types";
import "./settings.css";

/** Whether the owner can change per-connector Background Sync on the active host. */
export const canSetBackgroundSync = (state: State) =>
  !(state.team && "me" in state.team) &&
  (!state.remote?.using || (!state.remote.using.member && !!state.remote.using.capabilities?.includes("background-sync-v1")));

/** A main-process error as a sentence: drops Electron's "Error invoking remote method …" prefix. */
export function errorText(e: unknown) {
  return String(e instanceof Error ? e.message : e).replace(/^Error: (Error invoking remote method '[^']+': )?(Error: )?/, "").replace(/^Error invoking remote method '[^']+': (Error: )?/, "");
}

/**
 * A sheet over Settings, drawn like Create a bot: a title, a form and a sticky footer of buttons.
 * Escape closes only the sheet, not the Settings window under it.
 */
export function Sheet({
  title,
  close,
  submit,
  footer,
  wide,
  children,
}: {
  title: string;
  close: () => void;
  submit: () => void;
  footer: ReactNode;
  wide?: boolean;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    ref.current?.showModal();
  }, []);
  return createPortal(
    <dialog
      ref={ref}
      className={"bot-sheet int-sheet" + (wide ? " wide" : "")}
      aria-label={title}
      onCancel={(e) => {
        e.preventDefault();
        e.stopPropagation();
        close();
      }}
    >
      <div className="sectionhead">
        <h2>{title}</h2>
      </div>
      <form
        className="botform"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        {children}
        <footer className="botform-foot">{footer}</footer>
      </form>
    </dialog>,
    document.body,
  );
}

/** A titled card of settings rows separated by hairlines, like a grouped list in System Settings. */
export function Group({
  title,
  aside,
  footer,
  children,
  actions,
}: {
  title?: string;
  aside?: ReactNode;
  /** Help text under the card. */
  footer?: ReactNode;
  /** Buttons along the bottom edge of the card, right-aligned. */
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="set-group">
      {title && (aside ? <div className="set-group-heading"><h3>{title}</h3>{aside}</div> : <h3>{title}</h3>)}
      <div className="set-card">
        {children}
        {actions && <div className="set-actions">{actions}</div>}
      </div>
      {footer && <p className="set-foot">{footer}</p>}
    </section>
  );
}

/**
 * One row: label and help on the left, the control on the right.
 * `children` receives the control's id and the help text's id so the label and description attach to it.
 * `stacked` puts a wide control (a text area or picker) under the label instead.
 */
export function Row({
  label,
  help,
  stacked,
  children,
}: {
  label: ReactNode;
  help?: ReactNode;
  stacked?: boolean;
  children: (id: string, describedBy?: string) => ReactNode;
}) {
  const id = useId();
  const helpId = help ? id + "-help" : undefined;
  return (
    <div className={"set-row" + (stacked ? " stacked" : "")}>
      <div className="set-label">
        <label htmlFor={id}>{label}</label>
        {help && <small id={helpId}>{help}</small>}
      </div>
      <div className="set-control">{children(id, helpId)}</div>
    </div>
  );
}

/** A row whose right side is plain text, such as a version number or a size. */
export function ValueRow({ label, value, help }: { label: ReactNode; value: ReactNode; help?: ReactNode }) {
  return (
    <div className="set-row">
      <div className="set-label">
        <span className="set-name">{label}</span>
        {help && <small>{help}</small>}
      </div>
      <div className="set-control set-value">{value}</div>
    </div>
  );
}

/** An on/off switch row. The whole label names the switch, so tests and VoiceOver read "Replies", etc. */
export function SwitchRow({
  label,
  help,
  checked,
  disabled,
  onChange,
}: {
  label: string;
  help?: ReactNode;
  checked: boolean;
  disabled?: boolean;
  onChange: (on: boolean) => void;
}) {
  return (
    <Row label={label} help={help}>
      {(id, describedBy) => (
        <Switch
          id={id}
          aria-describedby={describedBy}
          checked={checked}
          disabled={disabled}
          onCheckedChange={onChange}
        />
      )}
    </Row>
  );
}

/**
 * The settings few people change, one step away at the end of a page. Closed each time the page opens.
 * A page has one at most. Search opens it when it holds the setting that was looked for (`showControl`).
 */
export function More({ label = "More", value, open, children }: { label?: string; /** What the folded setting is now. */ value?: string; /** Starts open, for when something in it is already set. */ open?: boolean; children: ReactNode }) {
  const [start] = useState(!!open);
  const fold = useRef<HTMLDetailsElement>(null);
  const unfold = useCallback(() => { if (fold.current) fold.current.open = true; }, []);
  return (
    <details ref={fold} className="set-more" open={start}>
      <summary><span>{label}</span>{value && <small>{value}</small>}<ChevronRight size={16} aria-hidden="true" /></summary>
      <div className="set-more-body"><Unfold.Provider value={unfold}>{children}</Unfold.Provider></div>
    </details>
  );
}
const Unfold = createContext<() => void>(() => {});
/** Opens the More this is drawn in when something in it goes wrong, so a fold never hides a failure. */
export function useUnfold(problem: unknown) {
  const unfold = useContext(Unfold);
  const failed = !!problem;
  useEffect(() => { if (failed) unfold(); }, [failed, unfold]);
}

/** A list with nothing in it yet: one quiet line, and the way to add the first thing. */
export function EmptyRow({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return <div className="set-row set-empty"><span className="set-label">{children}</span>{action}</div>;
}

/**
 * Brings the setting with this name into view and marks it for a moment, opening any More it is under.
 * A page can still be loading when search opens it, so this looks again for two seconds, then gives up.
 */
export function showControl(pane: () => HTMLElement | null, name: string, tries = 20) {
  const wanted = name.toLowerCase();
  const found = [...(pane()?.querySelectorAll<HTMLElement>("label, legend, h3, summary, button, .set-name, .set-label > span, [aria-label]") ?? [])]
    .find((node) => (node.getAttribute("aria-label") ?? node.textContent)?.trim().toLowerCase() === wanted);
  if (!found) {
    if (tries > 1) window.setTimeout(() => showControl(pane, name, tries - 1), 100);
    return;
  }
  for (let fold = found.closest("details"); fold; fold = fold.parentElement?.closest("details") ?? null) fold.open = true;
  const row = found.closest<HTMLElement>(".set-row, .set-group") ?? found;
  row.scrollIntoView({ block: "center" });
  row.dataset.found = "";
  window.setTimeout(() => delete row.dataset.found, 1600);
}
