// An authenticated snapshot for one person and Settings host. No device inventory is cached.
import { Monitor } from "lucide-react-native";
import { useCallback, useEffect, useRef, useState } from "react";
import { Alert, View } from "react-native";
import type { DesktopEnrollment } from "@/link/types";
import { useBots, usePart } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { type AppState, useApp } from "@/state/store";
import { idForHost } from "@/state/unified";
import { useAppActive } from "@/state/useAppActive";
import { Group, IconTile, Label, Row, space, T, useOnShow } from "@/ui";
import { settingsOnline, settingsTarget } from "./SettingsGate";

const capability = "desktop-enrollment-management-v1";

function scopeOf(state: AppState) {
  const { meta, team } = state.parts;
  if (state.hostedDemo || !settingsOnline(state) || !meta?.capabilities.includes(capability)) return;
  const pairing = state.pairings.find(item => item.serverId === meta.serverId);
  if (!pairing || (pairing.member && meta.you?.kind !== "member")) return;
  const me = team && "me" in team ? team.me : undefined;
  if (meta.you?.kind === "member" ? meta.you.memberId !== me?.memberId : !!me) return;
  return JSON.stringify([meta.serverId, pairing.deviceId, me?.memberId, me?.canEnrollDevices, me?.role]);
}

export function DesktopEnrollments() {
  const meta = usePart("meta");
  const target = useApp(settingsTarget);
  const scope = useApp(scopeOf);
  const demo = useApp(state => state.hostedDemo);
  const visible = useAppActive(useOnShow(true, true));
  if (!visible || !target || demo) return null;
  return <View>
    <Label>Your desktops</Label>
    {scope && meta ? <Inventory key={scope} scope={scope} host={meta.name} serverId={meta.serverId} /> :
      <Group><Row title="Desktop enrollment" subtitle={meta?.serverId === target && !meta.capabilities.includes(capability)
        ? "Update Botkins on " + meta.name + " to manage your desktops here."
        : "Reconnect to the selected computer to check your desktops."} subtitleLines={0} /></Group>}
  </View>;
}

function Inventory({ scope, host, serverId }: { scope: string; host: string; serverId: string }) {
  const bots = useBots();
  const primary = useApp(state => state.pairing?.serverId ?? null);
  const team = usePart("team");
  const [devices, setDevices] = useState<DesktopEnrollment[]>();
  const [busy, setBusy] = useState(true);
  const active = useRef(false);
  const generation = useRef(0);
  const load = useCallback(async (revoke?: string) => {
    if (!active.current || scopeOf(useApp.getState()) !== scope) return;
    const request = ++generation.current;
    setBusy(true);
    const result = await attempt(revoke
      ? api["link.device.enrollment"]("revoke", serverId, revoke)
      : api["link.device.enrollment"]("list", serverId));
    if (generation.current !== request || scopeOf(useApp.getState()) !== scope) return;
    setDevices(result);
    setBusy(false);
  }, [scope, serverId]);
  useEffect(() => {
    active.current = true;
    void load();
    return () => {
      active.current = false;
      generation.current++;
    };
  }, [load]);

  function confirm(device: DesktopEnrollment) {
    Alert.alert("Revoke enrollment for " + device.name + "?",
      "This ends the desktop’s sessions with " + host + " and stops Calendar requests. It stays paired and can reconnect. Enroll again on the desktop to allow new requests.",
      [{ text: "Cancel", style: "cancel" }, { text: "Revoke", style: "destructive", onPress: () => void load(device.id) }]);
  }
  function status(device: DesktopEnrollment) {
    const connection = device.connected ? "Connected" : "Offline";
    if (!device.enrolled) return connection + " · Paired only";
    const lines = [connection + " · Enrolled"];
    if (device.platform === "darwin" && device.connected) {
      if (device.calendarBots) {
        const names = device.calendarBots.map(raw => bots.find(bot => bot.id === idForHost(serverId, raw, primary)
          && (!bot.hostId || bot.hostId === serverId))?.name ?? "A bot");
        lines.push(names.length ? names.join(", ") + " can request Calendar additions. Approve each on this Mac." : "No bots can request Calendar additions.");
      } else lines.push("Check Calendar sharing on this Mac.");
    }
    return lines.join("\n");
  }

  return <View style={{ gap: space.sm }}>
    <Group>
      <Row title={host} subtitle={team && "me" in team && !team.me.canEnrollDevices
        ? "Ask the host owner to allow you to enroll your own desktop."
        : "Enroll on the desktop. On macOS 14 or later, choose which bots may ask to add Calendar events."} subtitleLines={0} />
      {devices?.map(device => <View key={device.id}>
        <Row leading={<IconTile icon={Monitor} />} title={device.name} subtitle={status(device)} subtitleLines={0} />
        {device.enrolled && <Row title={"Revoke enrollment for " + device.name} tone="danger" disabled={busy} onPress={() => confirm(device)} />}
      </View>)}
      {!busy && !devices?.length && <Row title={devices ? "No desktops paired" : "Couldn’t check desktops"} />}
      <Row title={busy ? "Checking…" : "Check again"} tone="accent" disabled={busy} onPress={() => void load()} />
    </Group>
    {!!devices?.length && <T variant="footnote" color="muted" style={{ paddingHorizontal: space.xs }}>
      Review Calendar access on the Mac in Settings › Computers. Enrollment alone grants no access. Mail and Messages stay private.
    </T>}
  </View>;
}
