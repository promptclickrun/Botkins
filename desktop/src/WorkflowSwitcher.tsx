// High-craft searchable workflow switcher popover for the Workflows editor header.
// Keeps full workflow names readable (never clipped to a narrow native <select>),
// shows active/paused status, trigger type, step counts, and latest run status,
// and supports keyboard navigation (ArrowUp/ArrowDown/Enter/Escape).

import { useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  ChevronsUpDown,
  Plus,
  Search,
  Upload,
} from "lucide-react";
import type { Workflow, WorkflowRun, WorkflowTriggerKind } from "./types";
import { workflowRunStatusLabel } from "./shared/workflowGithub";

interface Props {
  workflows: Workflow[];
  activeId: string;
  runs: WorkflowRun[];
  onSelect: (id: string) => void;
  onCreate?: () => void;
  onImport?: () => void;
}

const TRIGGER_LABELS: Record<WorkflowTriggerKind, string> = {
  task: "Task Board",
  schedule: "Schedule",
  manual: "Manual",
  routine: "Routine",
  chat: "Chat",
  webhook: "Webhook",
  github: "GitHub",
  channel: "Channel",
  geofence: "Place",
};

function workflowTriggerText(wf: Workflow): string {
  const triggers = wf.nodes.filter((n) => n.kind === "trigger");
  if (triggers.length === 0) return "No trigger";
  const first = triggers[0];
  const base = first.triggerKind ? TRIGGER_LABELS[first.triggerKind] : "Trigger";
  return triggers.length > 1 ? `${base} +${triggers.length - 1}` : base;
}

export function WorkflowSwitcher({ workflows, activeId, runs, onSelect, onCreate, onImport }: Props) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [highlightIndex, setHighlightIndex] = useState(0);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const latestByWorkflow = useMemo(() => {
    const map = new Map<string, WorkflowRun>();
    for (const r of runs) {
      if (!map.has(r.workflowId)) map.set(r.workflowId, r);
    }
    return map;
  }, [runs]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return workflows;
    return workflows.filter((wf) => {
      const trig = workflowTriggerText(wf).toLowerCase();
      return (
        wf.name.toLowerCase().includes(q) ||
        (wf.description || "").toLowerCase().includes(q) ||
        trig.includes(q)
      );
    });
  }, [workflows, query]);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    const activeIdx = Math.max(0, workflows.findIndex((w) => w.id === activeId));
    setHighlightIndex(activeIdx);
    const id = requestAnimationFrame(() => inputRef.current?.focus());
    return () => cancelAnimationFrame(id);
  }, [open, activeId, workflows]);

  useEffect(() => {
    setHighlightIndex((i) => Math.min(Math.max(0, i), Math.max(0, filtered.length - 1)));
  }, [filtered.length]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setOpen(false);
      }
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const active = workflows.find((w) => w.id === activeId);

  const pick = (id: string) => {
    setOpen(false);
    if (id !== activeId) onSelect(id);
  };

  return (
    <div className="wf-switcher-wrap" ref={rootRef}>
      <button
        type="button"
        className={"wf-switcher-trigger" + (open ? " open" : "")}
        aria-label="Switch workflow"
        aria-haspopup="listbox"
        aria-expanded={open}
        title={`Switch workflow (${workflows.length} total)`}
        onClick={() => setOpen((o) => !o)}
      >
        <span className={"wf-switcher-dot " + (active?.enabled ? "active" : "paused")} aria-hidden="true" />
        <span className="wf-switcher-count">{workflows.length}</span>
        <ChevronsUpDown size={13} aria-hidden="true" />
      </button>

      {open && (
        <div className="wf-switcher-popover" role="dialog" aria-label="Switch workflow">
          <div className="wf-switcher-search">
            <Search size={14} aria-hidden="true" />
            <input
              ref={inputRef}
              type="text"
              value={query}
              placeholder="Search workflows…"
              aria-label="Search workflows"
              onChange={(e) => {
                setQuery(e.target.value);
                setHighlightIndex(0);
              }}
              onKeyDown={(e) => {
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  setHighlightIndex((i) => Math.min(filtered.length - 1, i + 1));
                } else if (e.key === "ArrowUp") {
                  e.preventDefault();
                  setHighlightIndex((i) => Math.max(0, i - 1));
                } else if (e.key === "Enter" && filtered[highlightIndex]) {
                  e.preventDefault();
                  pick(filtered[highlightIndex].id);
                }
              }}
            />
          </div>

          <div className="wf-switcher-list" role="listbox" aria-label="Workflows">
            {filtered.length === 0 ? (
              <div className="wf-switcher-empty">No workflows match “{query.trim()}”.</div>
            ) : (
              filtered.map((wf, idx) => {
                const isSelected = wf.id === activeId;
                const isHighlighted = idx === highlightIndex;
                const latest = latestByWorkflow.get(wf.id);
                const stepCount = wf.nodes.length;
                return (
                  <button
                    key={wf.id}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    className={
                      "wf-switcher-option" +
                      (isSelected ? " selected" : "") +
                      (isHighlighted ? " highlighted" : "")
                    }
                    onMouseEnter={() => setHighlightIndex(idx)}
                    onClick={() => pick(wf.id)}
                  >
                    <span className={"wf-switcher-dot " + (wf.enabled ? "active" : "paused")} aria-hidden="true" />
                    <span className="wf-switcher-option-main">
                      <span className="wf-switcher-option-name">{wf.name || "Untitled workflow"}</span>
                      <span className="wf-switcher-option-meta">
                        <span>{workflowTriggerText(wf)}</span>
                        <span>·</span>
                        <span>{stepCount === 1 ? "1 step" : `${stepCount} steps`}</span>
                        <span>·</span>
                        <span className={wf.enabled ? "meta-active" : "meta-paused"}>
                          {wf.enabled ? "Active" : "Paused"}
                        </span>
                        {latest && (
                          <>
                            <span>·</span>
                            <span>{workflowRunStatusLabel(latest)}</span>
                          </>
                        )}
                      </span>
                    </span>
                    {isSelected && <Check size={14} className="wf-switcher-check" aria-hidden="true" />}
                  </button>
                );
              })
            )}
          </div>

          {(onCreate || onImport) && <div className="wf-switcher-foot">
            {onCreate && <button
              type="button"
              className="wf-switcher-foot-btn"
              onClick={() => {
                setOpen(false);
                onCreate();
              }}
            >
              <Plus size={13} aria-hidden="true" /> New workflow
            </button>}
            {onImport && <button
              type="button"
              className="wf-switcher-foot-btn"
              onClick={() => {
                setOpen(false);
                onImport();
              }}
            >
              <Upload size={13} aria-hidden="true" /> Import JSON
            </button>}
          </div>}
        </div>
      )}
    </div>
  );
}
