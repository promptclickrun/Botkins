// Installed Pi packages, in Marketplace › Plugins › Installed and in Settings: the ones someone installed
// before the Marketplace stopped offering them, to switch off or remove. Nothing shows on a computer that has none.
import { useEffect, useRef, useState } from "react";
import { Switch } from "glisse";
import { Trash2 } from "lucide-react";
import { useAsk } from "./Pages";
import { shownText } from "../desktop/shown-text.mjs";
import { Group, Row, errorText, useUnfold } from "./SettingsRows";
import { teamCan } from "./teamAccess";
import type { InstalledPiPackage, State } from "./types";

const api = window.botkins;

export default function PiPackages({ state, refreshed }: { state: State; refreshed: number }) {
  const host = state.remote?.using;
  const supported = !host || host.capabilities.includes("pi-packages-v1");
  const removable = !host || host.capabilities.includes("pi-packages-remove-v1");
  const [installed, setInstalled] = useState<InstalledPiPackage[]>([]);
  const [error, setError] = useState("");
  useUnfold(error);
  const [busy, setBusy] = useState("");
  const [revision, setRevision] = useState(0);
  const alive = useRef(false);
  const dialogs = useAsk();
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  useEffect(() => {
    if (!supported) return;
    let live = true;
    setError("");
    api["piPackages.list"]().then(
      (next) => {
        if (live) setInstalled(next);
      },
      (e) => {
        if (live) setError(errorText(e));
      },
    );
    return () => {
      live = false;
    };
  }, [supported, refreshed, revision]);

  async function run(pkg: InstalledPiPackage, question: Parameters<typeof dialogs.ask>[0] | undefined, act: () => Promise<unknown>) {
    setBusy(pkg.name);
    setError("");
    try {
      if (question && !(await dialogs.ask(question))) return;
      if (!alive.current) return;
      await act();
      if (alive.current) setRevision((n) => n + 1);
    } catch (e) {
      if (alive.current) setError(errorText(e));
    } finally {
      if (alive.current) setBusy("");
    }
  }
  const where = shownText(host?.name || "this computer");
  const toggle = (pkg: InstalledPiPackage) =>
    run(
      pkg,
      pkg.enabled
        ? undefined
        : {
            title: "Turn on " + pkg.name + "@" + pkg.version + "?",
            body: "This package can run code on " + where + ". It will load on the next turn in every Botkins chat using Pi.",
            confirm: "Turn on",
          },
      () => api["piPackages.setEnabled"](pkg.name, pkg.version, !pkg.enabled),
    );
  const remove = (pkg: InstalledPiPackage) =>
    run(
      pkg,
      {
        title: "Remove " + pkg.name + "@" + pkg.version + "?",
        body: "It stops loading in every Botkins chat using Pi, and its files are deleted from " + where + ". The Marketplace no longer offers Pi packages, so you can't install it again here.",
        confirm: "Remove",
        danger: true,
      },
      () => api["piPackages.remove"](pkg.name, pkg.version),
    );

  if (!installed.length && !error) return null;
  return (
    <>
      <Group title="Pi packages" footer="Installed earlier. Changes apply on the next turn in every Botkins chat using Pi.">
        {installed.map((pkg) => (
          <Row key={pkg.name} label={pkg.name} help={pkg.version + " · " + (pkg.enabled ? "On" : "Off")}>
            {(id, describedBy) => (
              <>
                <Switch
                  id={id}
                  aria-describedby={describedBy}
                  checked={pkg.enabled}
                  disabled={!!busy || !teamCan(state, "plugins", "manage")}
                  onCheckedChange={() => void toggle(pkg)}
                />
                {removable && teamCan(state, "plugins", "uninstall") && (
                  <button type="button" className="set-button danger" aria-label={"Remove " + pkg.name} disabled={!!busy} onClick={() => void remove(pkg)}>
                    <Trash2 size={14} aria-hidden="true" /> Remove
                  </button>
                )}
              </>
            )}
          </Row>
        ))}
        {error && (
          <p className="set-status error-text" role="alert">
            {error}
          </p>
        )}
      </Group>
      {dialogs.node}
    </>
  );
}
