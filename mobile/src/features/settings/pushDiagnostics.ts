// Plain logic for Settings › About › Diagnostics (push key keychain and Live Activity seal check).
// No React Native imports so Node tests run it directly. Never carries raw key bytes.
import type { LinkState, Pairing } from "@/link/client";
import { activeSettingsHostId } from "@/state/unified";
import type { PushKeyDiagnostics, PushKeyDiagnosticAccount, WidgetSealedOutcome } from "../../../modules/botkins-activity";
import type { PushKeyDiagnosticExpected } from "@/state/pushKeys";
import type { VoiceTraceEntry } from "@/features/voice/live/trace";

export type DiagnosticsPoolEntry = {
  pairing: Pairing;
  link: LinkState;
  parts: { meta?: { name?: string } };
};

export type ResolvedDiagnosticsHost = {
  pairing: Pairing | null;
  link: LinkState;
  hostName: string;
  viaPool: boolean;
};

/**
 * Resolves the exact computer that Settings › About › Diagnostics should probe and compare against.
 * In Unified mode, follows `activeSettingsHostId` into `pooled` (falling back to primary when
 * `settingsHostId` is unset or outside the active pool), matching `SETTINGS_HOST_METHODS`.
 */
export function resolveDiagnosticsHost(input: {
  unified: boolean;
  settingsHostId: string | null;
  primaryPairing: Pairing | null;
  primaryLink: LinkState;
  primaryMetaName?: string | null;
  pooled: readonly DiagnosticsPoolEntry[];
}): ResolvedDiagnosticsHost {
  const targetId = activeSettingsHostId({
    unified: input.unified,
    settingsHost: input.settingsHostId,
    primaryHostId: input.primaryPairing?.serverId ?? null,
  });
  if (input.unified && targetId) {
    const match = input.pooled.find((entry) => entry.pairing.serverId === targetId);
    if (match) {
      return {
        pairing: match.pairing,
        link: match.link,
        hostName: match.parts.meta?.name ?? match.pairing.name ?? "Your computer",
        viaPool: true,
      };
    }
  }
  return {
    pairing: input.primaryPairing,
    link: input.primaryLink,
    hostName: input.primaryMetaName ?? input.primaryPairing?.name ?? "Your computer",
    viaPool: false,
  };
}

export type HostSealProbe = {
  hostName: string;
  phoneServerId: string | null;
  phoneDeviceId: string | null;
  phoneFingerprint: string | null;
  hostServerId: string | null;
  hostDeviceId: string | null;
  hostFingerprint: string | null;
  aad: string | null;
  error: string | null;
};

export type PushDiagnosticReport = {
  ranAt: number;
  pushState: {
    wanted: boolean;
    status: string;
    problem: string | null;
    booted: boolean;
    storageLocked: boolean;
    lastKeySyncError: string | null;
    lastKeySyncAt: number | null;
  };
  hostProbe: HostSealProbe;
  native: PushKeyDiagnostics | null;
  nativeError: string | null;
  expected: PushKeyDiagnosticExpected[];
};

const OS_STATUS_NAMES: Record<number, string> = {
  0: "errSecSuccess",
  [-4]: "errSecUnimplemented",
  [-50]: "errSecParam",
  [-25291]: "errSecNotAvailable",
  [-25299]: "errSecDuplicateItem",
  [-25300]: "errSecItemNotFound",
  [-25308]: "errSecInteractionNotAllowed",
  [-34018]: "errSecMissingEntitlement",
};

/** Human-readable OSStatus label such as "0 (errSecSuccess)" or "-25300 (errSecItemNotFound)". */
export function osStatusLabel(status: number | null | undefined): string {
  if (typeof status !== "number" || !Number.isFinite(status)) return "unknown";
  const name = OS_STATUS_NAMES[status];
  return name ? `${status} (${name})` : String(status);
}

/** Keychain items under "app.botkins.push" stored outside the configured BotkinsKeychainGroup. */
export function misplacedPushAccounts(native: PushKeyDiagnostics | null): PushKeyDiagnosticAccount[] {
  if (!native || !native.keychainGroup) return [];
  return (native.unscopedAccounts ?? []).filter(
    (entry) => entry.accessGroup && entry.accessGroup !== native.keychainGroup,
  );
}

/** Compares an expected pairing key against what is actually stored in BotkinsKeychainGroup. */
export function expectedKeyPresence(
  expected: PushKeyDiagnosticExpected,
  accounts: readonly PushKeyDiagnosticAccount[],
): "in keychain" | "stale fp" | "missing" {
  const found = accounts.find((entry) => entry.account === expected.account);
  if (!found) return "missing";
  return found.fingerprint === expected.fingerprint ? "in keychain" : "stale fp";
}

/** Overall readout verdict ("ok" or a specific short problem description). */
export function diagnosticVerdict(report: PushDiagnosticReport): { value: string; note: string; ok: boolean } {
  const { hostProbe, native, nativeError, pushState } = report;
  if (!native) {
    if (nativeError) {
      return {
        value: "keychain error",
        note: nativeError,
        ok: false,
      };
    }
    return {
      value: "unavailable",
      note: "Native keychain diagnostics need an iOS build with diagnosePushKeys.",
      ok: false,
    };
  }
  if (hostProbe.error) {
    return {
      value: "host probe failed",
      note: hostProbe.error,
      ok: false,
    };
  }
  if (hostProbe.hostDeviceId && hostProbe.phoneDeviceId && hostProbe.hostDeviceId !== hostProbe.phoneDeviceId) {
    return {
      value: "deviceId mismatch",
      note: `Host saw ${hostProbe.hostDeviceId}, phone pairing has ${hostProbe.phoneDeviceId}.`,
      ok: false,
    };
  }
  if (hostProbe.hostServerId && hostProbe.phoneServerId && hostProbe.hostServerId !== hostProbe.phoneServerId) {
    return {
      value: "serverId mismatch",
      note: `Host id is ${hostProbe.hostServerId}, phone pairing has ${hostProbe.phoneServerId}.`,
      ok: false,
    };
  }
  if (hostProbe.hostFingerprint && hostProbe.phoneFingerprint && hostProbe.hostFingerprint !== hostProbe.phoneFingerprint) {
    return {
      value: "key mismatch",
      note: `Host key ${hostProbe.hostFingerprint} disagrees with phone derived ${hostProbe.phoneFingerprint}.`,
      ok: false,
    };
  }
  const probeOutcome = native.probe.outcome;
  if (probeOutcome !== "ok") {
    const extra = !pushState.wanted ? " Notifications are off on this phone." : "";
    return {
      value: probeOutcome,
      note: `App probe in ${native.keychainGroup || "default group"} returned ${probeOutcome} (${osStatusLabel(native.status)}).${extra}`,
      ok: false,
    };
  }
  // A Live Activity can't reach the keychain on a phone, so it opens cards only with the App Group copy.
  if (native.widgetKeyCount === 0) {
    return {
      value: "widget: no key file",
      note: "The Live Activity has no readable copy of the keys. Tap Sync push keys.",
      ok: false,
    };
  }
  if (native.widgetKeysMatch === false) {
    return { value: "widget: keys out of sync", note: "The Live Activity keys differ from the keychain. Tap Sync push keys.", ok: false };
  }
  const widget: WidgetSealedOutcome | undefined = native.widget;
  if (widget && widget.outcome !== "ok") {
    return {
      value: "widget: " + widget.outcome,
      note: `App opened probe, but widget Sealed.open recorded ${widget.outcome} (keys=${widget.keyCount}, status=${osStatusLabel(widget.status)}).`,
      ok: false,
    };
  }
  const previews = (native.activities ?? []).filter(
    (entry) => (entry.activityState === "active" || entry.activityState === "stale") && (entry.card === "all" || entry.card === "bot") && !entry.previewsOff,
  );
  const badActivity = previews.find((entry) => entry.appSealedOutcome !== "ok");
  if (badActivity) {
    return {
      value: "activity: " + badActivity.appSealedOutcome,
      note: `Live Activity (${badActivity.key}, ${badActivity.activityState}) has sealedLength=${badActivity.sealedLength} and app open returned ${badActivity.appSealedOutcome}.`,
      ok: false,
    };
  }
  const partial = previews.find((entry) => entry.matchedChatCount !== undefined && entry.matchedChatCount !== entry.chatCount);
  if (partial) {
    return { value: "activity: missing rows", note: `Only ${partial.matchedChatCount} of ${partial.chatCount} chats matched their previews.`, ok: false };
  }
  if (native.widgetKeysMatch) {
    return { value: "ok", note: "The app opened the computer's probe. The Live Activity keys match the keychain.", ok: true };
  }
  return {
    value: "ok",
    note: widget
      ? `App probe and widget Sealed.open both succeeded with ${native.probe.matchedAccount ?? "stored key"} (${native.probe.matchedFingerprint ?? ""}).`
      : `App opened host probe with ${native.probe.matchedAccount ?? "stored key"} (${native.probe.matchedFingerprint ?? ""}). Trigger a Live Activity to confirm the widget readout.`,
    ok: true,
  };
}

/** Redacted JSON export of a diagnostic run (never includes raw keys or sealed blobs). */
/** `voice`: the steps of the last live voice calls (names, times and numbers, never what was said). */
export function serializePushDiagnosticReport(report: PushDiagnosticReport, voice?: readonly VoiceTraceEntry[]): string {
  return JSON.stringify(voice?.length ? { ...report, voice } : report, null, 2);
}

/** One line about the recorded steps, for the page. */
export function voiceTraceSummary(voice: readonly VoiceTraceEntry[]): string {
  const last = voice.at(-1);
  if (!last) return "Nothing recorded since the app started. Make a call, then share this page.";
  return `${voice.length} steps recorded, the last at ${new Date(last.at).toLocaleTimeString()} (${last.event}). Share includes them, never what was said.`;
}
