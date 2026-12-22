import { useEffect, useState } from "react";
import { Alert, View } from "react-native";
import type { InstalledPiPackage } from "@/link/types";
import { useCan, useCapability, useOnline } from "@/state/hooks";
import { api } from "@/state/link";
import { useApp } from "@/state/store";
import { Button, Group, Label, Row, space, T, useOnShow } from "@/ui";
import { shownText } from "@/ui/shownText";

/**
 * Settings › Harness: the Pi packages someone installed before the Marketplace stopped offering them.
 * They can be turned off or removed here. With none, nothing is shown. The calls go to the paired
 * computer, so it is hidden while Settings changes another one.
 */
export function InstalledPi() {
  const pairing = useApp((state) => state.pairing);
  const target = useApp((state) => (state.unified ? (state.settingsHostId ?? state.pairing?.serverId) : state.pairing?.serverId));
  const supported = useCapability("pi-packages-v1");
  const canSee = useCan("plugins", "view");
  const online = useOnline();
  if (!online || !supported || !canSee || !pairing || target !== pairing.serverId) return null;
  return <Packages key={pairing.serverId} host={pairing.serverId} hostName={pairing.name} />;
}

function Packages({ host, hostName }: { host: string; hostName: string }) {
  const shown = useOnShow();
  const canManage = useCan("plugins", "manage");
  const canUninstall = useCan("plugins", "uninstall");
  const removable = useCapability("pi-packages-remove-v1");
  const canRemove = canUninstall && removable;
  const [revision, setRevision] = useState(0);
  const [installed, setInstalled] = useState<InstalledPiPackage[]>();
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const sameHost = () => useApp.getState().pairing?.serverId === host && useApp.getState().link === "online";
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
  }, [shown, revision]);
  async function change({ name, version, enabled }: InstalledPiPackage) {
    setBusy(name);
    setError("");
    try {
      if (!enabled) {
        const yes = await new Promise<boolean>((resolve) =>
          Alert.alert(
            "Turn on " + shownText(name + "@" + version) + "?",
            "This package can run code on " +
              shownText(hostName) +
              ". It will load on the next turn in every Botkins chat using Pi.",
            [
              { text: "Cancel", style: "cancel", onPress: () => resolve(false) },
              { text: "Turn on", onPress: () => resolve(true) },
            ],
            { cancelable: true, onDismiss: () => resolve(false) },
          ),
        );
        if (!yes || !sameHost()) return;
      }
      await api["piPackages.setEnabled"](name, version, !enabled);
      setRevision((n) => n + 1);
    } catch (e) {
      setError(e instanceof Error ? e.message : "The package could not be changed.");
    } finally {
      setBusy("");
    }
  }
  async function remove(pkg: InstalledPiPackage) {
    const source = shownText(pkg.name + "@" + pkg.version);
    const yes = await new Promise<boolean>((resolve) =>
      Alert.alert(
        "Remove " + source + "?",
        "It stops loading in every Botkins chat using Pi, and its files are deleted from " +
          shownText(hostName) +
          ". The Marketplace no longer has it, so it can't be added again from there.",
        [
          { text: "Cancel", style: "cancel", onPress: () => resolve(false) },
          { text: "Remove", style: "destructive", onPress: () => resolve(true) },
        ],
        { cancelable: true, onDismiss: () => resolve(false) },
      ),
    );
    if (!yes || !sameHost()) return;
    setBusy(pkg.name);
    setError("");
    try {
      await api["piPackages.remove"](pkg.name, pkg.version);
      setRevision((n) => n + 1);
    } catch (e) {
      setError(e instanceof Error ? e.message : "The package could not be removed.");
    } finally {
      setBusy("");
    }
  }
  if (!installed?.length) return error ? <T color="danger">{"Couldn't load the installed Pi packages. " + shownText(error)}</T> : null;
  return (
    <View>
      <Label>Installed Pi packages</Label>
      <Group>
        {installed.map((pkg) => (
          <Row
            key={pkg.name}
            title={pkg.name}
            subtitle={pkg.version + " · " + (pkg.enabled ? "On" : "Off")}
            toggled={pkg.enabled}
            onToggle={() => void change(pkg)}
            disabled={!canManage || !!busy}
            trailing={
              canRemove && (
                <Button
                  title="Remove"
                  variant="danger"
                  size="sm"
                  accessibilityLabel={"Remove " + pkg.name}
                  loading={busy === pkg.name}
                  disabled={!!busy}
                  onPress={() => void remove(pkg)}
                />
              )
            }
          />
        ))}
      </Group>
      <T variant="footnote" color="muted" style={{ marginTop: space.sm }}>
        Changes apply on the next turn in every Botkins chat using Pi.
      </T>
      {!!error && <T color="danger">{shownText(error)}</T>}
    </View>
  );
}
