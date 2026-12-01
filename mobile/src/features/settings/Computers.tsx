// Settings › Computers, the fleet: every computer this phone reaches in one list, with its state,
// role, bots, version and update, and "Update all" over the ones whose updates are the owner's and
// can be installed from here. A row opens the computer's page (Host.tsx). Then the unified view,
// the order and primary host, the computers saved in the profile, this computer's phones and
// gadgets, and the ways to add one. The plain logic is fleet.ts.
import { router } from "expo-router";
import { ArrowDown, ArrowUp, Download, Layers, Monitor, Plus, QrCode, Star, UserPlus, Users } from "lucide-react-native";
import { useState } from "react";
import { Alert, View } from "react-native";
import { moveComputer, orderedComputers } from "@/state/computers";
import { installAll } from "@/state/fleet";
import { usePart } from "@/state/hooks";
import { setUnifiedHostIncluded, setUnifiedHosts } from "@/state/link";
import { setPrefs, usePrefs } from "@/state/prefs";
import { selectProfileHost, useProfile, useProfileHosts } from "@/state/profile";
import { useApp } from "@/state/store";
import { brand, Button, Group, IconButton, IconTile, Label, Page, radius, Row, space, T, useTheme } from "@/ui";
import { addComputer } from "@/features/home/computers";
import { profileHostSubtitle } from "@/features/profile/profileLogic";
import { Devices } from "./Devices";
import { HostChips, HostRow } from "./FleetRows";
import { fleetSummary, updateAllTargets } from "./fleet";
import { PairDeviceSheet } from "./PairDeviceSheet";
import { useFleetHosts, useFleetUpdates, useHostMetas } from "./useFleet";

export default function Computers() {
  const { colors } = useTheme();
  const pairings = useApp((state) => state.pairings);
  const unifiedStatuses = useApp((state) => state.unifiedHosts);
  const profile = useProfile((state) => state.session);
  const directoryHosts = useProfileHosts();
  const profilePairings = useProfile((state) => state.pairings);
  const boundLocal = useProfile((state) => state.boundLocal);
  const order = usePrefs((prefs) => prefs.computerOrder);
  const primary = usePrefs((prefs) => prefs.primaryHost);
  const unifiedPref = usePrefs((prefs) => prefs.unifiedHosts);
  const excludedUnified = usePrefs((prefs) => prefs.excludedUnifiedHosts);
  const meta = usePart("meta");
  const owner = meta?.you?.kind !== "member";
  const [editing, setEditing] = useState(false);
  const [pairOpen, setPairOpen] = useState(false);
  const hosts = useFleetHosts();
  const metas = useHostMetas();
  const pairableHosts = hosts
    .filter((host) => !host.member && host.state === "online")
    .map((host) => ({ id: host.id, name: host.name, capabilities: metas[host.id]?.capabilities }));
  const { updates, results } = useFleetUpdates(hosts);
  const summary = fleetSummary(hosts, updates);
  const targets = updateAllTargets(hosts, updates, results);
  const ordered = orderedComputers(pairings, directoryHosts, order);
  const ids = ordered.map((host) => host.serverId);
  // Saved in the profile and not paired on this phone: they open by enrolling, not on a page.
  const elsewhere = directoryHosts.filter((host) => !pairings.some((pairing) => pairing.serverId === host.serverId));
  const statusById = new Map(unifiedStatuses.map((h) => [h.id, h]));

  const updateAll = () => {
    const names = targets.map((id) => hosts.find((host) => host.id === id)?.name ?? "Computer");
    Alert.alert(
      targets.length === 1 ? "Update Botkins on " + names[0] + "?" : "Update " + targets.length + " computers?",
      (targets.length === 1 ? "It restarts" : names.join(", ") + " restart") + " to install. Their bots stop for a moment and pick up where they were.",
      [
        { text: "Cancel", style: "cancel" },
        { text: "Update and restart", onPress: () => installAll(targets) },
      ],
    );
  };

  return (
    <Page title="Computers">
      <View style={{ gap: space.md, padding: space.lg, borderRadius: radius.lg, backgroundColor: colors.surface }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.md }}>
          <IconTile icon={Layers} color={brand.fern} size={40} />
          <View style={{ flex: 1, minWidth: 0 }}>
            <T variant="headline" numberOfLines={1}>
              {hosts.length === 1 ? hosts[0]!.name : "All computers"}
            </T>
            <T variant="footnote" color="muted">
              {summary.line}
            </T>
          </View>
        </View>
        {hosts.length > 1 && <HostChips hosts={hosts} />}
        {owner && summary.ready > 0 && (
          <Button title={targets.length > 1 ? "Update all" : "Update"} icon={Download} wide disabled={targets.length === 0} onPress={updateAll} />
        )}
      </View>

      <View>
        <Label>{hosts.length === 1 ? "Computer" : "Computers"}</Label>
        <Group>
          {hosts.map((host) => (
            <HostRow key={host.id} host={host} update={updates[host.id]} result={results[host.id]} onPress={() => router.push({ pathname: "/settings/host/[id]", params: { id: host.id } })} />
          ))}
        </Group>
      </View>

      {pairings.length >= 2 && (
        <View>
          <Label>Unified view</Label>
          <Group>
            <Row
              leading={<IconTile icon={Layers} color={brand.fern} />}
              title="Operate all bots in one view"
              subtitle="Bring bots, chats, notifications and approvals from connected computers together."
              subtitleLines={3}
              toggled={unifiedPref}
              onToggle={(next) => setUnifiedHosts(next)}
            />
            {unifiedPref &&
              pairings.map((p) => {
                const status = statusById.get(p.serverId);
                const included = !excludedUnified.includes(p.serverId);
                return (
                  <Row
                    key={"inc:" + p.serverId}
                    leading={<IconTile icon={p.member ? Users : Monitor} color={p.member ? brand.clay : brand.tide} />}
                    title={p.name || (p.member ? "Team" : "Computer")}
                    subtitle={!included ? "Excluded from unified view" : status?.state === "online" ? "Connected" : status?.state === "connecting" ? "Connecting…" : "Offline"}
                    toggled={included}
                    onToggle={(next) => setUnifiedHostIncluded(p.serverId, next)}
                  />
                );
              })}
          </Group>
        </View>
      )}

      {ordered.length > 1 && (
        <View style={{ gap: space.sm }}>
          {editing && (
            <Group>
              {ordered.map((host, index) => {
                const id = host.serverId;
                const name = host.name || (host.member ? "Team" : "Computer");
                const enrolled = pairings.some((item) => item.serverId === id) || !!profilePairings[id] || boundLocal.includes(id);
                return (
                  <Row
                    key={id}
                    leading={<IconTile icon={host.member ? Users : Monitor} color={host.member ? brand.clay : brand.tide} />}
                    title={name}
                    subtitle={id === primary ? "Primary host" : undefined}
                    trailing={
                      <View style={{ flexDirection: "row" }}>
                        <IconButton icon={Star} label={(primary === id ? "Unset " : "Set ") + name + " as primary host"} disabled={!enrolled} color={primary === id ? colors.accentText : colors.muted} onPress={() => setPrefs({ primaryHost: primary === id ? null : id })} />
                        <IconButton icon={ArrowUp} label={"Move " + name + " up"} disabled={index === 0} onPress={() => setPrefs({ computerOrder: moveComputer(ids, index, -1) })} />
                        <IconButton icon={ArrowDown} label={"Move " + name + " down"} disabled={index === ids.length - 1} onPress={() => setPrefs({ computerOrder: moveComputer(ids, index, 1) })} />
                      </View>
                    }
                  />
                );
              })}
            </Group>
          )}
          <Button title={editing ? "Done" : "Edit order"} variant="secondary" onPress={() => setEditing(!editing)} />
          {editing && (
            <T variant="footnote" color="muted" style={{ paddingHorizontal: space.xs }}>
              Use the arrows to reorder. Star one to open it when Botkins starts.
            </T>
          )}
        </View>
      )}

      {!!profile && elsewhere.length > 0 && (
        <View>
          <Label>In your profile</Label>
          <Group>
            {elsewhere.map((host) => {
              const enrolled = !!profilePairings[host.serverId] || boundLocal.includes(host.serverId);
              const selectable = host.hosts.length > 0;
              return (
                <Row
                  key={host.serverId}
                  leading={<IconTile icon={host.member ? Users : Monitor} color={host.member ? brand.clay : brand.tide} />}
                  title={host.name || (host.member ? "Team" : "Computer")}
                  subtitle={profileHostSubtitle(host, false, enrolled)}
                  subtitleLines={2}
                  chevron={selectable}
                  disabled={!selectable}
                  onPress={selectable ? () => void selectProfileHost(host) : undefined}
                />
              );
            })}
          </Group>
        </View>
      )}

      {owner && <Devices label="Phones and gadgets" />}

      <Group>
        {pairableHosts.length > 0 && (
          <Row
            leading={<IconTile icon={QrCode} color={brand.fern} />}
            title="Pair a new device"
            subtitle={pairableHosts.length === 1 ? "Show QR code or link for " + pairableHosts[0]!.name : "Show a QR code or link for another phone or computer"}
            subtitleLines={2}
            chevron
            onPress={() => setPairOpen(true)}
          />
        )}
        <Row leading={<IconTile icon={QrCode} color={brand.tide} />} title="Connect a computer" chevron onPress={addComputer} />
        <Row leading={<IconTile icon={UserPlus} color={brand.clay} />} title="Join a team" chevron onPress={() => router.push("/join")} />
        <Row leading={<IconTile icon={Plus} color={colors.ink2} />} title="Set up a new Botkins" subtitle="Mac, Windows, Linux or Azure" chevron onPress={() => router.push("/setup")} />
      </Group>
      <PairDeviceSheet visible={pairOpen} hosts={pairableHosts} onClose={() => setPairOpen(false)} />
    </Page>
  );
}
