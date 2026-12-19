// Pair a new device from a trusted owner phone ("device-pairing-v1"): opens a single-use pairing
// code on an owned online computer and shows its QR code, pairing link, and 12-character code so
// another phone or desktop app can pair directly without visiting the host or asking a bot.
import * as Clipboard from "expo-clipboard";
import { Check, CheckCircle2, Copy, Link2, Monitor, QrCode as QrCodeIcon, RefreshCw, Share2 } from "lucide-react-native";
import { useEffect, useRef, useState } from "react";
import { Modal, Share, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useShape } from "@/ui/useShape";
import type { PairedDevice, RemotePairing } from "@/link/types";
import { formatCode } from "@/link/pairing";
import { callHost } from "@/state/link";
import { brand, Button, Group, haptic, IconTile, Label, Loading, QrCode, Row, Sheet, space, T, useTheme } from "@/ui";

export const DEVICE_PAIRING_CAPABILITY = "device-pairing-v1";

export type PairableHost = {
  id: string;
  name: string;
  capabilities?: string[];
};

const messageOf = (error: unknown) => (error instanceof Error && error.message ? error.message : "Couldn't open a pairing code. Try again.");

function remaining(ms: number) {
  const seconds = Math.max(0, Math.ceil(ms / 1000));
  if (seconds > 60) {
    const minutes = Math.ceil(seconds / 60);
    return minutes === 1 ? "1 minute" : minutes + " minutes";
  }
  return seconds === 1 ? "1 second" : seconds + " seconds";
}

export function PairDeviceSheet({
  visible,
  hosts,
  initialHostId,
  onClose,
}: {
  visible: boolean;
  hosts: PairableHost[];
  initialHostId?: string;
  onClose: () => void;
}) {
  const { colors } = useTheme();
  const shape = useShape();
  const safe = useSafeAreaInsets();
  const [selectedId, setSelectedId] = useState<string | undefined>(initialHostId ?? (hosts.length === 1 ? hosts[0]?.id : undefined));
  const [pairing, setPairing] = useState<RemotePairing | null>(null);
  const [pairedDevice, setPairedDevice] = useState<PairedDevice | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [copied, setCopied] = useState<"" | "link" | "code">("");
  const [now, setNow] = useState(() => Date.now());
  const baselineRef = useRef<Set<string> | null>(null);
  const liveRef = useRef(true);

  useEffect(() => {
    liveRef.current = true;
    return () => {
      liveRef.current = false;
    };
  }, []);

  // Reset state whenever the sheet opens or closes.
  useEffect(() => {
    if (!visible) {
      setPairing(null);
      setPairedDevice(null);
      setError(undefined);
      setCopied("");
      setBusy(false);
      baselineRef.current = null;
      return;
    }
    const nextId = initialHostId ?? (hosts.length === 1 ? hosts[0]?.id : undefined);
    setSelectedId(nextId);
    setPairing(null);
    setPairedDevice(null);
    setError(undefined);
    setCopied("");
  }, [visible, initialHostId, hosts.length]);

  const selected = hosts.find((h) => h.id === selectedId);
  const supported = selected ? !!selected.capabilities?.includes(DEVICE_PAIRING_CAPABILITY) : false;

  async function start(hostId: string) {
    setBusy(true);
    setError(undefined);
    setPairedDevice(null);
    setCopied("");
    try {
      const devices = await callHost<PairedDevice[]>(hostId, "link.devices.list").catch(() => null);
      baselineRef.current = devices ? new Set(devices.map((d) => d.id)) : null;
      const next = await callHost<RemotePairing>(hostId, "link.devices.pairStart");
      if (!liveRef.current) return;
      setPairing(next);
      setNow(Date.now());
    } catch (e) {
      if (liveRef.current) setError(messageOf(e));
    } finally {
      if (liveRef.current) setBusy(false);
    }
  }

  async function cancel() {
    if (!selectedId) {
      onClose();
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      await callHost(selectedId, "link.devices.pairCancel");
    } catch {
      // Closing still dismisses the sheet even if the code already expired or was consumed.
    } finally {
      if (liveRef.current) {
        setBusy(false);
        setPairing(null);
        onClose();
      }
    }
  }

  // Start pairing automatically once a capable host is selected.
  useEffect(() => {
    if (!visible || !selected || !supported) return;
    void start(selected.id);
  }, [visible, selected?.id, supported]);

  // Countdown tick.
  useEffect(() => {
    if (!visible || !pairing || pairedDevice) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [visible, pairing?.code, pairedDevice]);

  const expired = !!pairing && pairing.expiresAt <= now;

  // Poll the computer's device list while the code is open so we confirm automatically once paired.
  useEffect(() => {
    if (!visible || !selectedId || !pairing || expired || pairedDevice || !baselineRef.current) return;
    let active = true;
    const timer = setInterval(() => {
      void callHost<PairedDevice[]>(selectedId, "link.devices.list")
        .then((devices) => {
          if (!active || !baselineRef.current) return;
          const added = devices.find((d) => !baselineRef.current!.has(d.id));
          if (added) {
            haptic.success();
            setPairedDevice(added);
            setPairing(null);
          }
        })
        .catch(() => {});
    }, 2500);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [visible, selectedId, pairing?.code, expired, pairedDevice]);

  const copy = async (kind: "link" | "code", value: string) => {
    await Clipboard.setStringAsync(value);
    haptic.success();
    setCopied(kind);
    setTimeout(() => {
      if (liveRef.current) setCopied((current) => (current === kind ? "" : current));
    }, 2000);
  };

  const share = async (current: RemotePairing) => {
    const code = formatCode(current.code);
    await Share.share({
      message: "Pair with " + current.name + " in Botkins: " + current.url + " (code: " + code + ")",
    });
  };

  return (
    <Modal visible={visible} animationType="slide" supportedOrientations={["portrait", "landscape", "landscape-left", "landscape-right"]} presentationStyle={shape.duo ? "fullScreen" : "pageSheet"} onRequestClose={onClose}>
      <View style={{ flex: 1, backgroundColor: colors.canvas, ...(shape.duo ? { paddingTop: safe.top, paddingLeft: safe.left, paddingRight: safe.right, ...shape.margins } : {}) }}>
      <Sheet title="Pair a new device" onClose={onClose}>
        {!selected ? (
          <View style={{ gap: space.md }}>
            <Label>Choose a computer</Label>
            <Group>
              {hosts.map((host) => {
                const ready = !!host.capabilities?.includes(DEVICE_PAIRING_CAPABILITY);
                return (
                  <Row
                    key={host.id}
                    leading={<IconTile icon={Monitor} color={brand.tide} />}
                    title={host.name}
                    subtitle={ready ? "Tap to show QR code and pairing link" : "Update Botkins on this computer first"}
                    chevron={ready}
                    disabled={!ready}
                    onPress={ready ? () => setSelectedId(host.id) : undefined}
                  />
                );
              })}
            </Group>
          </View>
        ) : !supported ? (
          <Group>
            <View style={{ padding: space.xl, gap: space.md, alignItems: "center" }}>
              <IconTile icon={RefreshCw} color={colors.ink2} size={44} />
              <T variant="headline" center>
                Update {selected.name}
              </T>
              <T variant="callout" color="muted" center>
                Update Botkins on {selected.name} to pair new devices from your phone.
              </T>
              {hosts.length > 1 && <Button title="Choose another computer" variant="secondary" onPress={() => setSelectedId(undefined)} />}
            </View>
          </Group>
        ) : pairedDevice ? (
          <Group>
            <View style={{ padding: space.xl, gap: space.md, alignItems: "center" }}>
              <CheckCircle2 size={44} color={brand.fern} />
              <T variant="headline" center>
                {(pairedDevice.person || pairedDevice.name || "New device") + " is paired"}
              </T>
              <T variant="callout" color="muted" center>
                Connected to {selected.name}.
              </T>
              <View style={{ flexDirection: "row", gap: space.sm, marginTop: space.xs }}>
                <Button title="Pair another" variant="secondary" onPress={() => void start(selected.id)} />
                <Button title="Done" onPress={onClose} />
              </View>
            </View>
          </Group>
        ) : busy && !pairing ? (
          <Loading label={"Opening pairing code on " + selected.name} />
        ) : error && !pairing ? (
          <Group>
            <View style={{ padding: space.xl, gap: space.md, alignItems: "center" }}>
              <T variant="callout" color="danger" center>
                {error}
              </T>
              <Button title="Try again" onPress={() => void start(selected.id)} />
            </View>
          </Group>
        ) : pairing ? (
          <View style={{ gap: space.md }}>
            {hosts.length > 1 && (
              <Group>
                <Row
                  leading={<IconTile icon={Monitor} color={brand.tide} />}
                  title={selected.name}
                  subtitle="Computer"
                  chevron
                  onPress={() => {
                    void callHost(selected.id, "link.devices.pairCancel").catch(() => {});
                    setPairing(null);
                    setSelectedId(undefined);
                  }}
                />
              </Group>
            )}
            <Group>
              <View style={{ alignItems: "center", padding: space.xl, gap: space.md }}>
                <T variant="label" color="muted">
                  {"PAIR WITH " + pairing.name.toUpperCase()}
                </T>
                {!expired ? (
                  <>
                    <QrCode text={pairing.url} size={220} label={"Pairing QR code for " + pairing.name} />
                    <T variant="mono" selectable style={{ fontSize: 24, lineHeight: 32, letterSpacing: 1.5 }}>
                      {formatCode(pairing.code)}
                    </T>
                    <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "center", gap: space.sm }}>
                      <Button
                        title={copied === "link" ? "Copied link" : "Copy link"}
                        icon={copied === "link" ? Check : Link2}
                        onPress={() => void copy("link", pairing.url)}
                      />
                      <Button title="Share" icon={Share2} variant="secondary" onPress={() => void share(pairing)} />
                      <Button
                        title={copied === "code" ? "Copied code" : "Copy code"}
                        icon={copied === "code" ? Check : Copy}
                        variant="secondary"
                        onPress={() => void copy("code", formatCode(pairing.code))}
                      />
                    </View>
                    <T variant="footnote" color="muted" center>
                      Scan with Botkins on your new device, or paste the link in Botkins on another computer.
                    </T>
                    {pairing.addresses.length > 0 && (
                      <T variant="footnote" color="muted" center selectable>
                        {"Address: " + pairing.addresses.map((a) => a.address + ":" + pairing.port).join(" · ")}
                      </T>
                    )}
                    <T variant="footnote" color="muted" center>
                      {"Works once and expires in " + remaining(pairing.expiresAt - now) + ". " + (pairing.relay ? "Works on this network or away from home." : "Away from home is off on " + pairing.name + ", so the new device must be on the same network.")}
                    </T>
                    <Button title="Cancel pairing" variant="secondary" disabled={busy} onPress={() => void cancel()} />
                  </>
                ) : (
                  <>
                    <IconTile icon={QrCodeIcon} color={colors.ink2} size={44} />
                    <T variant="callout" color="muted" center>
                      That pairing code expired. Open a fresh one to pair a device with {pairing.name}.
                    </T>
                    <Button title="New code" onPress={() => void start(selected.id)} />
                  </>
                )}
                {!!error && (
                  <T variant="footnote" color="danger" center>
                    {error}
                  </T>
                )}
              </View>
            </Group>
          </View>
        ) : null}
      </Sheet>
      </View>
    </Modal>
  );
}
