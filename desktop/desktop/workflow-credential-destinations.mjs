// Where a credential attached to a workflow step may be sent.
//
// An attachment can carry `destinations`: a list of hosts ("api.example.com") or HTTPS path prefixes
// ("https://api.example.com/v3/"). During a workflow run, use_credential sends the credential only to a
// URL that one of them allows. A bare host allows that exact host on the default HTTPS port, and no
// subdomain. A prefix allows its own origin and a path that is the prefix or under it.
//
// An attachment with no `destinations` key keeps the older rule (the owner attached it in the canvas,
// and the step may use it anywhere its prompt says). An attachment whose list is present but empty
// allows nothing: a list that was given and then lost its entries must never widen to "anywhere".

import { registrableDomain } from "./link/domain-match.mjs";

export const MAX_CREDENTIAL_DESTINATIONS = 10;
const MAX_DESTINATION_LENGTH = 200;

/** One destination in its stored form, or an error that says why it is refused. */
export function cleanCredentialDestination(raw) {
  const text = typeof raw === "string" ? raw.trim() : "";
  if (!text) return { error: "A destination must be a host or an https:// address." };
  if (text.length > MAX_DESTINATION_LENGTH) return { error: `The destination "${text.slice(0, 60)}…" is too long.` };
  if (/[\s*]/.test(text)) return { error: `The destination "${text}" can't hold spaces or wildcards.` };
  const isUrl = /^[a-z][a-z0-9+.-]*:/i.test(text);
  if (isUrl && !/^https:\/\//i.test(text)) return { error: `The destination "${text}" must use https://.` };
  let url;
  try {
    url = new URL(isUrl ? text : "https://" + text);
  } catch {
    return { error: `The destination "${text}" is not a valid host or address.` };
  }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    return { error: `The destination "${text}" must be a plain https host or path, with no login, query or fragment.` };
  }
  const host = url.hostname.toLowerCase();
  if (!host.includes(".") || !registrableDomain(host)) return { error: `The destination "${text}" is not a public host.` };
  if (!isUrl) {
    if (url.port || url.pathname !== "/" || /[/?#@:]/.test(text)) {
      return { error: `Write "${text}" as a host alone (api.example.com) or as a full https:// address.` };
    }
    return { value: host };
  }
  if (url.pathname === "/" && !text.endsWith("/")) return { value: url.origin + "/" };
  return { value: url.origin + url.pathname };
}

/**
 * Cleans a list of destinations. `strict` returns the first error instead of dropping bad entries.
 * Returns `{ list }` or `{ error }`.
 */
export function cleanCredentialDestinations(raw, { strict = false } = {}) {
  if (!Array.isArray(raw)) return strict ? { error: "destinations must be a list of hosts or https:// addresses." } : { list: [] };
  if (strict && raw.length > MAX_CREDENTIAL_DESTINATIONS) {
    return { error: `A credential can have at most ${MAX_CREDENTIAL_DESTINATIONS} destinations.` };
  }
  const list = [];
  for (const item of raw) {
    const cleaned = cleanCredentialDestination(item);
    if (cleaned.error) {
      if (strict) return { error: cleaned.error };
      continue;
    }
    if (!list.includes(cleaned.value)) list.push(cleaned.value);
    if (list.length >= MAX_CREDENTIAL_DESTINATIONS) break;
  }
  return { list };
}

/** Whether `target` (a full URL) is allowed by one of the stored destinations. */
export function credentialDestinationAllowed(target, destinations) {
  if (!Array.isArray(destinations)) return true;
  let url;
  try {
    url = new URL(String(target ?? ""));
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.username || url.password) return false;
  const host = url.hostname.toLowerCase();
  for (const entry of destinations) {
    if (typeof entry !== "string" || !entry) continue;
    if (!entry.startsWith("https://")) {
      if (host === entry && !url.port) return true;
      continue;
    }
    let pin;
    try {
      pin = new URL(entry);
    } catch {
      continue;
    }
    if (pin.origin !== url.origin) continue;
    const prefix = pin.pathname;
    if (prefix === "/" || url.pathname === prefix) return true;
    const base = prefix.endsWith("/") ? prefix : prefix + "/";
    if (url.pathname.startsWith(base)) return true;
  }
  return false;
}
