// The page a guest link opens (/g). It is the same for everyone: which link it is, and its secret, are in the part of the
// address after "#", which a browser sends to nobody. The relay never learns that a guest link was opened, or which.
import { hex } from "./pure.ts";
import { PAGE_HEADERS } from "./space.ts";

/** `script` is guest-page.js.txt, made by mobile/scripts/build-guest-page.mjs from relay/guest/. */
export function guestPage(script: string): Response {
  const nonce = hex(crypto.getRandomValues(new Uint8Array(16)));
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content">
  <meta name="robots" content="noindex, nofollow">
  <meta name="referrer" content="no-referrer">
  <title>Botkins</title>
</head>
<body>
  <div id="app"></div>
  <noscript>This page needs JavaScript to open the channel.</noscript>
  <script nonce="${nonce}">${script}</script>
</body>
</html>`;
  return new Response(html, {
    headers: {
      ...PAGE_HEADERS,
      // No other site is asked for anything. blob: is a picture this page opened with the guest's own session.
      "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; font-src data:; img-src 'self' blob:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
      "x-robots-tag": "noindex, nofollow",
      "cross-origin-opener-policy": "same-origin",
      "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=()",
    },
  });
}
