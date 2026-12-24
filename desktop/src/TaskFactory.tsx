// Factory polish ("task-factory-v1") in the window: the Filter button over Tasks with the saved filters, the conditions
// and the Board's grouping in it, and the project Board card's throughput, cycle time and stuck tasks. The rules are in
// ./shared/taskFactory.ts (the phone shows the same).
import { useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, Check, Filter, Pencil, Trash2, X } from "lucide-react";
import {
  allFilters,
  describeFilter,
  factoryStats,
  presetActive,
  scopeOf,
  withPreset,
  shortSpan,
  stuckLabel,
  SWIMLANE_MODES,
  throughputLabel,
  type FactoryTask,
  type FilterActor,
  type SavedTaskFilter,
  type SwimlaneMode,
  type TaskFilter,
} from "./shared/taskFactory";

type Named = { id: string; name: string };
const PRIORITY_CHOICES = ["urgent", "high", "normal", "low"] as const;
const LANE_CHOICES = [
  { id: "later", label: "Later" },
  { id: "ready", label: "Ready" },
  { id: "working", label: "Working" },
  { id: "review", label: "Review" },
  { id: "blocked", label: "Blocked" },
  { id: "done", label: "Done" },
];


/**
 * The Filter button and what it opens: the saved filters (All, the built-in presets, the person's own), the conditions,
 * and on the Board how its cards are grouped. The button says what is on, with an x that clears it.
 * `value` is the filter in force (project and epic included); `apply` sets it.
 */
export function TaskFilterMenu({
  saved,
  value,
  apply,
  save,
  bots,
  people,
  stages,
  projectName,
  epicTitle,
  group,
}: {
  saved: SavedTaskFilter[] | undefined;
  value: TaskFilter;
  apply: (filter: TaskFilter) => void;
  save: (next: SavedTaskFilter[]) => Promise<void>;
  bots: Named[];
  people: Named[];
  /** The stages of the pipeline in view, offered beside the lanes. */
  stages: Named[];
  projectName: (id: string) => string;
  epicTitle: (id: string) => string;
  /** The Board's rows; left out where there is no board. */
  group?: { value: SwimlaneMode; pick: (m: SwimlaneMode) => void };
}) {
  const presets = allFilters(saved);
  const own = presets.filter((f) => !f.builtin);
  const [open, setOpen] = useState(false);
  const [naming, setNaming] = useState<{ id?: string; name: string } | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const box = useRef<HTMLSpanElement>(null);
  const active = presets.find((f) => presetActive(value, f.filter));
  const scope = scopeOf(value);
  const count = ["assignee", "reviewer", "stages", "priorities", "stuck", "blocked"].filter((k) => value[k as keyof TaskFilter] !== undefined).length;
  const close = () => {
    setOpen(false);
    setNaming(null);
    setRemoving(null);
  };
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => box.current && !box.current.contains(e.target as Node) && close();
    const key = (e: KeyboardEvent) => e.key === "Escape" && close();
    document.addEventListener("mousedown", away);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("mousedown", away);
      document.removeEventListener("keydown", key);
    };
  }, [open]);
  const actorName = (a: FilterActor) => {
    const [kind, ...rest] = a.split(":");
    const id = rest.join(":");
    return (kind === "bot" ? bots : people).find((x) => x.id === id)?.name ?? id;
  };
  const run = async (next: SavedTaskFilter[]) => {
    setBusy(true);
    try {
      await save(next);
    } finally {
      setBusy(false);
    }
  };
  const commitName = async () => {
    if (!naming) return;
    const name = naming.name.replace(/\s+/g, " ").trim();
    if (!name) return setNaming(null);
    if (naming.id) await run(own.map((f) => (f.id === naming.id ? { ...f, name } : f)));
    else {
      const same = own.find((f) => f.name.toLowerCase() === name.toLowerCase());
      const entry = { id: same?.id ?? "tf_" + Date.now().toString(36) + Math.floor(Math.random() * 1e6).toString(36), name, filter: value };
      await run(same ? own.map((f) => (f.id === same.id ? entry : f)) : [...own, entry]);
    }
    setNaming(null);
  };
  const set = (patch: Partial<TaskFilter>) => {
    const next = { ...value, ...patch };
    for (const [k, v] of Object.entries(next)) if (v === undefined || v === false || (Array.isArray(v) && !v.length) || v === "") delete next[k as keyof TaskFilter];
    apply(next);
  };
  const toggle = <K extends "stages" | "priorities">(key: K, item: string) => {
    const list = (value[key] ?? []) as string[];
    set({ [key]: list.includes(item) ? list.filter((x) => x !== item) : [...list, item] } as Partial<TaskFilter>);
  };
  const actorSelect = (label: string, key: "assignee" | "reviewer") => (
    <label className="task-filter-field">
      <span>{label}</span>
      <select value={value[key] ?? ""} onChange={(e) => set({ [key]: (e.target.value || undefined) as FilterActor | undefined })}>
        <option value="">Anyone</option>
        <option value="me">Me</option>
        <option value="none">{key === "assignee" ? "Unassigned" : "No reviewer"}</option>
        <optgroup label="People">
          {people.map((p) => (
            <option key={p.id} value={"person:" + p.id}>{p.name}</option>
          ))}
        </optgroup>
        <optgroup label="Bots">
          {bots.map((b) => (
            <option key={b.id} value={"bot:" + b.id}>{b.name}</option>
          ))}
        </optgroup>
      </select>
    </label>
  );
  return (
    <span className="task-filter-popover-wrap" ref={box}>
      <button type="button" className={"task-filter-pill" + (count ? " active" : "")} aria-label={active && count ? "Filter: " + active.name : undefined} aria-expanded={open} aria-haspopup="dialog" onClick={() => (open ? close() : setOpen(true))}>
        <Filter size={13} aria-hidden="true" />
        {active && count ? active.name : "Filter" + (count ? " · " + count : "")}
      </button>
      {count > 0 && (
        <button type="button" className="task-saved-act" aria-label="Clear filter" title="Clear filter" onClick={() => apply(scope)}>
          <X size={13} aria-hidden="true" />
        </button>
      )}
      {open && (
        <div className="task-filter-popover" role="dialog" aria-label="Filter tasks">
          <div className="task-saved-filters" role="group" aria-label="Saved filters">
            <button type="button" className="task-saved-pick" aria-pressed={!count} onClick={() => apply(scope)}>
              <span>All</span>
              {!count && <Check size={14} aria-hidden="true" />}
            </button>
            {presets.map((f) => {
              const on = active?.id === f.id;
              if (naming?.id === f.id)
                return <NameInput key={f.id} value={naming.name} busy={busy} change={(name) => setNaming({ id: f.id, name })} commit={() => void commitName()} cancel={() => setNaming(null)} />;
              if (removing === f.id)
                return (
                  <span key={f.id} className="task-saved-confirm" role="alertdialog" aria-label={"Delete " + f.name + "?"}>
                    <button type="button" className="btn danger small" disabled={busy} onClick={() => void run(own.filter((x) => x.id !== f.id)).then(() => setRemoving(null))}>
                      Delete “{f.name}”
                    </button>
                    <button type="button" className="btn quiet small" onClick={() => setRemoving(null)}>
                      Cancel
                    </button>
                  </span>
                );
              return (
                <span key={f.id} className="task-saved-row">
                  <button type="button" className="task-saved-pick" aria-pressed={on} title={describeFilter(f.filter, { projectName, epicTitle, actorName })} onClick={() => apply(on ? scope : withPreset(value, f.filter))}>
                    <span>{f.name}</span>
                    {on && <Check size={14} aria-hidden="true" />}
                  </button>
                  {!f.builtin && (
                    <>
                      <button type="button" className="task-saved-act" aria-label={"Rename " + f.name} title="Rename" onClick={() => setNaming({ id: f.id, name: f.name })}>
                        <Pencil size={12} aria-hidden="true" />
                      </button>
                      <button type="button" className="task-saved-act" aria-label={"Delete " + f.name} title="Delete" onClick={() => setRemoving(f.id)}>
                        <Trash2 size={12} aria-hidden="true" />
                      </button>
                    </>
                  )}
                </span>
              );
            })}
          </div>
          <div className="task-filter-pair">
            {actorSelect("Assignee", "assignee")}
            {actorSelect("Reviewer", "reviewer")}
          </div>
          <fieldset className="task-filter-field">
            <legend>Stage</legend>
            <div className="task-filter-chips">
              {[...LANE_CHOICES, ...stages.filter((s) => !LANE_CHOICES.some((l) => l.id === s.id)).map((s) => ({ id: s.id, label: s.name }))].map((s) => (
                <button key={s.id} type="button" className={"task-filter-pill small" + (value.stages?.includes(s.id) ? " active" : "")} aria-pressed={!!value.stages?.includes(s.id)} onClick={() => toggle("stages", s.id)}>
                  {s.label}
                </button>
              ))}
            </div>
          </fieldset>
          <fieldset className="task-filter-field">
            <legend>Priority</legend>
            <div className="task-filter-chips">
              {PRIORITY_CHOICES.map((p) => (
                <button key={p} type="button" className={"task-filter-pill small" + (value.priorities?.includes(p) ? " active" : "")} aria-pressed={!!value.priorities?.includes(p)} onClick={() => toggle("priorities", p)}>
                  {p[0].toUpperCase() + p.slice(1)}
                </button>
              ))}
            </div>
          </fieldset>
          <div className="task-filter-checks">
            <label>
              <input type="checkbox" checked={!!value.stuck} onChange={(e) => set({ stuck: e.target.checked || undefined })} /> Stuck
            </label>
            <label>
              <input type="checkbox" checked={!!value.blocked} onChange={(e) => set({ blocked: e.target.checked || undefined })} /> Blocked
            </label>
          </div>
          {group && (
            <label className="task-filter-field">
              <span>Group by</span>
              <select value={group.value} onChange={(e) => group.pick(e.target.value as SwimlaneMode)}>
                {SWIMLANE_MODES.map((m) => (
                  <option key={m.id} value={m.id}>{m.label.replace(/^By (.)/, (_, c: string) => c.toUpperCase())}</option>
                ))}
              </select>
            </label>
          )}
          {count > 0 && (
            <div className="task-filter-foot">
              {naming && !naming.id ? (
                <NameInput value={naming.name} busy={busy} change={(name) => setNaming({ name })} commit={() => void commitName()} cancel={() => setNaming(null)} />
              ) : (
                <>
                  <button type="button" className="btn quiet small" onClick={() => apply(scope)}>
                    Clear
                  </button>
                  {!active && (
                    <button type="button" className="btn soft small" onClick={() => setNaming({ name: "" })}>
                      Save filter
                    </button>
                  )}
                </>
              )}
            </div>
          )}
        </div>
      )}
    </span>
  );
}

function NameInput({ value, busy, change, commit, cancel }: { value: string; busy: boolean; change: (v: string) => void; commit: () => void; cancel: () => void }) {
  return (
    <form
      className="task-saved-name"
      onSubmit={(e) => {
        e.preventDefault();
        commit();
      }}
    >
      <input
        autoFocus
        maxLength={40}
        placeholder="Filter name"
        aria-label="Filter name"
        value={value}
        onChange={(e) => change(e.target.value)}
        onKeyDown={(e) => {
          if (e.key !== "Escape") return;
          // Leaves the name, not the whole menu.
          e.nativeEvent.stopImmediatePropagation();
          cancel();
        }}
      />
      <button type="submit" className="btn primary small" disabled={busy || !value.trim()}>
        Save
      </button>
      <button type="button" className="btn quiet small" aria-label="Cancel" onClick={cancel}>
        <X size={13} aria-hidden="true" />
      </button>
    </form>
  );
}

const SWIMLANE_KEY = "botkins.tasks.swimlanes";
/** How the Board's cards are grouped, kept on this computer's window. */
export function useSwimlanes(): [SwimlaneMode, (m: SwimlaneMode) => void] {
  const [mode, setMode] = useState<SwimlaneMode>(() => {
    try {
      const saved = localStorage.getItem(SWIMLANE_KEY);
      return SWIMLANE_MODES.some((m) => m.id === saved) ? (saved as SwimlaneMode) : "none";
    } catch {
      return "none";
    }
  });
  const pick = (next: SwimlaneMode) => {
    setMode(next);
    try {
      localStorage.setItem(SWIMLANE_KEY, next);
    } catch {
      /* a window with no storage keeps it until it closes */
    }
  };
  return [mode, pick];
}

/**
 * The project Board card's factory line: open and done this week, the median time in each stage, and the
 * tasks that are stuck (each opens; "Show stuck" opens the Board filtered to them).
 */
export function FactorySummary<T extends FactoryTask & { title: string }>({
  tasks,
  stageOrder,
  openTask,
  showStuck,
}: {
  tasks: readonly T[];
  stageOrder: readonly Named[];
  openTask: (task: T) => void;
  showStuck: () => void;
}) {
  const stats = useMemo(() => factoryStats(tasks, { stageOrder }), [tasks, stageOrder]);
  if (!stats.open && !stats.throughput.done && !stats.stages.length) return null;
  const slowest = Math.max(1, ...stats.stages.map((s) => s.medianMs));
  return (
    <div className="pw-factory">
      <p className="pw-text pw-muted">{throughputLabel(stats.throughput)}</p>
      {stats.stages.length > 0 && (
        <ul className="pw-cycle" aria-label="Median time in each stage">
          {stats.stages.map((s) => (
            <li key={s.stageId} title={s.visits + (s.visits === 1 ? " visit" : " visits") + " · average " + shortSpan(s.averageMs)}>
              <span className="pw-cycle-name">{s.name}</span>
              <span className="pw-cycle-bar" aria-hidden="true">
                <span style={{ width: Math.max(6, Math.round((s.medianMs / slowest) * 100)) + "%" }} />
              </span>
              <span className="pw-cycle-time">{shortSpan(s.medianMs)}</span>
            </li>
          ))}
        </ul>
      )}
      {stats.stuck.length > 0 && (
        <div className="pw-stuck">
          <button type="button" className="pw-stuck-head" onClick={showStuck}>
            <AlertTriangle size={13} aria-hidden="true" />
            {stats.stuck.length} stuck
            <span className="pw-stuck-more">Show on Board</span>
          </button>
          <ul>
            {stats.stuck.slice(0, 3).map((s) => (
              <li key={s.task.id}>
                <button type="button" onClick={() => openTask(s.task)}>
                  <span className="pw-stuck-title">{s.task.title}</span>
                  <span className={"pw-stuck-why " + s.reason}>{stuckLabel(s)}</span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
