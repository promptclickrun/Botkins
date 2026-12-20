// Pair a new device from a trusted owner phone ("device-pairing-v1"): opens a single-use pairing
// code on an owned online computer and shows its QR code, pairing link, and 12-character code so
// another phone or desktop app can pair directly without visiting the host or asking a bot.
import * as Clipboard from "expo-clipboard";
import { Check, CheckCircle2, Copy, Link2, Monitor, QrCode as QrCodeIcon, RefreshCw, Share2 } from "lucide-react-native";
import { type ReactElement, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Modal, Share, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { SwipeAway } from "@/ui/SwipeAway";
import { useShape } from "@/ui/useShape";
import type { PairedDevice, RemotePairing } from "@/link/types";
import { formatCode } from "@/link/pairing";
import { callHost } from "@/state/link";
import { useAppActive } from "@/state/useAppActive";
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
  const active = useAppActive(visible);
  const [selectedId, setSelectedId] = useState(initialHostId);
  const [qrSize, setQrSize] = useState(220);
  const [pairing, setPairing] = useState<RemotePairing | null>(null);
  const [pairedDevice, setPairedDevice] = useState<PairedDevice | null>(null);
  const [busy, setBusy] = useState<"opening" | "cancelling" | null>(null);
  const [error, setError] = useState<string>();
  const [copied, setCopied] = useState<"" | "link" | "code">("");
  const [now, setNow] = useState(() => Date.now());
  const session = useRef<{ id: string; busy: boolean; baseline?: Set<string>; code?: RemotePairing } | null>(null);
  const closed = useRef(false);
  const soleId = hosts.length === 1 && !initialHostId ? hosts[0]?.id : undefined;
  const selected = hosts.find((h) => h.id === (soleId ?? selectedId));
  const supported = selected ? !!selected.capabilities?.includes(DEVICE_PAIRING_CAPABILITY) : false;
  const hostId = visible && supported ? selected?.id : undefined;

  useLayoutEffect(() => {
    closed.current = false;
    setSelectedId(visible ? initialHostId : undefined);
    return () => { closed.current = true; };
  }, [visible, initialHostId]);
  useLayoutEffect(() => {
    // Keep the automatically chosen computer when a second one comes online.
    if (visible && soleId) setSelectedId(soleId);
  }, [visible, soleId]);

  function close() {
    if (closed.current) return;
    closed.current = true;
    session.current = null;
    onClose();
  }

  async function start(previous?: RemotePairing) {
    const owner = session.current;
    if (!owner || owner.id !== hostId || owner.busy || owner.code !== previous) return;
    owner.busy = true;
    owner.code = undefined;
    setPairing(null);
    setBusy("opening");
    setError(undefined);
    setPairedDevice(null);
    setCopied("");
    try {
      const devices = await callHost<PairedDevice[]>(owner.id, "link.devices.list").catch(() => null);
      if (session.current !== owner) return;
      owner.baseline = devices ? new Set(devices.map((d) => d.id)) : undefined;
      const next = await callHost<RemotePairing>(owner.id, "link.devices.pairStart");
      if (session.current !== owner) return;
      owner.code = next;
      setPairing(next);
      setNow(Date.now());
    } catch (e) {
      if (session.current === owner) setError(messageOf(e));
    } finally {
      owner.busy = false;
      if (session.current === owner) setBusy(null);
    }
  }

  async function cancel() {
    const owner = session.current;
    if (!owner || owner.busy || owner.code !== pairing) return;
    owner.busy = true;
    owner.code = undefined;
    setBusy("cancelling");
    setPairing(null);
    setError(undefined);
    try {
      await callHost(owner.id, "link.devices.pairCancel");
    } catch {
      // Closing still dismisses the sheet even if the code already expired or was consumed.
    } finally {
      if (session.current === owner) close();
    }
  }

  // Only the visible host owns this code. Ignore roster churn, rotation and replayed effects.
  useLayoutEffect(() => {
    setPairing(null);
    setPairedDevice(null);
    setError(undefined);
    setCopied("");
    setBusy(null);
    if (!hostId) return;
    const owner = { id: hostId, busy: false };
    session.current = owner;
    queueMicrotask(() => { if (session.current === owner) void start(); });
    return () => { session.current = null; };
  }, [hostId]);

  const expired = !!pairing && pairing.expiresAt <= now;
  // Countdown tick.
  useEffect(() => {
    if (!active || !visible || !pairing || expired) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active, visible, pairing, expired]);

  // Poll the computer's device list while the code is open so we confirm automatically once paired.
  useEffect(() => {
    const owner = session.current;
    const baseline = owner?.baseline;
    if (!active || !visible || !owner || !pairing || expired || !baseline) return;
    let live = true;
    let polling = false;
    const timer = setInterval(() => {
      if (polling || session.current !== owner || owner.code !== pairing || Date.now() >= pairing.expiresAt) return;
      polling = true;
      void callHost<PairedDevice[]>(owner.id, "link.devices.list")
        .then((devices) => {
          if (!live || session.current !== owner || owner.code !== pairing || Date.now() >= pairing.expiresAt) return;
          const added = devices.find((d) => !baseline.has(d.id));
          if (added) {
            owner.code = undefined;
            haptic.success();
            setPairedDevice(added);
            setPairing(null);
          }
        })
        .catch(() => {})
        .finally(() => { polling = false; });
    }, 2500);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [active, visible, pairing, expired]);

  useEffect(() => {
    if (!copied || !pairing) return;
    const timer = setTimeout(() => setCopied(""), 2000);
    return () => clearTimeout(timer);
  }, [copied, pairing]);
  const copy = async (kind: "link" | "code", value: string) => {
    const owner = session.current;
    if (!owner || !pairing || owner.code !== pairing || Date.now() >= pairing.expiresAt) return;
    await Clipboard.setStringAsync(value);
    if (session.current !== owner || owner.code !== pairing || Date.now() >= pairing.expiresAt) return;
    haptic.success();
    setCopied(kind);
  };

  const share = async (current: RemotePairing) => {
    if (session.current?.code !== current || Date.now() >= current.expiresAt) return;
    const code = formatCode(current.code);
    await Share.share({
      message: "Pair with " + current.name + " in Botkins: " + current.url + " (code: " + code + ")",
    });
  };

  // Full screen on iPhone Duo has no swipe down of its own.
  const swipeAway = (sheet: ReactElement) => shape.duo ? <SwipeAway close={close}>{sheet}</SwipeAway> : sheet;
  return (
    <Modal visible={visible} animationType="slide" supportedOrientations={["portrait", "landscape", "landscape-left", "landscape-right"]} presentationStyle={shape.duo ? "fullScreen" : "pageSheet"} onRequestClose={close}>
      <View style={{ flex: 1, backgroundColor: colors.canvas, ...(shape.duo ? { paddingTop: safe.top, paddingLeft: safe.left, paddingRight: safe.right, ...shape.margins } : {}) }}>
      {swipeAway(<Sheet title="Pair a new device" onClose={close}>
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
              <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "center", gap: space.sm, marginTop: space.xs }}>
                <Button title="Pair another" variant="secondary" onPress={() => void start()} />
                <Button title="Done" onPress={close} />
              </View>
            </View>
          </Group>
        ) : busy && !pairing ? (
          <Loading label={(busy === "opening" ? "Opening pairing code on " : "Cancelling pairing on ") + selected.name} />
        ) : error && !pairing ? (
          <Group>
            <View style={{ padding: space.xl, gap: space.md, alignItems: "center" }}>
              <T variant="callout" color="danger" center>
                {error}
              </T>
              <Button title="Try again" onPress={() => void start()} />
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
                    if (session.current?.code !== pairing) return;
                    session.current = null;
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
                    <View style={{ width: "100%", alignItems: "center" }} onLayout={({ nativeEvent }) => setQrSize(Math.min(220, Math.max(1, Math.floor(nativeEvent.layout.width))))}>
                      <QrCode text={pairing.url} size={qrSize} label={"Pairing QR code for " + pairing.name} />
                    </View>
                    <T variant="mono" selectable center style={{ fontSize: 24, lineHeight: 32, letterSpacing: 1.5 }}>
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
                    <Button title="Cancel pairing" variant="secondary" disabled={!!busy} onPress={() => void cancel()} />
                  </>
                ) : (
                  <>
                    <IconTile icon={QrCodeIcon} color={colors.ink2} size={44} />
                    <T variant="callout" color="muted" center>
                      That pairing code expired. Open a fresh one to pair a device with {pairing.name}.
                    </T>
                    <Button title="New code" onPress={() => void start(pairing)} />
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
      </Sheet>)}
      </View>
    </Modal>
  );
}
