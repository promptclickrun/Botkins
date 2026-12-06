// Where a live voice from this window may send the microphone, when another computer started the session
// (desktop/remote-live.mjs). Pairing proves that computer is who it says; it doesn't prove the address it hands
// back is the voice provider's. So this computer checks every address against the provider the session is with,
// and does the WebRTC offer and answer itself, over that provider's TLS, with the short-lived secret the other
// computer minted ("live-endpoint-v1"). The other computer never sees the offer, and so can't choose who gets
// the audio. A session whose provider, kind or address doesn't match is refused before any audio leaves.
//
// The provider's key stays on that computer. Only the short-lived secret (minutes, one session's settings) is here.

/** The hosts each provider's live voice is at. Azure is the person's own resource on Azure's domains. */
const HOSTS = {
  openai: (host) => host === "api.openai.com",
  azure: (host) => /^[a-z0-9][a-z0-9-]{0,62}\.(openai\.azure\.com|cognitiveservices\.azure\.com|services\.ai\.azure\.com)$/.test(host),
  gemini: (host) => host === "generativelanguage.googleapis.com",
  elevenlabs: (host) => host === "api.elevenlabs.io" || /^[a-z0-9-]+\.elevenlabs\.io$/.test(host),
};
/** The session kinds each provider's live voice comes as. */
const KINDS = { openai: ["openai-ws"], azure: ["openai-ws"], gemini: ["gemini-ws"], elevenlabs: ["elevenlabs-ws"] };
export const WRONG_PLACE = "The live voice's address isn't the voice provider's, so nothing was sent. Check Settings › Voice on that computer.";

/** `address`'s origin when it is `scheme`, else null. */
function originOf(address, scheme) {
  try {
    const url = new URL(String(address));
    return url.protocol === scheme ? url.origin.toLowerCase() : null;
  } catch {
    return null;
  }
}

/** Whether `address` is a secure (`wss:` or `https:`) address of `provider`'s, with no user or password in it. */
export function providerAddress(provider, address, scheme) {
  let url;
  try {
    url = new URL(String(address));
  } catch {
    return false;
  }
  return url.protocol === scheme && !url.username && !url.password && (url.port === "" || url.port === "443") && !!HOSTS[provider]?.(url.hostname.toLowerCase());
}

/**
 * Checks a session another computer started for this window: its provider is one this window can talk to by
 * itself, its kind fits that provider, and every address in it is that provider's. Throws WRONG_PLACE otherwise.
 * An OpenAI or Azure session must carry `calls`, the provider's own address for the offer.
 */
export function checkSession(session, { webrtc = false, azureOrigin } = {}) {
  const provider = session?.provider;
  if (!Object.hasOwn(KINDS, provider) || !KINDS[provider].includes(session?.kind)) throw new Error(WRONG_PLACE);
  if (!providerAddress(provider, session.url, "wss:")) throw new Error(WRONG_PLACE);
  // Azure: the person's own resource, the one chosen in Settings › Voice, and no other Azure resource.
  if (provider === "azure") {
    const chosen = originOf(azureOrigin, "https:");
    if (!chosen || originOf(session.url, "wss:") !== chosen.replace(/^https:/, "wss:")) throw new Error(WRONG_PLACE);
    if (webrtc && originOf(session.calls, "https:") !== chosen) throw new Error(WRONG_PLACE);
  }
  if (session.kind === "openai-ws") {
    if (typeof session.token !== "string" || !session.token) throw new Error(WRONG_PLACE);
    if (webrtc && !providerAddress(provider, session.calls, "https:")) throw new Error(WRONG_PLACE);
    if (webrtc && !/\/realtime\/calls$/.test(new URL(session.calls).pathname)) throw new Error(WRONG_PLACE);
  }
  return session;
}

/**
 * The WebRTC offer, sent by this computer to the provider's own address with the short-lived secret, and its
 * answer. `fetch` is this computer's own, so the TLS certificate is the provider's, not the other computer's.
 */
export async function exchangeOffer(session, sdp, fetchImpl = globalThis.fetch, { azureOrigin } = {}) {
  checkSession(session, { webrtc: true, azureOrigin });
  if (typeof sdp !== "string" || !sdp.startsWith("v=0") || sdp.length > 100_000) throw new Error("That connection offer isn't valid.");
  const form = new FormData();
  form.set("sdp", sdp);
  const response = await fetchImpl(session.calls, { method: "POST", headers: { Authorization: "Bearer " + session.token }, body: form, redirect: "error" });
  if (!response.ok) throw new Error("The voice provider didn't take the call (" + response.status + "). Try again.");
  const answer = await response.text();
  if (!answer.startsWith("v=0")) throw new Error("The voice provider sent back something unexpected.");
  const location = response.headers?.get?.("location");
  const callId = typeof location === "string" ? location.split("?")[0].split("/").filter(Boolean).at(-1) : undefined;
  return { id: session.id, kind: "webrtc", sdp: answer, ...(callId && /^[\w.-]{1,100}$/.test(callId) && { callId }) };
}
