import * as Application from "expo-application";
import * as Updates from "expo-updates";
import Constants from "expo-constants";
import { Image } from "expo-image";
import { router } from "expo-router";
import { useEffect, useState } from "react";
import { Pressable, View } from "react-native";
import type { Calls } from "@/link/types";
import { resourceRows } from "../../../../desktop/src/shared/hostResources";
import { useCapability, useHostCapability, useHostMember, useMember, useOnline, usePart } from "@/state/hooks";
import * as Clipboard from "expo-clipboard";
import { crashText } from "@/state/crashNote";
import { useEnergySwitch } from "@/state/energy";
import { clearLastCrash, readLastCrash } from "@/state/lastCrash";
import { api, attempt, callHost } from "@/state/link";
import { showToast, useApp } from "@/state/store";
import { setTelemetryEnabled, useTelemetry } from "@/state/telemetry";
import { Button, Group, Label, MascotPair, More, Page, Row, space, T, useTheme } from "@/ui";
import { platformName } from "./computer";
import { capitalize } from "./shared";

const WORDMARK = require("../../../assets/images/wordmark.png");
const WORDMARK_DARK = require("../../../assets/images/wordmark-dark.png");

function ComputerResources() {
  const [view, setView] = useState<ReturnType<Calls["hostResources"]>>();
  const [pending, setPending] = useState(false);
  const rows = view && resourceRows(view);
  async function refresh() {
    setPending(true);
    try { setView(await attempt(api.hostResources())); }
    finally { setPending(false); }
  }
  return <View>
    <Label>Computer resources</Label>
    <Group>
      <Row title={pending ? "Loading…" : view ? "Refresh" : "Show resources"} disabled={pending}
        onPress={() => void refresh()} subtitle={rows?.summary || "Commands running on this computer"} subtitleLines={4} />
      {rows && !rows.jobs.length && <Row title="No recent commands." />}
      {rows?.jobs.map(job => <Row key={job.id} title={job.title} titleLines={2} value={job.state} subtitle={job.detail} subtitleLines={5} />)}
      {view && <Row title={view.isolation} titleLines={3} />}
    </Group>
  </View>;
}

/** The app's name, its version, and the computer's. */
export default function About() {
  const { dark } = useTheme();
  const meta = usePart("meta");
  const version = Application.nativeApplicationVersion ?? Constants.expoConfig?.version;
  const build = Application.nativeBuildVersion;
  const online = useOnline();
  const energyOn = useEnergySwitch((state) => state.on);
  // What the computer's app runs on (its Settings › About). An older computer, or one out of reach, shows only its version.
  const [info, setInfo] = useState<ReturnType<Calls["appInfo"]>>();
  // The last error nothing in the app caught, or that stopped a screen, if the phone kept one.
  const [crash, setCrash] = useState(readLastCrash);
  // Usage and diagnostics: this phone's switch and ids, and the computer's Device ID (the owner's only).
  const telemetry = useTelemetry();
  const member = useMember();
  const target = useApp(s => s.unified ? s.settingsHostId ?? s.pairing?.serverId : s.pairing?.serverId);
  const resources = useHostCapability("host-resources-v1", target);
  const targetMember = useHostMember(target);
  const hostTelemetry = useCapability("telemetry-v1") && !member;
  const [hostIds, setHostIds] = useState<ReturnType<Calls["telemetryStatus"]>>();
  useEffect(() => {
    if (!online || !hostTelemetry) return;
    let live = true;
    void api.telemetryStatus().then((answer) => live && setHostIds(answer), () => {});
    return () => {
      live = false;
    };
  }, [online, hostTelemetry]);
  const copy = (what: string, value: string) => void Clipboard.setStringAsync(value).then(() => showToast(what + " copied", "success"));
  const toggle = async (on: boolean) => {
    setTelemetryEnabled(on);
    // Each computer the person owns hears it too (not one they joined as a member). The computer decides: one
    // turned off on the computer itself, or locked off by its environment or config, stays off.
    const { pairings, pairing: active } = useApp.getState();
    const owned = pairings.filter((pairing) => !pairing.member);
    const answers = await Promise.allSettled(owned.map((pairing) => callHost<ReturnType<Calls["setTelemetry"]>>(pairing.serverId, "setTelemetry", on)));
    const mine = owned.findIndex((pairing) => pairing.serverId === active?.serverId);
    const answer = mine >= 0 ? answers[mine] : undefined;
    if (answer?.status === "fulfilled") setHostIds(answer.value);
    else if (hostTelemetry) void api.telemetryStatus().then(setHostIds, () => {});
    const stayedOff = answers.some((result) => on && result.status === "fulfilled" && !result.value.enabled);
    if (stayedOff) showToast("Sharing stays off on a computer that was turned off there", "info");
  };
  useEffect(() => {
    if (!online) return;
    let live = true;
    void api.appInfo().then((answer) => live && setInfo(answer), () => {});
    return () => {
      live = false;
    };
  }, [online]);
  return (
    <Page quietLink>
      <View style={{ alignItems: "center", gap: space.lg, paddingBottom: space.md }}>
        <MascotPair size={128} />
        <Image source={dark ? WORDMARK_DARK : WORDMARK} style={{ width: 200, height: 68 }} contentFit="contain" accessibilityLabel="Botkins" accessible />
        {!!version && (
          <Pressable
            onLongPress={() => router.push("/settings/diagnostics")}
            accessibilityRole="button"
            accessibilityHint="Hold to open Diagnostics"
          >
            <T variant="subhead" color="muted" center>
              {"Version " + version + (build && build !== version ? " (" + build + ")" : "")}
            </T>
          </Pressable>
        )}
      </View>
      {Updates.isEnabled && (
        <Group>
          <Row title="Phone updates" value={Updates.channel === "beta" ? "Beta" : Updates.channel === "production" ? "Production" : "Unknown"} />
          <Row title="Running" value={Updates.isEmbeddedLaunch ? "Built in" : Updates.updateId?.slice(0, 8)}
            subtitle={Updates.isEmergencyLaunch ? "Recovered with the built-in version" : undefined} />
          <Row title="Runtime" value={Updates.runtimeVersion?.slice(-12)} />
        </Group>
      )}
      {meta && (
        <Group>
          <Row title="Your computer" value={capitalize(meta.app) + " " + meta.version} />
        </Group>
      )}
      {crash && (
        <>
          <Label>{crash.kind === "error" ? "Last error" : "Last screen that failed"}</Label>
          <Group>
            <View style={{ padding: space.lg, gap: space.sm }}>
              <T variant="footnote" color="muted">
                {new Date(crash.at).toLocaleString() + (crash.version ? " · version " + crash.version : "")}
              </T>
              <T variant="callout" selectable>
                {crash.message}
              </T>
              {!!crash.stack && (
                <T variant="caption" color="faint" selectable numberOfLines={10}>
                  {crash.stack}
                </T>
              )}
            </View>
          </Group>
          <View style={{ flexDirection: "row", gap: space.sm }}>
            <Button title="Copy details" variant="secondary" style={{ flex: 1 }} onPress={() => void Clipboard.setStringAsync(crashText(crash)).then(() => showToast("Copied", "success"))} />
            <Button
              title="Clear"
              variant="secondary"
              style={{ flex: 1 }}
              onPress={() => {
                clearLastCrash();
                setCrash(null);
              }}
            />
          </View>
        </>
      )}
      {telemetry.loaded && (
        <View>
          <Label>Privacy</Label>
          <Group>
            <Row
              title="Share usage and diagnostics"
              subtitle="Features used, time open, errors, crashes and hangs"
              subtitleLines={2}
              toggled={telemetry.enabled}
              onToggle={toggle}
            />
          </Group>
          <T variant="footnote" color="muted" style={{ marginTop: space.sm, paddingHorizontal: space.xs }}>
            Never what you or your bots write, or names, file names, emails or addresses.
          </T>
        </View>
      )}
      <More title="Details">
        {telemetry.loaded && (
          <View>
            <Group>
              <Row title="Object ID" subtitle={telemetry.objectId} subtitleLines={2} value="Copy" onPress={() => copy("Object ID", telemetry.objectId)} />
              <Row title="Device ID" subtitle={telemetry.deviceId + " · this phone"} subtitleLines={2} value="Copy" onPress={() => copy("Device ID", telemetry.deviceId)} />
              {!!hostIds && <Row title="Computer's Device ID" subtitle={hostIds.deviceId + (hostIds.enabled ? "" : " · sharing off")} subtitleLines={2} value="Copy" onPress={() => copy("Device ID", hostIds.deviceId)} />}
            </Group>
            <T variant="footnote" color="muted" style={{ marginTop: space.sm, paddingHorizontal: space.xs }}>
              The IDs are random. They go with usage and diagnostics.
            </T>
          </View>
        )}
        {!!(info?.platform || info?.electron || info?.chrome) && (
          <Group>
            {!!info.platform && <Row title="Platform" value={platformName(info.platform)} />}
            {!!info.electron && <Row title="Electron" value={info.electron} />}
            {!!info.chrome && <Row title="Chromium" value={info.chrome} />}
          </Group>
        )}
        {online && !targetMember && (resources ? <ComputerResources key={target} /> :
          <T variant="footnote" color="muted">Update the app on your computer to see computer resources.</T>)}
        <Group>
          <Row title="Energy readout" value={energyOn ? "On" : "Off"} chevron onPress={() => router.push("/settings/energy")} />
          <Row title="Diagnostics" subtitle="Push keys and Live Activity decryption" chevron onPress={() => router.push("/settings/diagnostics")} />
        </Group>
      </More>
    </Page>
  );
}
