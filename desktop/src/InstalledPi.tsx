import { useEffect, useRef, useState } from "react";
import { Switch } from "glisse";
import { Trash2 } from "lucide-react";
import { useAsk } from "./Pages";
import { shownText } from "../desktop/shown-text.mjs";
import { Group, Row, errorText } from "./SettingsRows";
import { teamCan } from "./teamAccess";
import type { InstalledPiPackage, State } from "./types";

const api = window.botkins;

/**
 * Settings › Harness: the Pi packages someone installed before the Marketplace stopped offering them.
 * They can be turned off or removed here. With none, nothing is shown.
 */
export default function InstalledPi({ state }: { state: State }) {
  const host = state.remote?.using;
  const supported = !host || host.capabilities.includes("pi-packages-v1");
  const removable = !host || host.capabilities.includes("pi-packages-remove-v1");
  const [installed, setInstalled] = useState<InstalledPiPackage[]>();
  const [error, setError] = useState("");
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
      (list) => {
        if (live) setInstalled(list);
      },
      (e) => {
        if (live) setError(errorText(e));
      },
    );
    return () => {
      live = false;
    };
  }, [supported, revision]);
  async function change({ name, version, enabled }: InstalledPiPackage) {
    setBusy(name);
    setError("");
    try {
      if (
        !enabled &&
        !(await dialogs.ask({
          title: "Turn on " + name + "@" + version + "?",
          body:
            "This package can run code on " +
            shownText(host?.name || "this computer") +
            ". It will load on the next turn in every Botkins chat using Pi.",
          confirm: "Turn on",
        }))
      )
        return;
      if (!alive.current) return;
      await api["piPackages.setEnabled"](name, version, !enabled);
      setRevision((n) => n + 1);
    } catch (e) {
      if (alive.current) setError(errorText(e));
    } finally {
      if (alive.current) setBusy("");
    }
  }

  async function remove(pkg: InstalledPiPackage) {
    setBusy(pkg.name);
    setError("");
    try {
      const ok = await dialogs.ask({
        title: "Remove " + pkg.name + "@" + pkg.version + "?",
        body:
          "It stops loading in every Botkins chat using Pi, and its files are deleted from " +
          shownText(host?.name || "this computer") +
          ". The Marketplace no longer has it, so it can't be added again from there.",
        confirm: "Remove",
        danger: true,
      });
      if (!ok || !alive.current) return;
      await api["piPackages.remove"](pkg.name, pkg.version);
      setRevision((n) => n + 1);
    } catch (e) {
      if (alive.current) setError(errorText(e));
    } finally {
      if (alive.current) setBusy("");
    }
  }

  if (!supported || !installed?.length) return <>{error && <p className="set-status error-text" role="alert">Couldn't load the installed Pi packages. {error}</p>}{dialogs.node}</>;
  return (
    <>
      <Group title="Installed Pi packages" footer="Changes apply on the next turn in every Botkins chat using Pi.">
        {installed.map((pkg) => (
          <Row key={pkg.name} label={pkg.name} help={pkg.version + " · " + (pkg.enabled ? "On" : "Off")}>
            {(id, describedBy) => (
              <>
                <Switch
                  id={id}
                  aria-describedby={describedBy}
                  checked={pkg.enabled}
                  disabled={!!busy || !teamCan(state, "plugins", "manage")}
                  onCheckedChange={() => void change(pkg)}
                />
                {removable && teamCan(state, "plugins", "uninstall") && (
                  <button
                    type="button"
                    className="set-button danger"
                    aria-label={"Remove " + pkg.name}
                    disabled={!!busy}
                    onClick={() => void remove(pkg)}
                  >
                    <Trash2 size={14} aria-hidden="true" /> {busy === pkg.name ? "Removing…" : "Remove"}
                  </button>
                )}
              </>
            )}
          </Row>
        ))}
      </Group>
      {error && (
        <p className="set-status error-text" role="alert">
          {error}
        </p>
      )}
      {dialogs.node}
    </>
  );
}
