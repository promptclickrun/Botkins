// Settings › About › Diagnostics: inspects BotkinsKeychainGroup "app.botkins.push" accounts,
// probes the connected computer with `link.push.sealTest`, tries opening the sealed probe with
// every stored key, and compares the app's keys with the copy for Live Activities.
import * as Clipboard from "expo-clipboard";
import { useCallback, useEffect, useRef, useState } from "react";
import { Share, View } from "react-native";
import { Activities, type PushKeyDiagnostics } from "../../../modules/botkins-activity";
import { pushKeyOf } from "@/link/client";
import type { Calls } from "@/link/types";
import { useOnline } from "@/state/hooks";
import { api, callHost, isSavedStorageLocked, pooledEntries } from "@/state/link";
import { expectedPushKeys, syncPushKeysNow, usePush } from "@/state/push";
import { hasPushKeyMaterial, pushKeyFingerprint } from "@/state/pushKeys";
import { showToast, useApp } from "@/state/store";
import { activeSettingsHostId } from "@/state/unified";
import { voiceTrace } from "@/features/voice/live/trace";
import { Button, Group, Label, Page, Row, space } from "@/ui";
import {
  diagnosticVerdict,
  expectedKeyPresence,
  misplacedPushAccounts,
  osStatusLabel,
  type PushDiagnosticReport,
  resolveDiagnosticsHost,
  serializePushDiagnosticReport,
  voiceTraceSummary,
} from "./pushDiagnostics";

export default function Diagnostics() {
  const online = useOnline();
  const push = usePush();
  const pairing = useApp((state) => state.pairing);
  const booted = useApp((state) => state.booted);
  const unified = useApp((state) => state.unified);
  const settingsHostId = useApp((state) => state.settingsHostId);
  const unifiedHosts = useApp((state) => state.unifiedHosts);
  const [running, setRunning] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [report, setReport] = useState<PushDiagnosticReport | null>(null);
  const runIdRef = useRef(0);

  const effectiveHostId = activeSettingsHostId({
    unified,
    settingsHost: settingsHostId,
    primaryHostId: pairing?.serverId ?? null,
  });
  const targetPoolState = unified && effectiveHostId
    ? (unifiedHosts.find((host) => host.id === effectiveHostId)?.state ?? null)
    : null;

  useEffect(() => {
    return () => {
      runIdRef.current += 1;
    };
  }, []);

  const run = useCallback(async () => {
    const runId = ++runIdRef.current;
    setRunning(true);
    try {
      const state = useApp.getState();
      const pushNow = usePush.getState();
      const target = resolveDiagnosticsHost({
        unified: state.unified,
        settingsHostId: state.settingsHostId,
        primaryPairing: state.pairing,
        primaryLink: state.link,
        primaryMetaName: state.parts.meta?.name ?? null,
        pooled: pooledEntries(),
      });
      const active = target.pairing;
      const phoneFingerprint = active && hasPushKeyMaterial(active) ? pushKeyFingerprint(pushKeyOf(active)) : null;
      let hostSealed: string | null = null;
      let hostFingerprint: string | null = null;
      let hostAad: string | null = "botkins-card-v1";
      let hostDeviceId: string | null = null;
      let hostServerId: string | null = null;
      let hostError: string | null = null;

      if (!active) {
        hostError = "No computer is paired.";
      } else if (target.link !== "online") {
        hostError = "Computer is offline.";
      } else {
        try {
          const probe = target.viaPool
            ? await callHost<ReturnType<Calls["link.push.sealTest"]>>(active.serverId, "link.push.sealTest")
            : await api["link.push.sealTest"]();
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
      let nativeError: string | null = null;
      if (typeof Activities?.diagnosePushKeys === "function") {
        try {
          nativeResult = await Activities.diagnosePushKeys(hostSealed, hostAad, hostFingerprint);
        } catch (error) {
          nativeError = error instanceof Error ? error.message : String(error);
        }
      }

      if (runId !== runIdRef.current) return;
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
          hostName: target.hostName,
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
        nativeError,
        expected: expectedPushKeys(),
      });
    } finally {
      if (runId === runIdRef.current) setRunning(false);
    }
  }, []);

  useEffect(() => {
    void run();
  }, [run, online, unified, settingsHostId, targetPoolState, pairing?.serverId, pairing?.deviceId]);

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
  const json = () => (report ? serializePushDiagnosticReport(report, voiceTrace()) : "{}");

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

      <View>
        <Label>Live voice</Label>
        <Group>
          <Row title="Recent calls" subtitle={voiceTraceSummary(voiceTrace())} subtitleLines={3} />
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
              ) : report.nativeError ? (
                <Row title="Keychain read error" subtitle={report.nativeError} subtitleLines={3} />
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
            <Label>Live Activity keys</Label>
            <Group>
              <Row
                title="App Group"
                subtitle={
                  `${native?.appGroup ?? "group.app.botkins.mobile"}` +
                  (native?.widgetSource ? ` · source=${native.widgetSource}` : "") +
                  (typeof native?.widgetKeyCount === "number" ? ` · card keys ${native.widgetKeyCount}` : "") +
                  (native?.bundleVersion ? ` · build ${native.bundleVersion}` : "")
                }
                subtitleLines={2}
              />
              {native?.widgetKeysMatch !== undefined ? (
                <Row title="Match the keychain" value={native.widgetKeysMatch ? "Yes" : "No"} />
              ) : widget ? (
                <>
                  <Row
                    title="Last outcome"
                    subtitle={
                      (widget.detail ? widget.detail + " · " : "") +
                      (widget.matchedChatCount !== undefined && widget.chatCount !== undefined ? `${widget.matchedChatCount}/${widget.chatCount} chats matched · ` : "") +
                      `recorded ${new Date(widget.at).toLocaleTimeString()}`
                    }
                    subtitleLines={2}
                    value={widget.outcome}
                  />
                  <Row
                    title="Widget keychain read"
                    subtitle={
                      `group ${widget.keychainGroup || "(missing)"}` +
                      (widget.usedFallback ? " · unscoped fallback" : "") +
                      (widget.unscopedStatus !== undefined ? ` · unscoped=${osStatusLabel(widget.unscopedStatus)}` : "") +
                      (widget.rawItemCount !== undefined && widget.rawItemCount !== widget.keyCount ? ` · ${widget.rawItemCount} raw items` : "")
                    }
                    subtitleLines={3}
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

          {!!native?.activities && (
            <View>
              <Label>Active Live Activities</Label>
              <Group>
                {native.activities.length ? (
                  native.activities.map((item, index) => (
                    <Row
                      key={item.key + ":" + index}
                      title={`${item.key} (${item.activityState})`}
                      subtitle={
                        `card=${item.card ?? "chat"} · chats=${item.chatCount} · sealed=${item.sealedLength} chars` +
                        (item.matchedChatCount !== undefined ? ` · matched=${item.matchedChatCount}/${item.chatCount}` : "") +
                        ` · token=${item.hasPushToken ? "yes" : "no"}`
                      }
                      subtitleLines={3}
                      value={item.previewsOff ? "Previews off" : item.appSealedOutcome}
                    />
                  ))
                ) : (
                  <Row title="No Live Activities" subtitle="ActivityKit currently has no Botkins activities." />
                )}
              </Group>
            </View>
          )}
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
