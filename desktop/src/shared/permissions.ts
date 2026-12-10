// Platform-neutral pure logic for the unified Permissions screen (desktop and phone).
// Keep pure: no React, React Native, Electron, DOM, or native imports.

export type ConnectorScopeLevel = "inherit" | "off" | "read" | "write";
export type ConnectorCapLevel = "off" | "read" | "write";

export interface ScopeConnectorItem {
  id: string;
  label: string;
  kind: string;
  family: string;
  scope: ConnectorScopeLevel;
  updatedAt: number;
  /** Maximum level allowed by the routine's assigned bot (narrowing only). Absent on Spaces. */
  maxLevel?: ConnectorCapLevel;
}

export interface RoutineScopeSummary {
  id: string;
  scheduleId?: string | number;
  name: string;
  botId: string;
  botName: string;
  enabled: boolean;
  overrideCount: number;
  scopes: Record<string, { scope: ConnectorCapLevel; updatedAt: number }>;
  connectors: ScopeConnectorItem[];
}

export interface SpaceScopeSummary {
  id: string;
  name: string;
  builtin?: boolean;
  overrideCount: number;
  scopes: Record<string, { scope: ConnectorCapLevel; updatedAt: number }>;
  connectors: ScopeConnectorItem[];
}

export interface RecipientGrant {
  id: string;
  botId: string;
  botName: string;
  channel: "email" | "imessage";
  connector: string;
  recipient: string;
  account?: string;
  createdAt: number;
  updatedAt: number;
  lastUsedAt: number | null;
  useCount: number;
}

export interface RecipientAuditEntry {
  id: string;
  at: number;
  botId: string;
  botName: string;
  channel: string;
  connector: string;
  recipient: string;
  account?: string;
  outcome: string;
  grantId?: string;
  reason?: string;
}

export interface OtpHandleMeta {
  id: string;
  handle: string;
  origin: string;
  source: string;
  sender: string;
  botId: string;
  botName: string;
  chatId: string;
  receivedAt: number;
  createdAt: number;
  expiresAt: number;
  paymentHandle?: string;
}

export interface PermissionsOverview {
  bots: { count: number; allProjects: boolean };
  routines: { count: number; scopedCount: number };
  spaces: { count: number; scopedCount: number };
  recipients: { count: number };
  codes: { count: number };
}

export type PermissionsSectionId = "bots" | "routines" | "spaces" | "recipients" | "codes";

export const SCOPE_OPTIONS: ReadonlyArray<{ value: ConnectorScopeLevel; label: string }> = [
  { value: "inherit", label: "Inherit" },
  { value: "write", label: "Write" },
  { value: "read", label: "Read" },
  { value: "off", label: "Off" },
];

const LEVEL_RANK: Record<ConnectorCapLevel, number> = { off: 0, read: 1, write: 2 };

/**
 * Whether a connector scope choice is selectable under a routine's narrowing cap (`maxLevel`).
 * Routines can never widen beyond their bot's baseline, so options above `maxLevel` are disabled.
 */
export function scopeOptionAllowed(option: ConnectorScopeLevel, maxLevel?: ConnectorCapLevel): boolean {
  if (option === "inherit" || option === "off") return true;
  if (!maxLevel) return true;
  return LEVEL_RANK[option] <= LEVEL_RANK[maxLevel];
}

/** Human-readable cap note when a routine connector cannot be widened further. */
export function routineCapNote(maxLevel?: ConnectorCapLevel): string | null {
  if (maxLevel === "off") return "Off for this bot (routines cannot widen)";
  if (maxLevel === "read") return "Read only in routines";
  return null;
}

/** Label for a standing recipient channel. */
export function recipientChannelLabel(channel: string): string {
  return channel === "imessage" ? "iMessage" : "Email";
}

/** Format a connector id cleanly when no display label is present. */
export function connectorShortLabel(connector: string): string {
  if (connector === "mac_mail") return "Mail (Mac)";
  if (connector === "mac_imessage") return "iMessage (Mac)";
  if (connector.startsWith("composio:")) return "Composio · " + connector.slice("composio:".length);
  if (connector.startsWith("mcp:")) return "MCP · " + connector.slice("mcp:".length);
  if (connector.startsWith("phone_")) return connector.slice("phone_".length) + " (Phone)";
  return connector;
}

/** Safe countdown caption for an active in-memory OTP handle (never includes digits). */
export function formatOtpRemaining(expiresAt: number, now = Date.now()): string {
  const remainingMs = expiresAt - now;
  if (!Number.isFinite(remainingMs) || remainingMs <= 0) return "Expired";
  const mins = Math.ceil(remainingMs / 60_000);
  if (mins <= 1) return "Expires in < 1 min";
  return `Expires in ${mins} min`;
}

/** Short host string extracted from an HTTPS origin URL. */
export function hostOfOrigin(origin: string): string {
  try {
    return new URL(origin).host;
  } catch {
    return origin;
  }
}

/** Plain summary lines for the five top-level Permissions screen rows. */
export function permissionsRows(overview: PermissionsOverview | null): Array<{
  id: PermissionsSectionId;
  title: string;
  count: number;
  subtitle: string;
}> {
  const bots = overview?.bots.count ?? 0;
  const routines = overview?.routines.count ?? 0;
  const routinesScoped = overview?.routines.scopedCount ?? 0;
  const spaces = overview?.spaces.count ?? 0;
  const spacesScoped = overview?.spaces.scopedCount ?? 0;
  const recipients = overview?.recipients.count ?? 0;
  const codes = overview?.codes.count ?? 0;
  return [
    {
      id: "bots",
      title: "Bots",
      count: bots,
      subtitle: overview
        ? overview.bots.allProjects
          ? `${bots} ${bots === 1 ? "bot" : "bots"} · All projects enabled`
          : `${bots} ${bots === 1 ? "bot" : "bots"} · Per-bot project access`
        : "Project access and per-bot tool policies",
    },
    {
      id: "routines",
      title: "Routines",
      count: routines,
      subtitle: overview
        ? `${routines} ${routines === 1 ? "routine" : "routines"}${routinesScoped ? ` · ${routinesScoped} narrowed` : ""}`
        : "Narrow connector scopes for scheduled runs",
    },
    {
      id: "spaces",
      title: "Spaces",
      count: spaces,
      subtitle: overview
        ? `${spaces} ${spaces === 1 ? "Space" : "Spaces"}${spacesScoped ? ` · ${spacesScoped} narrowed` : ""}`
        : "Per-Space Read and Write connector limits",
    },
    {
      id: "recipients",
      title: "Recipients",
      count: recipients,
      subtitle: overview
        ? recipients === 0
          ? "No standing recipient approvals"
          : `${recipients} standing ${recipients === 1 ? "approval" : "approvals"}`
        : "Standing email and iMessage recipient grants",
    },
    {
      id: "codes",
      title: "Codes",
      count: codes,
      subtitle: overview
        ? codes === 0
          ? "No active verification codes"
          : `${codes} active in-memory ${codes === 1 ? "handle" : "handles"}`
        : "Protected in-memory one-time code handles",
    },
  ];
}
