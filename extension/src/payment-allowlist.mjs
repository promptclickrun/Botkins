// Cross-origin payment iframe allow-list for virtual card fills (Agent Payments PR 2).
//
// Shared by the MV3 service worker (`browser-controller.mjs`) and the isolated-world
// content driver (`dom-driver.mjs`) so both enforce the exact same host rules.
//
// Only these HTTPS cross-origin payment processor iframe hosts — plus the approved
// top frame — may ever receive virtual card credentials:
//   - js.stripe.com
//   - checkoutshopper-*.adyen.com
//   - assets.braintreegateway.com
//   - checkout.shopifycs.com
//   - checkout.pci.shopifyinc.com
//   - *.squarecdn.com
//
// Every non-payment secure fill (`secure.fill`) remains strictly top-frame (`frameIds: [0]`).

export const PAYMENT_IFRAME_EXACT_HOSTS = Object.freeze(new Set([
  "js.stripe.com",
  "assets.braintreegateway.com",
  "checkout.shopifycs.com",
  "checkout.pci.shopifyinc.com",
]));

const DNS_LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const ADYEN_IFRAME_HOST_RE = new RegExp(`^checkoutshopper-${DNS_LABEL}\\.adyen\\.com$`);
const SQUARECDN_IFRAME_HOST_RE = new RegExp(`^(?:${DNS_LABEL}\\.)+squarecdn\\.com$`);

export function isLoopbackHostname(hostname) {
  const h = String(hostname || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  return h === "localhost" || h === "127.0.0.1" || h === "::1";
}

export function isAllowedPaymentIframeHost(hostname) {
  const host = String(hostname || "").trim().toLowerCase().replace(/\.+$/, "");
  if (!host || host.includes("..")) return false;
  if (PAYMENT_IFRAME_EXACT_HOSTS.has(host)) return true;
  if (ADYEN_IFRAME_HOST_RE.test(host)) return true;
  if (SQUARECDN_IFRAME_HOST_RE.test(host)) return true;
  return false;
}

/**
 * Checks whether a frame URL is allowed to participate in virtual card fill.
 *
 * - Top frame (`isTopFrame: true` or `frameId === 0`): must use HTTPS (or loopback HTTP when
 *   `allowLocalHttp` is true) and match `topOrigin` when provided.
 * - Subframe (default — fails closed): must use HTTPS on standard port 443 with a hostname on the
 *   payment iframe allow-list (never arbitrary cross-origin iframes, never embedded credentials).
 *   For local integration tests ONLY, `extraTestOrigins` (never accepted from untrusted wire args)
 *   may whitelist specific loopback HTTP/HTTPS origins while refusing all other loopback/external origins.
 */
export function evaluateCardFillFrameUrl(
  url,
  { isTopFrame, frameId, topOrigin = "", allowLocalHttp = false, extraTestOrigins = null } = {},
) {
  const top = isTopFrame === true || (isTopFrame === undefined && frameId === 0);
  if (typeof url !== "string" || !url.trim()) {
    return { allowed: false, reason: "invalid_url", origin: "" };
  }
  let parsed;
  try {
    parsed = new URL(url.trim());
  } catch {
    return { allowed: false, reason: "invalid_url", origin: "" };
  }
  if (parsed.username || parsed.password) {
    return { allowed: false, reason: "credentials_in_url", origin: parsed.origin };
  }
  const protocol = parsed.protocol;
  const host = parsed.hostname.toLowerCase();
  const origin = parsed.origin && parsed.origin !== "null" ? parsed.origin : "";

  if (top) {
    const isHttps = protocol === "https:";
    const isLoopbackAllowed =
      allowLocalHttp && (protocol === "http:" || protocol === "https:") && isLoopbackHostname(host);
    if (!isHttps && !isLoopbackAllowed) {
      return { allowed: false, reason: "insecure_top_frame", origin };
    }
    if (topOrigin && origin !== topOrigin) {
      return { allowed: false, reason: "top_origin_mismatch", origin };
    }
    return { allowed: true, reason: "top_frame", origin };
  }

  if (protocol === "https:" && parsed.port === "" && isAllowedPaymentIframeHost(host)) {
    return { allowed: true, reason: "allowlisted_payment_iframe", origin };
  }

  const testOriginHit = (() => {
    if (!extraTestOrigins) return false;
    if (typeof extraTestOrigins.has === "function") return extraTestOrigins.has(origin);
    if (Array.isArray(extraTestOrigins)) return extraTestOrigins.includes(origin);
    return false;
  })();

  if (
    allowLocalHttp &&
    (protocol === "http:" || protocol === "https:") &&
    isLoopbackHostname(host) &&
    testOriginHit
  ) {
    return { allowed: true, reason: "test_loopback_allowlist", origin };
  }

  return { allowed: false, reason: "origin_not_allowlisted", origin };
}

export function isAllowedCardFillFrameUrl(url, opts = {}) {
  return evaluateCardFillFrameUrl(url, opts).allowed;
}
