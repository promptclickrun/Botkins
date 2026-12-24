import { createHash } from "node:crypto";

/**
 * A plugin's MCP server name is long and contains `__`. Some hosts truncate tool names at
 * 64 characters. Use a short stable alias and restore the real name before approval or display.
 */
export const pluginAlias = (name) => "bkp_" + [...createHash("sha256").update(String(name)).digest().subarray(0, 12)].map((byte) => String.fromCharCode(97 + (byte % 26))).join("");

function normalizeMcpState(raw) {
  const text = String(raw ?? "").trim().toLowerCase();
  if (!text) return null;
  if (/needs?\s+sign[- ]in|\b401\b|unauthorized|oauth|www-authenticate/.test(text)) return "needs-auth";
  if (text.startsWith("connected")) return "connected";
  if (text.startsWith("connecting") || text.startsWith("starting") || text.startsWith("pending")) return "pending";
  if (text.startsWith("disconnected")) return "disconnected";
  if (text.startsWith("disabled")) return "disabled";
  if (text.startsWith("failed") || text.startsWith("error")) return "failed";
  return null;
}
/** Parses Pi's `builtin:mcp` notifications (startup problem notices and `/mcp` status lines). */
export function parsePiMcpNotify(message) {
  const text = String(message ?? "").trim();
  if (!text) return null;
  const states = new Map();
  let settled = false;
  if (/^No MCP servers configured\b/i.test(text)) return { states, settled: true };
  if (/^MCP servers need attention:/i.test(text)) {
    settled = true;
    for (const line of text.split("\n").slice(1)) {
      const match = /^\s+([^\s:]+):\s+(.+)$/.exec(line);
      if (!match) continue;
      const status = normalizeMcpState(match[2]);
      if (status) states.set(match[1], status);
    }
    return { states, settled };
  }
  for (const line of text.split("\n")) {
    const match = /^([^\s:]+):\s+(connected|connecting|starting|needs sign-in|failed|disconnected|disabled)\b(.*)$/i.exec(line);
    if (!match) continue;
    const status = normalizeMcpState(match[2] + match[3]);
    if (status) states.set(match[1], status);
  }
  return states.size ? { states, settled: true } : null;
}

/**
 * A failed request ("402 {…}", "<provider> API error (400): {…}") as the
 * provider's own message, which is what a person can act on. Anything else is kept as it is.
 */
export function errorText(text) {
  const raw = String(text ?? "").trim();
  const at = raw.indexOf("{");
  if (at < 0) return raw;
  try {
    const body = JSON.parse(raw.slice(at));
    const message = body?.error?.message ?? body?.message;
    return typeof message === "string" && message ? message : raw;
  } catch {
    return raw;
  }
}

/**
 * Claude can bill a request as extra usage because of what its system prompt says, although the
 * plan has room (Pi's own prompt did, until the extension left a section out: extension.mjs). So
 * when one is refused for extra usage, the person is told where else their plan answers.
 */
export const EXTRA_USAGE = " If your Claude plan still has room, Claude may have counted this chat as extra usage because of what it was sent. The Copilot SDK harness also answers on your plan. To use it, run `botkins preferences set harness copilot` on the computer.";
