// Settings › About › Diagnostics: inspects BotkinsKeychainGroup "app.botkins.push" accounts,
// probes the connected computer with `link.push.sealTest`, tries opening the sealed probe with
// every stored key, and reads the widget extension's last Sealed.open outcome from App Group UserDefaults.
import * as Clipboard from "expo-clipboard";
import { useCallback, useEffect, useState } from "react";
import { Share, View } from "react-native";
import { Activities, type PushKeyDiagnostics } from "../../../modules/botkins-activity";
import { pushKeyOf } from "@/link/client";
import { useOnline } from "@/state/hooks";
import { api, isSavedStorageLocked } from "@/state/link";
import { expectedPushKeys, syncPushKeysNow, usePush } from "@/state/push";
import { hasPushKeyMaterial, pushKeyFingerprint } from "@/state/pushKeys";
import { showToast, useApp } from "@/state/store";
import { Button, Group, Label, Page, Row, space } from "@/ui";
import {
  diagnosticVerdict,
  expectedKeyPresence,
  misplacedPushAccounts,
  osStatusLabel,
  type PushDiagnosticReport,
  serializePushDiagnosticReport,
} from "./diagnostics";

export default function Diagnostics() {
  const online = useOnline();
  const push = usePush();
  const pairing = useApp((state) => state.pairing);
  const booted = useApp((state) => state.booted);
  const [running, setRunning] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [report, setReport] = useState<PushDiagnosticReport | null>(null);

  const run = useCallback(async () => {
    setRunning(true);
    try {
      const state = useApp.getState();
      const pushNow = usePush.getState();
      const active = state.pairing;
      const phoneFingerprint = active && hasPushKeyMaterial(active) ? pushKeyFingerprint(pushKeyOf(active)) : null;
      let hostSealed: string | null = null;
      let hostFingerprint: string | null = null;
      let hostAad: string | null = "botkins-card-v1";
      let hostDeviceId: string | null = null;
      let hostServerId: string | null = null;
      let hostError: string | null = null;

      if (!active) {
        hostError = "No computer is paired.";
      } else if (state.link !== "online") {
        hostError = "Computer is offline.";
      } else {
        try {
          const probe = await api["link.push.sealTest"]();
          hostSealed = probe.sealed;
          hostFingerprint = probe.fingerprint;
          hostAad = probe.aad;
          hostDeviceId = probe.deviceId;
          hostServerId = probe.serverId;
        } catch (error) {
          hostError = error instanceof Error ? error.message : String(error);
        }
      }

      let nativeResult: PushKeyDiagnostics | null = null;
      if (typeof Activities?.diagnosePushKeys === "function") {
        try {
          nativeResult = await Activities.diagnosePushKeys(hostSealed, hostAad, hostFingerprint);
        } catch (error) {
          hostError = hostError ?? (error instanceof Error ? error.message : String(error));
        }
      }

      setReport({
        ranAt: Date.now(),
        pushState: {
          wanted: pushNow.wanted,
          status: pushNow.status,
          problem: pushNow.problem,
          booted: state.booted,
          storageLocked: isSavedStorageLocked(),
          lastKeySyncError: pushNow.lastKeySyncError,
          lastKeySyncAt: pushNow.lastKeySyncAt,
        },
        hostProbe: {
          hostName: state.parts.meta?.name ?? active?.name ?? "Your computer",
          phoneServerId: active?.serverId ?? null,
          phoneDeviceId: active?.deviceId ?? null,
          phoneFingerprint,
          hostServerId,
          hostDeviceId,
          hostFingerprint,
          aad: hostAad,
          error: hostError,
        },
        native: nativeResult,
        expected: expectedPushKeys(),
      });
    } finally {
      setRunning(false);
    }
  }, []);

  useEffect(() => {
    void run();
  }, [run, online, pairing?.serverId, pairing?.deviceId]);

  const syncKeys = async () => {
    setSyncing(true);
    try {
      const result = await syncPushKeysNow();
      if (result.ok) showToast("Push keys synced", "success");
      else showToast(result.error ?? "Push key sync failed", "error");
      await run();
    } finally {
      setSyncing(false);
    }
  };

  const verdict = report ? diagnosticVerdict(report) : null;
  const native = report?.native ?? null;
  const accounts = native?.accounts ?? [];
  const misplaced = misplacedPushAccounts(native);
  const widget = native?.widget;
  const json = () => (report ? serializePushDiagnosticReport(report) : "{}");

  return (
    <Page title="Diagnostics">
      <View>
        <Label>Summary</Label>
        <Group>
          <Row
            title="Live Activity decryption"
            subtitle={verdict?.note ?? "Checking keychain and connected computer…"}
            subtitleLines={3}
            value={running ? "Checking…" : (verdict?.value ?? "...")}
          />
          <Row
            title="Notifications on phone"
            subtitle={
              `wanted=${String(push.wanted)} · booted=${String(booted)} · locked=${String(isSavedStorageLocked())}` +
              (push.lastKeySyncError ? ` · sync error: ${push.lastKeySyncError}` : "")
            }
            subtitleLines={3}
            value={push.status}
          />
          {!!push.problem && <Row title="Push setup note" subtitle={push.problem} subtitleLines={3} />}
        </Group>
      </View>

      {report && (
        <>
          <View>
            <Label>Host probe (link.push.sealTest)</Label>
            <Group>
              <Row title="Computer" value={report.hostProbe.hostName} />
              {report.hostProbe.error ? (
                <Row title="Probe error" subtitle={report.hostProbe.error} subtitleLines={3} />
              ) : (
                <>
                  <Row
                    title="Host serverId"
                    subtitle={
                      report.hostProbe.hostServerId && report.hostProbe.phoneServerId && report.hostProbe.hostServerId !== report.hostProbe.phoneServerId
                        ? `Phone pairing has ${report.hostProbe.phoneServerId}`
                        : "Matches phone pairing"
                    }
                    value={report.hostProbe.hostServerId ?? "none"}
                  />
                  <Row
                    title="Host deviceId"
                    subtitle={
                      report.hostProbe.hostDeviceId && report.hostProbe.phoneDeviceId && report.hostProbe.hostDeviceId !== report.hostProbe.phoneDeviceId
                        ? `Phone pairing has ${report.hostProbe.phoneDeviceId}`
                        : "Matches phone pairing"
                    }
                    value={report.hostProbe.hostDeviceId ?? "none"}
                  />
                  <Row
                    title="Key fingerprint"
                    subtitle={`Phone derived: ${report.hostProbe.phoneFingerprint ?? "none"} · AAD: ${report.hostProbe.aad ?? ""}`}
                    subtitleLines={2}
                    value={
                      (report.hostProbe.hostFingerprint ?? "none") +
                      (report.hostProbe.hostFingerprint && report.hostProbe.phoneFingerprint
                        ? report.hostProbe.hostFingerprint === report.hostProbe.phoneFingerprint
                          ? " (match)"
                          : " (mismatch)"
                        : "")
                    }
                  />
                  {native && (
                    <Row
                      title="Open probe with keychain"
                      subtitle={
                        native.probe.matchedAccount
                          ? `Opened by ${native.probe.matchedAccount} (${native.probe.matchedFingerprint ?? ""})`
                          : (native.probe.detail ?? "No stored key opened the probe")
                      }
                      subtitleLines={2}
                      value={native.probe.outcome}
                    />
                  )}
                </>
              )}
            </Group>
          </View>

          <View>
            <Label>Keychain (app.botkins.push)</Label>
            <Group>
              {native ? (
                <>
                  <Row title="BotkinsKeychainGroup" subtitle={native.keychainGroup || "(missing in Info.plist)"} subtitleLines={2} />
                  <Row title="Keychain status" value={osStatusLabel(native.status)} />
                  {accounts.length ? (
                    accounts.map((entry, index) => {
                      const flags: string[] = [];
                      if (entry.matchesHostFingerprint) flags.push("host fp match");
                      if (entry.opened && entry.probeValid) flags.push("opened probe");
                      else if (entry.opened) flags.push("opened, bad json");
                      const statusWord = entry.opened && entry.probeValid ? "ok" : entry.matchesHostFingerprint ? "fp match" : entry.byteCount === 32 ? "stored" : "bad len";
                      return (
                        <Row
                          key={entry.account + ":" + index}
                          title={entry.account || "(empty account)"}
                          subtitle={
                            `fp ${entry.fingerprint || "none"} · ${entry.byteCount} B` +
                            (entry.accessible ? ` · ${entry.accessible}` : "") +
                            (flags.length ? ` · ${flags.join(", ")}` : "")
                          }
                          subtitleLines={3}
                          value={statusWord}
                        />
                      );
                    })
                  ) : (
                    <Row title="No accounts found" subtitle="BotkinsKeychainGroup has no app.botkins.push entries." subtitleLines={2} />
                  )}
                  {misplaced.map((entry, index) => (
                    <Row
                      key={"misplaced-" + index}
                      title={"Outside group: " + (entry.account || "(empty)")}
                      subtitle={`group ${entry.accessGroup} · fp ${entry.fingerprint || "none"}`}
                      subtitleLines={2}
                      value="wrong group"
                    />
                  ))}
                </>
              ) : (
                <Row title="Native module unavailable" subtitle="Run on iOS to inspect BotkinsKeychainGroup." />
              )}
            </Group>
          </View>

          <View>
            <Label>Expected keys on this phone</Label>
            <Group>
              {report.expected.length ? (
                report.expected.map((item) => (
                  <Row
                    key={item.account}
                    title={item.account}
                    subtitle={`device ${item.deviceId} · fp ${item.fingerprint}`}
                    subtitleLines={2}
                    value={expectedKeyPresence(item, accounts)}
                  />
                ))
              ) : (
                <Row title="No pairings with key material" />
              )}
            </Group>
          </View>

          <View>
            <Label>Widget extension (Sealed.open)</Label>
            <Group>
              <Row title="App Group" subtitle={native?.appGroup ?? "group.app.botkins.mobile"} />
              {widget ? (
                <>
                  <Row
                    title="Last outcome"
                    subtitle={
                      (widget.detail ? widget.detail + " · " : "") +
                      `recorded ${new Date(widget.at).toLocaleTimeString()}`
                    }
                    subtitleLines={2}
                    value={widget.outcome}
                  />
                  <Row
                    title="Widget keychain read"
                    subtitle={
                      `group ${widget.keychainGroup || "(missing)"}` +
                      (widget.rawItemCount !== undefined && widget.rawItemCount !== widget.keyCount ? ` · ${widget.rawItemCount} raw items` : "")
                    }
                    subtitleLines={2}
                    value={`${widget.keyCount} key${widget.keyCount === 1 ? "" : "s"} · ${osStatusLabel(widget.status)}`}
                  />
                  {!!widget.matchedAccount && (
                    <Row title="Matched key" subtitle={widget.matchedAccount} value={widget.matchedFingerprint ?? ""} />
                  )}
                  {(widget.accounts ?? []).map((item, index) => (
                    <Row key={"w-" + item.account + index} title={"Widget sees: " + item.account} value={"fp " + item.fingerprint} />
                  ))}
                </>
              ) : (
                <Row
                  title="No widget read yet"
                  subtitle="View or update a Live Activity on this build, then tap Run again."
                  subtitleLines={2}
                />
              )}
            </Group>
          </View>
        </>
      )}

      <View style={{ flexDirection: "row", gap: space.sm }}>
        <Button title={running ? "Checking…" : "Run again"} style={{ flex: 1 }} disabled={running} onPress={() => void run()} />
        <Button title={syncing ? "Syncing…" : "Sync push keys"} variant="secondary" style={{ flex: 1 }} disabled={syncing} onPress={() => void syncKeys()} />
      </View>
      <View style={{ flexDirection: "row", gap: space.sm }}>
        <Button title="Copy JSON" variant="secondary" style={{ flex: 1 }} disabled={!report} onPress={() => void Clipboard.setStringAsync(json()).then(() => showToast("Copied", "success"))} />
        <Button title="Share" variant="secondary" style={{ flex: 1 }} disabled={!report} onPress={() => void Share.share({ message: json() }).catch(() => {})} />
      </View>
    </Page>
  );
}
