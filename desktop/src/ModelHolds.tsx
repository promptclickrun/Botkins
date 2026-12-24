import { useState } from "react";
import type { ModelHold, ModelInfo } from "./types";
import { Group } from "./SettingsRows";
import { holdLine, holdTitle } from "./shared/modelHolds";

/**
 * Settings › Model defaults › On hold: models that reached a usage limit and providers that signed out
 * ("model-failover-v1"). Botkins doesn't ask them again until the hold ends; Clear ends it early,
 * after a confirmation, so the next turn tries that model again.
 */
export default function ModelHolds({
  holds,
  models,
  canClear,
  onClear,
  fail,
}: {
  holds: ModelHold[];
  models: ModelInfo[];
  canClear: boolean;
  onClear?: (holds: ModelHold[]) => void;
  fail: (error: unknown) => void;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  if (!holds.length) return null;
  return (
    <Group
      title="On hold"
      footer="Until then, turns go to the Backup model if you set one."
    >
      {holds.map((hold) => (
        <div className="set-row" key={hold.key}>
          <div className="set-label">
            <span className="set-name">{holdTitle(hold, models)}</span>
            <small>{holdLine(hold, Date.now())}</small>
          </div>
          {canClear && (
            <div className="set-control">
              <button
                type="button"
                className="ghost"
                disabled={busy === hold.key}
                onClick={async () => {
                  if (!window.confirm("Clear the hold on " + holdTitle(hold, models) + "? The next turn tries it again, and it may fail the same way.")) return;
                  setBusy(hold.key);
                  try {
                    const remaining = await window.botkins.clearModelHold(hold.key);
                    onClear?.(remaining);
                  } catch (error) {
                    fail(error);
                  } finally {
                    setBusy(null);
                  }
                }}
              >
                Clear
              </button>
            </div>
          )}
        </div>
      ))}
    </Group>
  );
}
