// A routine can read one fixed HTTPS resource. Its shell gets only the response, never the key.
// Approval lives in the host's revocable grants, not in the transferable schedule or the tool arguments.
import { createHash } from "node:crypto";
import { isOwnerOnlyChat } from "./continuity-guard.mjs";
import { parseWebUrl } from "./link/domain-match.mjs";
import { validateHttpsHeader } from "./secure-input.mjs";
import { resolveBotToolSetting, resolveEffectiveConnectorScope } from "./tool-policy.mjs";

export const inputProperty = {
  type: ["object", "null"],
  description: "With a script only: Botkins makes one owner-approved HTTPS GET per run and pipes the response body to stdin. Use a saved API key ID from find_saved_credentials. Default: Bearer; set header for a raw key. Never put secrets in script, URL or arguments. null removes this input on update.",
  properties: { credentialId: { type: "string" }, url: { type: "string" }, header: { type: "string" } },
  required: ["credentialId", "url"],
  additionalProperties: false,
};

export function requirePrivateOwner(ws, chat) {
  if (!isOwnerOnlyChat(ws, chat) || (ws.peopleOf && ws.peopleOf(chat.id)?.invited?.length !== 0)) {
    throw new Error("Use a private owner chat for a routine with a saved API key.");
  }
}

// Validate the same metadata at review and again at use. Do not resolve a password manager's secret to draw a card.
export function checkedInput(ws, botId, input) {
  if (!input || typeof input !== "object" || Object.keys(input).some(k => !Object.hasOwn(inputProperty.properties, k))) {
    throw new Error("Give scriptInput a credentialId, an HTTPS url and optionally a header.");
  }
  const { credentialId, url, header } = input;
  const parsed = typeof url === "string" && parseWebUrl(url);
  if (!parsed || parsed.hash || parsed.href.length > 2048) throw new Error("Use one HTTPS URL without a login or fragment.");
  if (header !== undefined && typeof header !== "string") throw new Error("Use a header name, not its value.");
  const checkedHeader = header === undefined ? undefined : validateHttpsHeader({ header }).header;
  const store = ws.secureInputs.getCredentials();
  const grants = ws.secureInputs.getStandingGrants();
  if (!store || store.locked || !grants) throw new Error("Unlock saved credentials on this computer first.");
  const key = typeof credentialId === "string" && credentialId && store.list().find(item => item.id === credentialId);
  if (!key || key.kind !== "api-key") throw new Error("Choose a saved API key from find_saved_credentials.");
  const setting = resolveBotToolSetting(ws.getBotToolPolicy(botId), "use_credential", "secureInputs", ws.getHostToolPolicy());
  const denied = operation => grants.lookup({ botId, credentialId, destination: parsed.origin, operation })?.level === "deny";
  if (setting.setting === "off" || denied("https_header") || denied("bearer_get")) throw new Error("This credential read is disabled.");
  return { credentialId, url: parsed.href, ...(checkedHeader && { header: checkedHeader }) };
}

// A normal use_credential grant is keyed by an origin. This private key can never authorize an interactive
// read (or vice versa), a different script, another path at the same site, or a copy on another computer.
function scope(chat, entry) {
  const { credentialId, url, header } = entry.scriptInput;
  const reviewed = [chat.id, entry.id, credentialId, url, header, entry.name, entry.script, entry.prompt, entry.followUp,
    entry.cadence, entry.timezone, entry.deliver, entry.notify, entry.notifyTargets, entry.notifyChannels,
    entry.allowReadyTasks, entry.lightContext, entry.deleteAfterRun];
  const digest = createHash("sha256").update(JSON.stringify(reviewed)).digest("hex");
  return { botId: chat.botId, credentialId, operation: header ? "https_header" : "bearer_get", destination: "routine:" + digest };
}

export function dropInputGrant(ws, chat, entry) {
  if (!entry?.scriptInput) return;
  const grants = ws.secureInputs.getStandingGrants();
  const old = grants?.lookup(scope(chat, entry));
  if (old?.id) grants.revoke(old.id);
}

export function approveInputGrant(ws, chat, entry, previous) {
  const grants = ws.secureInputs.getStandingGrants();
  const input = checkedInput(ws, chat.botId, entry.scriptInput);
  const key = ws.secureInputs.getCredentials().list().find(item => item.id === input.credentialId);
  const grant = scope(chat, entry);
  grants.setGrant({
    ...grant, botName: ws.bot(chat.botId).name, credentialName: key.name, source: key.source,
    destinationLabel: `Routine: ${entry.name} · ${new URL(input.url).origin}`, level: "always",
  });
  if (previous?.scriptInput && scope(chat, previous).destination !== grant.destination) dropInputGrant(ws, chat, previous);
}

export async function readScriptInput(ws, chat, entry, signal) {
  const inputs = ws.secureInputs;
  const grants = inputs.getStandingGrants();
  const binding = scope(chat, entry);
  const { botId, credentialId } = binding;
  const check = () => {
    signal.throwIfAborted();
    requirePrivateOwner(ws, chat);
    // This is an approved host read, not access to a vault tool for the unattended model. Respect
    // narrower routine/space policy every time, including changes while waiting for a provider.
    const { scope: level } = resolveEffectiveConnectorScope(ws, chat, { scheduleId: entry.id }, ["secureInputs", "use_credential"]);
    if (level === "off" || level === "read") throw new Error("This routine's scope doesn't allow saved credentials.");
    const grant = grants?.lookup(binding);
    if (grant?.level !== "always" || entry.createdBy || chat.botId !== botId || !chat.schedules?.includes(entry) ||
        !entry.scriptInput || scope(chat, entry).destination !== binding.destination) {
      throw new Error("The routine needs fresh approval for its API input.");
    }
    checkedInput(ws, botId, entry.scriptInput);
    return grant;
  };
  const grant = check();
  if (!grants.checkRateLimit(botId).ok) throw new Error("This bot has reached its credential rate limit.");
  const { url, header } = entry.scriptInput;
  const audit = { ...binding, destination: new URL(url).origin, botName: grant.botName, credentialName: grant.credentialName, source: grant.source, grantLevel: "always", reason: "Routine input" };
  try {
    const value = await inputs.getCredentials().read(credentialId);
    check();
    const http = header ? { header } : { header: "Authorization", prefix: "Bearer " };
    const values = { value };
    let result;
    try {
      result = await inputs.use({ operation: "https_header", url, http, routineInput: true }, values, { signal });
    } finally {
      values.value = "";
    }
    check();
    if (!result?.ok || typeof result.body !== "string") throw new Error();
    grants.recordUse(grant.id);
    grants.recordAudit({ ...audit, outcome: "allowed" });
    return result.body;
  } catch {
    if (signal.aborted && signal.reason?.name === "AbortError") {
      grants.recordAudit({ ...audit, outcome: "cancelled" });
      throw signal.reason;
    }
    grants.recordRateFailure(botId);
    grants.recordAudit({ ...audit, outcome: "failed" });
    // Provider errors and HTTP bodies can contain sensitive values. They never become run history.
    throw new Error("Could not read the routine's API input. Check the saved key, permission and endpoint.");
  }
}
