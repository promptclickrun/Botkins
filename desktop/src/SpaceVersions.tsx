// Panel build versions, rollback with confirmation, and static snapshot export (Continuity 13).
import { useEffect, useRef, useState } from "react";
import { Database, RotateCcw, X } from "lucide-react";
import { useAsk } from "./Pages";
import { ago, type PanelView } from "./spaces";
import { snapshotConfirmBody } from "./shared/spacePins";

const api = window.botkins;
const clean = (e: unknown) =>
  (e instanceof Error ? e.message : String(e)).replace(/^Error invoking remote method '[^']+': (Error: )?/, "");

type VersionEntry = {
  id: string;
  version: number;
  createdAt: number;
  title?: string;
  revision?: number;
  hasDbSnapshot: boolean;
  dbBytes?: number;
  live: boolean;
};

/**
 * Prompts for explicit confirmation before exporting a panel's static HTML snapshot
 * (baked data, no live DB, no bridge access, network-blocking CSP).
 */
export async function exportPanelSnapshot(
  panel: Pick<PanelView, "id" | "title" | "sqlite">,
  dialogs: ReturnType<typeof useAsk>,
  fail: (error: unknown) => void,
) {
  try {
    const ok = await dialogs.ask({
      title: "Share a snapshot?",
      body: snapshotConfirmBody(panel),
      confirm: "Export snapshot",
    });
    if (!ok) return;
    const snap = await api["spaces.exportSnapshot"](panel.id);
    const blob = new Blob([snap.html], { type: "text/html;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    try {
      const link = document.createElement("a");
      link.href = url;
      link.download = snap.name;
      document.body.appendChild(link);
      link.click();
      link.remove();
    } finally {
      window.setTimeout(() => URL.revokeObjectURL(url), 5000);
    }
  } catch (error) {
    fail(error);
  }
}

export default function VersionsSheet({
  panel,
  canRollback,
  onRolledBack,
  close,
}: {
  panel: PanelView;
  canRollback: boolean;
  onRolledBack: () => void;
  close: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const dialogs = useAsk();
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState("");
  const [error, setError] = useState("");
  const [versions, setVersions] = useState<VersionEntry[]>([]);

  useEffect(() => {
    ref.current?.showModal();
  }, []);

  async function load() {
    setLoading(true);
    setError("");
    try {
      const res = await api["spaces.versions"](panel.id);
      setVersions(res.versions ?? []);
    } catch (e) {
      setError(clean(e));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void load();
  }, [panel.id]);

  async function rollbackTo(entry: VersionEntry) {
    const ok = await dialogs.ask({
      title: "Roll back to " + entry.id + "?",
      body: entry.hasDbSnapshot
        ? "This restores " + entry.id + " and its saved database snapshot from before the update."
        : "This restores " + entry.id + " of " + panel.title + ".",
      confirm: "Roll back",
    });
    if (!ok) return;
    setBusyId(entry.id);
    setError("");
    try {
      await api["spaces.rollback"](panel.id, entry.id);
      await load();
      onRolledBack();
    } catch (e) {
      setError(clean(e));
    } finally {
      setBusyId("");
    }
  }

  return (
    <dialog ref={ref} className="space-sheet space-versions-sheet" aria-label={panel.title + " versions"} onCancel={close} onClose={close}>
      <div className="sectionhead">
        <h2>{panel.title}</h2>
        <button type="button" aria-label="Close dialog" onClick={close}>
          <X size={19} />
        </button>
      </div>
      <h3 className="space-notes-label">Versions</h3>
      {error && (
        <p className="space-versions-error" role="alert">
          {error}
        </p>
      )}
      {loading ? (
        <p className="space-versions-empty">Loading versions…</p>
      ) : versions.length === 0 ? (
        <p className="space-versions-empty">No saved versions yet.</p>
      ) : (
        <ul className="space-version-list" aria-label="Saved versions">
          {versions.map((v) => (
            <li key={v.id} className={v.live ? "space-version-row live" : "space-version-row"}>
              <div className="space-version-meta">
                <div className="space-version-title">
                  <strong>{v.id}</strong>
                  {v.live && <span className="space-version-badge">Live</span>}
                  {v.hasDbSnapshot && (
                    <span className="space-version-db" title="Includes database snapshot">
                      <Database size={12} aria-hidden="true" />
                      DB
                    </span>
                  )}
                </div>
                <small className="space-version-time">{ago(v.createdAt)}</small>
              </div>
              {canRollback && !v.live && (
                <button
                  type="button"
                  className="btn small soft"
                  disabled={!!busyId}
                  onClick={() => void rollbackTo(v)}
                >
                  <RotateCcw size={13} aria-hidden="true" />
                  {busyId === v.id ? "Rolling back…" : "Rollback"}
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {dialogs.node}
    </dialog>
  );
}
