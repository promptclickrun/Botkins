// A computer's page, the same for every computer in Settings › Computers: its state and bots, Update
// and Control screen, its version and updates, its name and addresses, Screen, what Botkins on it
// does when its window is closed, then Storage, its devices and Unpair. Its own calls go over its own
// link (`callHost`), so this page never changes which computer the rest of Settings is for; Storage is
// a page of that computer's Settings, so it opens only for it. `/settings/desktop` (the old Running
// page) is this page for the computer Settings is for.
import { router, useLocalSearchParams } from "expo-router";
import { Archive, Download, FlaskConical, History, MonitorCog, HardDrive, Pencil, QrCode, RefreshCw, ScreenShare, Undo2, Unplug, Zap, ArrowRightLeft } from "lucide-react-native";
import { useState } from "react";
import { Alert, View } from "react-native";
import { checkHostUpdate, dismissHostUpdateCopy, installHostUpdate, setHostUpdateAuto, setHostUpdatePreview } from "@/state/fleet";
import { renameComputer, setSettingsHost, unpair, wake } from "@/state/link";
import { showToast, useApp } from "@/state/store";
import { Badge, brand, Button, Dot, Group, IconTile, Loading, Page, Row, space, T, useTextPrompt, useTheme } from "@/ui";
import { switchTo } from "@/features/home/computers";
import { ScreenAccess } from "@/features/remote/ScreenAccess";
import { Devices } from "./Devices";
import { modelPicker } from "./directory";
import { HostComputerUse } from "./HostComputerUse";
import { hostLine, resultLine, stateLabel, stateTone, updateBadge } from "./fleet";
import { HostDock } from "./HostDock";
import { HostConnection, HostRunning } from "./HostRunning";
import { PairDeviceSheet } from "./PairDeviceSheet";
import { linkLabel } from "./shared";
import { copyLine, goBackQuestion, installQuestion, lastLine, previewLine, UPDATE_CAPABILITY, updateBusy, updateLine } from "./updates";
import { useFleetHosts, useFleetUpdates, useHostMeta } from "./useFleet";

const messageOf = (error: unknown) => (error instanceof Error && error.message ? error.message : "That didn't work. Try again.");

/** `/settings/host/[id]`: the page of the computer the route names. */
export default function Host() {
  const { id } = useLocalSearchParams<{ id: string }>();
  // Keyed by the computer: nothing of one computer's page (a held switch, an update, a busy row) shows on another's.
  return <HostPage key={id} id={id} />;
}

/** The page of the computer `id`. */
export function HostPage({ id }: { id: string }) {
  const { colors } = useTheme();
  const hosts = useFleetHosts();
  const host = hosts.find((item) => item.id === id);
  const { updates, results } = useFleetUpdates(host ? [host] : []);
  const meta = useHostMeta(id);
  const pairing = useApp((state) => state.pairing);
  const link = useApp((state) => state.link);
  const route = useApp((state) => state.route);
  const unified = useApp((state) => state.unified);
  // The computer whose `meta` the phone holds is the one the rest of Settings is for.
  const settingsFor = useApp((state) => state.parts.meta?.serverId ?? state.pairing?.serverId);
  const [working, setWorking] = useState(false);
  const [problem, setProblem] = useState<string>();
  const [pairOpen, setPairOpen] = useState(false);
  const prompt = useTextPrompt();

  if (!host)
    return (
      <Page title="Computer">
        <T variant="callout" color="muted" center style={{ paddingVertical: space.xl }}>
          This computer isn't paired with this phone.
        </T>
      </Page>
    );

  const update = updates[host.id];
  const result = results[host.id];
  const online = host.state === "online";
  const inUse = pairing?.serverId === host.id;
  const owner = !host.member;
  const capable = !!meta?.capabilities.includes(UPDATE_CAPABILITY);
  const badge = updateBadge(host, update);
  const busy = updateBusy(update) || result?.kind === "installing" || result?.kind === "restarting";
  const canInstall = owner && online && update?.status === "available" && update.canInstall && !busy;
  const hostsSettings = settingsFor === host.id;
  /** Opens a page of this computer's settings, pointing Settings at it first when it is for another one. */
  // Pages of a computer's Settings open only for it, so Settings points at this computer first.
  const openFor = (href: "/settings/storage" | "/models/decision" | ReturnType<typeof modelPicker>) => {
    if (!hostsSettings) {
      if (unified) setSettingsHost(host.id);
      else switchTo(host.id);
    }
    router.push(href);
  };
  const stateText = inUse && host.state !== "away" ? linkLabel(link, route) : stateLabel(host.state);

  const install = () => {
    const question = installQuestion(host.name, update?.latest, update?.current, update);
    Alert.alert(question.title, question.message, [
      { text: "Cancel", style: "cancel" },
      { text: "Update and restart", onPress: () => void installHostUpdate(host.id) },
    ]);
  };
  const check = async () => {
    setWorking(true);
    setProblem(undefined);
    try {
      await checkHostUpdate(host.id);
    } catch (error) {
      setProblem(messageOf(error));
    } finally {
      setWorking(false);
    }
  };
  const setAuto = (on: boolean) => void setHostUpdateAuto(host.id, on).catch((error) => setProblem(messageOf(error)));
  const setPreview = (on: boolean) => void setHostUpdatePreview(host.id, on).catch((error) => setProblem(messageOf(error)));
  const dismissCopy = () => void dismissHostUpdateCopy(host.id).catch((error) => setProblem(messageOf(error)));
  const goBack = () => {
    if (!update?.back) return;
    const question = goBackQuestion(host.name, update.back);
    Alert.alert(question.title, question.message, [
      { text: "Cancel", style: "cancel" },
      { text: "Go back", onPress: () => void installHostUpdate(host.id, "goBackAppUpdate") },
    ]);
  };
  const forget = () =>
    Alert.alert(host.member ? "Leave this team?" : "Unpair from " + host.name + "?", host.member ? "This phone will be disconnected from the team." : hosts.length > 1 ? "Your other computers stay paired." : undefined, [
      { text: "Cancel", style: "cancel" },
      { text: host.member ? "Leave" : "Unpair", style: "destructive", onPress: () => void unpair().then(() => router.canGoBack() && router.back()) },
    ]);
  const rename = () =>
    prompt.ask({
      title: "Rename computer",
      message: owner ? "Every phone and computer signed in as you shows the new name." : "The team's name is the owner's. This renames it on this phone only.",
      value: host.name,
      max: 60,
      onSubmit: (next) => {
        if (next === host.name) return;
        void renameComputer(host.id, next)
          .then((done) => showToast(done.synced ? "Renamed on every device" : "Renamed on this phone", "success"))
          .catch((error: unknown) => showToast(messageOf(error), "error"));
      },
    });
  const last = lastLine(update?.last);
  const copied = update ? copyLine(update, host.name) : null;
  const line = problem ?? resultLine(result) ?? updateLine(update);

  return (
    <Page>
      <View style={{ gap: space.sm, alignItems: "center" }}>
        <IconTile icon={MonitorCog} color={host.member ? brand.clay : brand.tide} size={56} />
        <T variant="title1" center accessibilityRole="header" numberOfLines={2}>
          {host.name}
        </T>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }} accessible accessibilityLabel={"Status: " + stateText}>
          <Dot tone={stateTone(host.state)} size={8} />
          <T variant="footnote" color="muted">
            {stateText}
          </T>
        </View>
        {!!hostLine(host, update) && <T variant="footnote" color="muted" center>
          {hostLine(host, update)}
        </T>}
      </View>

      <View style={{ gap: space.sm }}>
        {host.state === "offline" && <Button title="Try again" icon={RefreshCw} size="lg" wide onPress={wake} />}
        {host.state === "away" && <Button title="Use this computer" icon={ArrowRightLeft} size="lg" wide onPress={() => switchTo(host.id)} />}
        {host.state === "revoked" && <Button title="Pair again" icon={QrCode} size="lg" wide onPress={() => router.push("/pair/scan")} />}
        {owner && update?.status === "available" && update.canInstall && <Button title={"Update to " + (update.latest ?? "the latest")} icon={Download} size="lg" wide loading={result?.kind === "installing"} disabled={!canInstall} onPress={install} />}
        {owner && online && <Button title="Pair a new device" icon={QrCode} variant="secondary" wide onPress={() => setPairOpen(true)} />}
        {owner && inUse && online && <Button title="Control screen" icon={ScreenShare} variant="secondary" wide onPress={() => router.push({ pathname: "/remote", params: { computer: host.id } })} />}
      </View>
      <PairDeviceSheet visible={pairOpen} hosts={[{ id: host.id, name: host.name, capabilities: meta?.capabilities }]} initialHostId={host.id} onClose={() => setPairOpen(false)} />

      {online && owner && (
        <View>
          {!capable ? (
            <Group>
              <Row leading={<IconTile icon={RefreshCw} color={colors.ink2} />} title={meta ? "Botkins " + meta.version : "Botkins"} subtitle="Update the app on your computer" subtitleLines={2} />
            </Group>
          ) : !update ? (
            <Loading />
          ) : (
            <View style={{ gap: space.md }}>
              <Group>
                <Row
                  leading={<IconTile icon={Download} color={colors.ink2} />}
                  title={"Botkins " + update.current}
                  subtitle={line || " "}
                  subtitleLines={0}
                  trailing={result?.kind === "failed" ? <Badge label="Failed" tone="danger" /> : badge ? <Badge label={badge.label} tone={badge.tone} /> : undefined}
                />
                {!!last && update.last && <Row leading={<IconTile icon={History} color={update.last.ok ? colors.ink2 : colors.danger} />} title="Last update" subtitle={last} subtitleLines={0} />}
                {typeof update.auto === "boolean" && (
                  <Row leading={<IconTile icon={Zap} color={colors.ink2} />} title="Install updates automatically" subtitle="Restarts to install when its bots are idle" subtitleLines={2} toggled={update.auto} onToggle={setAuto} />
                )}
                {typeof update.preview === "boolean" && (
                  <Row leading={<IconTile icon={FlaskConical} color={colors.ink2} />} title="Preview builds" subtitle={previewLine(update)} subtitleLines={0} toggled={update.preview} disabled={busy} onToggle={setPreview} />
                )}
                {!!copied && (
                  <Row
                    leading={<IconTile icon={Archive} color={update.dataCopy?.state === "failed" ? colors.danger : colors.ink2} />}
                    title="Data copy"
                    subtitle={copied}
                    subtitleLines={0}
                    trailing={update.dataCopy?.state === "failed" ? <Button title="Dismiss" size="sm" variant="secondary" onPress={dismissCopy} /> : undefined}
                  />
                )}
                {!!update.back && !!(update.back.message || update.back.warning) && <Row leading={<IconTile icon={Undo2} color={colors.ink2} />} title="Going back" subtitle={[update.back.message, update.back.warning].filter(Boolean).join(" ")} subtitleLines={0} />}
              </Group>
              {!!update.back?.canInstall && <Button title={"Go back to " + update.back.version} icon={Undo2} variant="secondary" wide disabled={busy} onPress={goBack} />}
              {update.status !== "available" && <Button title="Check for updates" icon={RefreshCw} variant="secondary" wide loading={working} disabled={busy} onPress={() => void check()} />}
            </View>
          )}
        </View>
      )}

      <Group>
        <Row leading={<IconTile icon={Pencil} color={brand.tide} />} title="Name" subtitle={host.name} chevron onPress={rename} />
      </Group>
      {prompt.node}
      <HostConnection key={"connection:" + host.id} serverId={host.id} />

      {owner && <ScreenAccess key={"screen:" + host.id} serverId={host.id} />}

      {owner && <HostRunning key={"running:" + host.id} serverId={host.id} name={host.name} />}

      {owner && <HostDock key={"dock:" + host.id} serverId={host.id} name={host.name} />}

      {owner && host.state !== "away" && <HostComputerUse key={"computer-use:" + host.id} serverId={host.id} name={host.name}
        open={(page) => openFor(page === "model" ? modelPicker("computerUse") : "/models/decision")} />}

      {owner && host.state !== "away" && (
        <Group>
          <Row
            leading={<IconTile icon={HardDrive} color={brand.tide} />}
            title="Storage"
            chevron
            onPress={() => openFor("/settings/storage")}
          />
        </Group>
      )}

      {owner && online && <Devices key={host.id} host={{ id: host.id, capabilities: meta?.capabilities, online }} />}

      {inUse && (
        <Group>
          <Row leading={<IconTile icon={Unplug} color={colors.danger} />} title={host.member ? "Leave team" : "Unpair from " + host.name} titleLines={2} tone="danger" onPress={forget} />
        </Group>
      )}
      {!inUse && host.state !== "away" && (
        <T variant="footnote" color="muted" style={{ paddingHorizontal: space.xs }}>
          To unpair it, turn off “Operate all bots in one view” and use it first.
        </T>
      )}
    </Page>
  );
}
