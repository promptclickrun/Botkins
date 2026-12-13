// Pure host resolution and lifetime checks for voice features.
// Keeps React Native / Link imports out so hooks, runtime controllers, and Node tests share one rule.
import type { LinkState } from "@/link/client";
import { activeSettingsHostId, parseScopedId, type UnifiedHostStatus } from "@/state/unified";

export type VoiceHostTarget = {
  hostId?: string | null;
  botId?: string | null;
  chatId?: string | null;
};

export type VoiceHostSnapshot<P extends Record<string, unknown> = Record<string, unknown>> = {
  unified: boolean;
  primaryId: string | null;
  settingsHostId: string | null;
  unifiedHosts: readonly UnifiedHostStatus[];
  parts: P;
  link: LinkState;
};

export function hasExplicitVoiceTarget(target?: VoiceHostTarget): boolean {
  return !!target && (target.hostId !== undefined || !!target.botId || !!target.chatId);
}

/**
 * Resolves the target computer id for a voice operation.
 * - No target (Settings / default): resolves the active Settings host (`settingsHostId ?? primaryId` in unified mode, `primaryId` otherwise).
 * - `chatId` / `botId`: uses their scoped host, or `primaryId` for raw IDs. Returns `null` on any cross-host conflict.
 * - Explicit `hostId`: validates it agrees with `chatId`/`botId`. Explicit `null` or `""` fails closed (`null`).
 */
export function resolveVoiceTarget(
  target: VoiceHostTarget | undefined,
  primaryId: string | null,
  options?: { unified?: boolean; settingsHostId?: string | null },
): string | null {
  if (!hasExplicitVoiceTarget(target)) {
    return activeSettingsHostId({
      unified: !!options?.unified,
      settingsHost: options?.settingsHostId ?? null,
      primaryHostId: primaryId,
    });
  }

  const chatId = target?.chatId || undefined;
  const botId = target?.botId || undefined;
  const chatParsed = chatId ? parseScopedId(chatId) : null;
  const botParsed = botId ? parseScopedId(botId) : null;

  if (chatParsed && botParsed && chatParsed.hostId !== botParsed.hostId) return null;
  if (chatId && botId) {
    if (chatParsed && !botParsed && chatParsed.hostId !== primaryId) return null;
    if (botParsed && !chatParsed && botParsed.hostId !== primaryId) return null;
  }

  const scopedHost = chatParsed?.hostId ?? botParsed?.hostId ?? null;
  if (target?.hostId !== undefined) {
    if (!target.hostId) return null;
    if (scopedHost && scopedHost !== target.hostId) return null;
    if (!scopedHost && (chatId || botId) && options?.unified && primaryId && target.hostId !== primaryId) {
      return null;
    }
    return target.hostId;
  }

  if (scopedHost) return scopedHost;
  return primaryId;
}

/**
 * Whether `hostId` is currently active and eligible to serve voice state and RPCs.
 * Never falls back to another computer.
 */
export function isVoiceHostAlive(
  hostId: string | null | undefined,
  snapshot: Pick<VoiceHostSnapshot, "unified" | "primaryId" | "unifiedHosts" | "link">,
  viewLink: LinkState | null | undefined,
): boolean {
  if (!hostId) return false;
  if (snapshot.unified) {
    const status = snapshot.unifiedHosts.find((item) => item.id === hostId);
    if (status && (!status.included || status.state === "revoked")) return false;
    return viewLink !== null && viewLink !== undefined && viewLink !== "revoked";
  }
  if (snapshot.link === "revoked") return false;
  return snapshot.primaryId === hostId;
}

/**
 * Reads `parts` strictly from the target computer.
 * - Unified mode: reads from `getHostView(hostId).parts` only while that host is alive; never falls back to merged `snapshot.parts`.
 * - Single-host mode: returns `snapshot.parts` only when the target belongs to the active computer; returns `{}` on mismatch or revocation.
 */
export function selectVoiceHostParts<P extends Record<string, unknown>>(
  snapshot: VoiceHostSnapshot<P>,
  target: VoiceHostTarget | undefined,
  getHostView: (id: string) => { link: LinkState | null; parts: Partial<P> },
): Partial<P> {
  const hostId = resolveVoiceTarget(target, snapshot.primaryId, {
    unified: snapshot.unified,
    settingsHostId: snapshot.settingsHostId,
  });

  if (snapshot.unified) {
    if (!hostId) return {};
    const view = getHostView(hostId);
    if (!isVoiceHostAlive(hostId, snapshot, view.link)) return {};
    return view.parts;
  }

  if (snapshot.link === "revoked") return {};
  if (hasExplicitVoiceTarget(target)) {
    const rawUnscopedOnly =
      target?.hostId === undefined &&
      !(target?.chatId && parseScopedId(target.chatId)) &&
      !(target?.botId && parseScopedId(target.botId));
    if (!hostId) {
      if (rawUnscopedOnly && !snapshot.primaryId) return snapshot.parts;
      return {};
    }
    if (snapshot.primaryId !== hostId) return {};
  }
  return snapshot.parts;
}
