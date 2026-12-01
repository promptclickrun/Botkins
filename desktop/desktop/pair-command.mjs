/**
 * Built-in `/pair [minutes]` slash command.
 *
 * Opens a single-use device pairing code on this host without spending a model
 * turn and builds an A2UI v1.0 card with one-tap copy buttons (link, code,
 * address) plus a Dismiss button.
 */
import { randomUUID } from "node:crypto";
import { A2UI_BOTKINS_CATALOG_ID, applyA2uiMessages } from "./link/a2ui.mjs";
import { formatCode } from "./link/team.mjs";

export const PAIR_COMMAND = /^\/pair(?:\s+([\s\S]*))?$/i;
export const MAX_PAIR_MINUTES = 24 * 60;
const USAGE_ERROR = `Usage: /pair [minutes] (whole number from 1 to ${MAX_PAIR_MINUTES}, default 5).`;

/**
 * Parse `/pair`, `/pair 15`, or `/pair --ttl 15`.
 * Returns `null` when `text` is not a `/pair` command.
 * Throws a user-facing Error on invalid arguments.
 */
export function parsePairCommand(text) {
  const match = PAIR_COMMAND.exec(String(text ?? "").trim());
  if (!match) return null;
  const raw = (match[1] ?? "").trim();
  if (!raw) return { minutes: undefined };

  const tokens = raw.split(/\s+/);
  let value;
  if (tokens.length === 1) {
    value = tokens[0];
  } else if (tokens.length === 2 && (tokens[0] === "--ttl" || tokens[0] === "-t")) {
    value = tokens[1];
  } else {
    throw new Error(USAGE_ERROR);
  }

  if (!/^\d+$/.test(value)) {
    throw new Error(USAGE_ERROR);
  }
  const minutes = Number(value);
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > MAX_PAIR_MINUTES) {
    throw new Error(USAGE_ERROR);
  }
  return { minutes };
}

function formatDuration(minutes) {
  if (minutes >= 60 && minutes % 60 === 0) {
    const hours = minutes / 60;
    return `${hours} ${hours === 1 ? "hour" : "hours"}`;
  }
  return `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
}

/**
 * Build a validated A2UI v1.0 surface and plain-text fallback for a fresh
 * pairing code.
 */
export function buildPairA2uiSurface(info, options = {}) {
  const now = typeof options.now === "number" ? options.now : Date.now();
  const surfaceId = options.surfaceId || `pair-${randomUUID().slice(0, 8)}`;
  const formattedCode = formatCode(info.code);
  const url = String(info.url ?? "").trim();
  const hostLabel = String(info.hostName || "This computer").trim() || "This computer";
  const addresses = Array.isArray(info.addresses)
    ? info.addresses.map((entry) => String(entry ?? "").trim()).filter(Boolean)
    : [];
  const primaryAddress = addresses[0] ?? "";
  const relayEnabled = Boolean(info.relayEnabled);
  const relayConnected = Boolean(info.relayConnected);
  const addressDisplay = addresses.length
    ? addresses.join(" or ")
    : relayEnabled
      ? "Through the relay (no local network address)"
      : "No local network address";

  const ttlMinutes = Math.max(1, Math.round((Number(info.expiresAt) - now) / 60_000));
  const ttlLabel = formatDuration(ttlMinutes);
  const expiresTime = new Date(Number(info.expiresAt)).toLocaleTimeString([], {
    hour: "numeric",
    minute: "2-digit",
  });

  const networkBadge = relayEnabled
    ? { label: relayConnected ? "Relay online" : "Relay enabled", tone: relayConnected ? "positive" : "neutral" }
    : { label: "Same network", tone: "neutral" };

  const actionIds = ["btn_copy_link", "btn_copy_code"];
  const components = [
    { id: "root", component: "Card", child: "col" },
    {
      id: "col",
      component: "Column",
      children: ["title", "caption", "badges", "details", "note", "actions"],
    },
    { id: "title", component: "Text", variant: "h3", text: "Pair a new device" },
    {
      id: "caption",
      component: "Text",
      variant: "caption",
      text: `${hostLabel} · Single-use code · Expires at ${expiresTime}`,
    },
    {
      id: "badges",
      component: "Row",
      justify: "start",
      align: "center",
      children: ["badge_use", "badge_ttl", "badge_net"],
    },
    { id: "badge_use", component: "Badge", label: "Single-use", tone: "accent" },
    { id: "badge_ttl", component: "Badge", label: `Expires in ${ttlLabel}`, tone: "warning" },
    { id: "badge_net", component: "Badge", label: networkBadge.label, tone: networkBadge.tone },
    {
      id: "details",
      component: "Table",
      columns: ["Field", "Value"],
      rows: [
        ["Code", formattedCode],
        ["Address", addressDisplay],
        ["Link", url],
      ],
    },
    {
      id: "note",
      component: "Text",
      variant: "caption",
      text: "Keep this private: anyone with this code or link can pair a device to this host.",
    },
    {
      id: "btn_copy_link",
      component: "Button",
      variant: "primary",
      child: "btn_copy_link_lbl",
      action: { functionCall: { "@call": "copyToClipboard", args: { text: url } } },
    },
    { id: "btn_copy_link_lbl", component: "Text", text: "Copy link" },
    {
      id: "btn_copy_code",
      component: "Button",
      variant: "default",
      child: "btn_copy_code_lbl",
      action: { functionCall: { "@call": "copyToClipboard", args: { text: formattedCode } } },
    },
    { id: "btn_copy_code_lbl", component: "Text", text: "Copy code" },
  ];

  if (primaryAddress) {
    actionIds.push("btn_copy_address");
    components.push(
      {
        id: "btn_copy_address",
        component: "Button",
        variant: "default",
        child: "btn_copy_address_lbl",
        action: { functionCall: { "@call": "copyToClipboard", args: { text: primaryAddress } } },
      },
      { id: "btn_copy_address_lbl", component: "Text", text: "Copy address" },
    );
  }

  actionIds.push("btn_dismiss");
  components.push(
    {
      id: "btn_dismiss",
      component: "Button",
      variant: "borderless",
      child: "btn_dismiss_lbl",
      action: { event: { name: "dismiss" } },
    },
    { id: "btn_dismiss_lbl", component: "Text", text: "Dismiss" },
    {
      id: "actions",
      component: "Row",
      justify: "start",
      align: "center",
      children: actionIds,
    },
  );

  const messages = [
    {
      version: "1.0",
      createSurface: {
        surfaceId,
        catalogId: A2UI_BOTKINS_CATALOG_ID,
      },
    },
    {
      version: "1.0",
      updateComponents: {
        surfaceId,
        components,
      },
    },
  ];

  const { surfaces } = applyA2uiMessages([], messages, { now });
  const surface = surfaces.get(surfaceId);
  if (!surface) throw new Error("Failed to construct pairing card.");

  const lines = [
    `Pair a new device with ${hostLabel}`,
    `Code: ${formattedCode}`,
    `Address: ${addressDisplay}`,
    `Link: ${url}`,
    `Expires at ${expiresTime} (${ttlLabel}). Single-use; keep it private.`,
  ];

  return { surface, text: lines.join("\n") };
}
