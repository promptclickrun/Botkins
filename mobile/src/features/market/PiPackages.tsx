// Marketplace › Plugins › Installed: the Pi packages someone installed before the Marketplace stopped
// offering them, to switch off or remove. Nothing shows for a computer that has none.
import { useEffect, useState } from "react";
import { Alert } from "react-native";
import type { InstalledPiPackage } from "@/link/types";
import { useHostView } from "@/features/settings/useFleet";
import { useCan, useHostCapability } from "@/state/hooks";
import { api } from "@/state/link";
import { useApp } from "@/state/store";
import { installHost } from "@/state/unified";
import { Button, Group, Label, Row, T, useOnShow } from "@/ui";
import { shownText } from "@/ui/shownText";

/** `refreshed` counts the page's pull downs: each one reads the list again. The computer is the one the page's plugins are on. */
export function InstalledPiPackages({ refreshed }: { refreshed: number }) {
  const host = useApp(installHost);
  const { parts, link } = useHostView(host ?? "");
  const supported = useHostCapability("pi-packages-v1", host);
  if (!host || link !== "online" || !supported) return null;
  return <Packages key={host} host={host} hostName={parts.meta?.name?.trim() || "your computer"} refreshed={refreshed} />;
}

const confirmed = (title: string, text: string, action: string, destructive = false) =>
  new Promise<boolean>((resolve) =>
    Alert.alert(
      title,
      text,
      [
        { text: "Cancel", style: "cancel", onPress: () => resolve(false) },
        { text: action, ...(destructive && { style: "destructive" as const }), onPress: () => resolve(true) },
      ],
      { cancelable: true, onDismiss: () => resolve(false) },
    ),
  );

function Packages({ host, hostName, refreshed }: { host: string; hostName: string; refreshed: number }) {
  const shown = useOnShow();
  const canManage = useCan("plugins", "manage");
  const canUninstall = useCan("plugins", "uninstall");
  const removable = useHostCapability("pi-packages-remove-v1", host);
  const [revision, setRevision] = useState(0);
  const [installed, setInstalled] = useState<InstalledPiPackage[]>([]);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  // The computer can change while a question is open: the answer was about this one.
  const sameHost = () => installHost(useApp.getState()) === host;
  useEffect(() => {
    if (!shown) return;
    let live = true;
    setError("");
    api["piPackages.list"]().then(
      (next) => {
        if (live) setInstalled(next);
      },
      (e: Error) => {
        if (live) setError(e.message);
      },
    );
    return () => {
      live = false;
    };
  }, [shown, revision, refreshed]);
  async function run(pkg: InstalledPiPackage, ask: (() => Promise<boolean>) | undefined, act: () => Promise<unknown>) {
    setBusy(pkg.name);
    setError("");
    try {
      if ((ask && !(await ask())) || !sameHost()) return;
      await act();
      setRevision((n) => n + 1);
    } catch (e) {
      setError(e instanceof Error ? e.message : "The package could not be changed.");
    } finally {
      setBusy("");
    }
  }
  const source = (pkg: InstalledPiPackage) => shownText(pkg.name + "@" + pkg.version);
  const toggle = (pkg: InstalledPiPackage) =>
    run(
      pkg,
      pkg.enabled
        ? undefined
        : () => confirmed("Turn on " + source(pkg) + "?", "This package can run code on " + shownText(hostName) + ". It will load on the next turn in every Botkins chat using Pi.", "Turn on"),
      () => api["piPackages.setEnabled"](pkg.name, pkg.version, !pkg.enabled),
    );
  const remove = (pkg: InstalledPiPackage) =>
    run(
      pkg,
      () =>
        confirmed(
          "Remove " + source(pkg) + "?",
          "It stops loading in every Botkins chat using Pi, and its files are deleted from " + shownText(hostName) + ". The Marketplace no longer offers Pi packages, so you can't install it again here.",
          "Remove",
          true,
        ),
      () => api["piPackages.remove"](pkg.name, pkg.version),
    );
  if (!installed.length && !error) return null;
  return (
    <>
      <Label>Pi packages</Label>
      {!!installed.length && (
        <Group>
          {installed.map((pkg) => (
            <Row
              key={pkg.name}
              title={pkg.name}
              subtitle={pkg.version + " · " + (pkg.enabled ? "On" : "Off")}
              toggled={pkg.enabled}
              onToggle={() => void toggle(pkg)}
              disabled={!canManage || !!busy}
              trailing={
                canUninstall &&
                removable && (
                  <Button title="Remove" variant="danger" size="sm" accessibilityLabel={"Remove " + pkg.name} loading={busy === pkg.name} disabled={!!busy} onPress={() => void remove(pkg)} />
                )
              }
            />
          ))}
        </Group>
      )}
      <T variant="footnote" color="muted">
        Installed earlier. Changes apply on the next turn in every Botkins chat using Pi.
      </T>
      {!!error && <T color="danger">{shownText(error)}</T>}
    </>
  );
}
