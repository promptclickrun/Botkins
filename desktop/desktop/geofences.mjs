// Continuity 15: host-side opt-in geofence transition router, validator, and debouncer.
//
// Spec §6.2 & §9 (docs/personal-continuity-spec.md):
// - Geofence transitions reach the host as strictly `{ label, event: "enter" | "exit", at }`.
// - Never coordinates, radius, or raw street addresses: unknown keys or coordinate-like labels are refused.
// - Owner-only, non-gadget Link call (`link.device.geofence`, capability `geofences-v1`).
// - Deduplicates/debounces repeated transitions, stores ephemeral last-seen `{ label, event, at }` in memory
//   (owner-only, never persisted to the continuity bank or prompt prefix), and routes to matching
//   routine triggers, workflow `"geofence"` triggers, and owner-only proactive signals.

import { isPreciseLocationText } from "./continuity-guard.mjs";

export const MAX_GEOFENCE_LABEL = 64;
export const GEOFENCE_DEBOUNCE_MS = 60_000;
export const MAX_GEOFENCE_AGE_MS = 10 * 60_000;
export const MAX_GEOFENCE_FUTURE_MS = 2 * 60_000;
const CONTROL_RE = /[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/;
const ALLOWED_KEYS = new Set(["label", "event", "at"]);
const VALID_EVENTS = new Set(["enter", "exit"]);
const MAX_TIMESTAMP_MS = 8.64e15;

/**
 * Strictly validates a geofence transition payload from a paired owner phone.
 * Refuses any unknown keys (such as latitude, longitude, coords, radius, or address)
 * and rejects labels that look like raw coordinates or street addresses.
 */
export function validateGeofencePayload(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Invalid geofence event.");
  }
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_KEYS.has(key)) {
      throw new Error("Geofence events accept only label, event, and at (unexpected field: " + key + ").");
    }
  }
  if (typeof raw.label !== "string") throw new Error("Geofence event needs a place label.");
  const label = raw.label.trim();
  if (!label || label.length > MAX_GEOFENCE_LABEL || CONTROL_RE.test(label)) {
    throw new Error("Geofence place label must be 1 to " + MAX_GEOFENCE_LABEL + " plain characters.");
  }
  if (isPreciseLocationText(label)) {
    throw new Error("Geofence place label cannot contain coordinates or a street address.");
  }
  if (typeof raw.event !== "string" || !VALID_EVENTS.has(raw.event)) {
    throw new Error("Geofence event must be enter or exit.");
  }
  if (typeof raw.at !== "number" || !Number.isFinite(raw.at) || raw.at <= 0 || raw.at > MAX_TIMESTAMP_MS) {
    throw new Error("Geofence event needs a valid timestamp.");
  }
  return { label, event: raw.event, at: Math.round(raw.at) };
}

/** Case-insensitive label matching; empty/omitted filter or "*" matches any place label. */
export function geofenceLabelMatches(filterLabel, eventLabel) {
  const filter = typeof filterLabel === "string" ? filterLabel.trim() : "";
  if (!filter || filter === "*") return true;
  return filter.toLowerCase() === String(eventLabel ?? "").trim().toLowerCase();
}

/** Matches an event filter ("enter" | "exit" | "both" | omitted) against "enter" | "exit". */
export function geofenceEventMatches(filterEvent, event) {
  if (!filterEvent || filterEvent === "both") return event === "enter" || event === "exit";
  return filterEvent === event;
}

export class GeofenceRouter {
  /**
   * @param ws The host Workspace.
   * @param opts Optional `{ debounceMs }` for tests.
   */
  constructor(ws, { debounceMs = GEOFENCE_DEBOUNCE_MS, maxAgeMs = MAX_GEOFENCE_AGE_MS, maxFutureMs = MAX_GEOFENCE_FUTURE_MS } = {}) {
    this.ws = ws;
    this.debounceMs = Math.max(0, Number(debounceMs) || 0);
    this.maxAgeMs = Math.max(0, Number(maxAgeMs) || 0);
    this.maxFutureMs = Math.max(0, Number(maxFutureMs) || 0);
    // Dedupe map: `${labelLower}:${event}` -> { at, receivedAt }
    this.recent = new Map();
    // Latest accepted `at` timestamp per place label to reject out-of-order replays.
    this.latestAtByPlace = new Map();
    // Ephemeral owner-only in-memory last seen place (`{ label, event, at }`, never coordinates).
    this._lastSeen = null;
  }

  /** Ephemeral owner-only last seen transition (`{ label, event, at }`) or null. */
  lastSeen() {
    return this._lastSeen ? { ...this._lastSeen } : null;
  }

  /** Clears ephemeral last-seen and dedupe state (used in tests or reset). */
  clear() {
    this.recent.clear();
    this.latestAtByPlace.clear();
    this._lastSeen = null;
  }

  /**
   * Validates, checks phone identity + freshness/ordering using host receipt time, deduplicates/debounces,
   * records ephemeral last-seen, and routes a geofence transition to matching owner routines,
   * owner workflows, and owner proactive signals.
   */
  async receive(rawPayload, meta = {}) {
    if (meta.memberId) throw new Error("Only the computer's owner can send geofence events.");
    if (meta.kind !== "phone") {
      throw new Error("Geofence events can only come from an enrolled owner phone.");
    }
    const payload = validateGeofencePayload(rawPayload);
    const receivedAt = Number.isFinite(meta.now) ? Math.round(meta.now) : Date.now();
    if (this.maxAgeMs > 0 && receivedAt - payload.at > this.maxAgeMs) {
      return {
        ok: true,
        deduped: true,
        stale: true,
        reason: "stale",
        event: payload,
        routines: [],
        workflows: [],
        proactive: { delivered: false, reason: "stale" },
      };
    }
    if (this.maxFutureMs > 0 && payload.at - receivedAt > this.maxFutureMs) {
      return {
        ok: true,
        deduped: true,
        stale: true,
        reason: "future-timestamp",
        event: payload,
        routines: [],
        workflows: [],
        proactive: { delivered: false, reason: "future-timestamp" },
      };
    }
    const placeKey = payload.label.toLowerCase();
    const lastPlaceAt = this.latestAtByPlace.get(placeKey);
    if (lastPlaceAt !== undefined && payload.at < lastPlaceAt) {
      return {
        ok: true,
        deduped: true,
        stale: true,
        reason: "out-of-order",
        event: payload,
        routines: [],
        workflows: [],
        proactive: { delivered: false, reason: "out-of-order" },
      };
    }
    const key = placeKey + ":" + payload.event;
    const prev = this.recent.get(key);
    // Debounce strictly by host receipt time (never trusting client `at` to reset rate limits).
    if (prev && (prev.at === payload.at || (this.debounceMs > 0 && receivedAt - prev.receivedAt < this.debounceMs))) {
      return {
        ok: true,
        deduped: true,
        event: payload,
        routines: [],
        workflows: [],
        proactive: { delivered: false, reason: "deduped" },
      };
    }
    this.recent.set(key, { at: payload.at, receivedAt });
    this.latestAtByPlace.set(placeKey, payload.at);
    if (this.recent.size > 100) {
      const oldest = this.recent.keys().next().value;
      if (oldest !== undefined) this.recent.delete(oldest);
    }
    if (this.latestAtByPlace.size > 100) {
      const oldest = this.latestAtByPlace.keys().next().value;
      if (oldest !== undefined) this.latestAtByPlace.delete(oldest);
    }

    // Store strictly `{ label, event, at }` in memory only (never written to continuity bank or prompts).
    this._lastSeen = { label: payload.label, event: payload.event, at: payload.at };
    const routed = { ...payload, receivedAt };

    const routines = this.ws.panels?.routines?.onGeofence
      ? await this.ws.panels.routines.onGeofence(routed)
      : [];
    const workflows = this.ws.workflows?.onGeofence
      ? await this.ws.workflows.onGeofence(routed)
      : [];
    const proactive = this.ws.proactive?.onGeofence
      ? await this.ws.proactive.onGeofence(routed)
      : { delivered: false, reason: "unavailable" };

    return {
      ok: true,
      deduped: false,
      event: payload,
      routines,
      workflows,
      proactive,
    };
  }
}
