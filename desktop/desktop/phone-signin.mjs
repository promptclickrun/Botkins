// A tool's browser sign-in (OAuth) done in a paired phone's browser, for a computer that has none
// to open (a terminal host) or that the person isn't sitting at.
//
// The computer runs the sign-in as it always does (desktop/oauth.mjs: discovery, its own client
// registration, PKCE, `state`), registering the relay's HTTPS bounce address (PHONE_OAUTH_REDIRECT)
// as the OAuth `redirect_uri` so servers that refuse custom schemes (such as Cloudflare) accept it.
// The relay answers 302 to the phone app's fixed custom scheme (PHONE_REDIRECT) with the query
// intact. The phone opens the page, catches PHONE_REDIRECT and hands it back with `finish`. It is
// judged against PHONE_REDIRECT (oauth.answer), and the computer exchanges the code with
// PHONE_OAUTH_REDIRECT and the PKCE verifier it made for this one sign-in. Tokens never pass
// through the phone.
//
// A server behind Microsoft Entra signs in with a code instead (oauth.mjs `deviceSignIn`): Microsoft takes
// no return address of Botkins'. Then `start` also answers `code`, the phone shows it and opens Microsoft's
// page, and `finish` with no address waits for the computer to see the sign-in done.
//
// Reached from the phone as "link.startMcpSignIn" and "link.finishMcpSignIn" (owner only: the
// link's rule for a call it has no entry for).

import { DEFAULT_RELAY_URL } from "./link/relay.mjs";

/** The phone app's return address for a tool's sign-in (its "botkins" scheme, mobile/app.config.ts). */
export const PHONE_REDIRECT = "botkins://mcp-auth";
/** The HTTPS bounce address registered as the OAuth redirect_uri (mobile/relay/src/shared.ts). */
export const PHONE_OAUTH_REDIRECT = DEFAULT_RELAY_URL + "/mcp-auth";
const PHONE_PATIENCE_MS = 10 * 60_000;
/** How long one request of the phone waits for a sign-in with a code before it says it is still open. */
const CODE_WAIT_MS = 25_000;

/**
 * @param owner  (id) → the object that signs that server in: { signIn(id, options), answerSignIn(id, address), cancelSignIn(id) }.
 */
export function phoneSignIns(owner) {
  /** id → the sign-in's promise, while one runs. */
  const running = new Map();
  /** The ids of the running sign-ins that use a code: they take no address. */
  const coded = new Set();
  /** id → the end of a sign-in with a code, kept a short while for the phone's next ask (it may come just after the end). */
  const ended = new Map();
  return {
    /**
     * Starts a sign-in and answers { url, redirect, oauthRedirect }: the page for the phone to open, the app address it waits on,
     * and the HTTPS redirect_uri registered with the OAuth server. A sign-in with a code answers { url, code, expiresIn } too.
     */
    async start(id) {
      if (typeof id !== "string" || !id) throw new Error("That tool can't be found.");
      const who = owner(id);
      if (running.has(id)) who.cancelSignIn(id);
      ended.delete(id);
      let opened;
      const page = new Promise((resolve) => (opened = resolve));
      const done = who.signIn(id, {
        redirect: PHONE_OAUTH_REDIRECT,
        answerRedirect: PHONE_REDIRECT,
        patience: PHONE_PATIENCE_MS,
        open: async (url, { code, expiresIn } = {}) => opened({ url, code, expiresIn }),
      });
      const mine = done.finally(() => {
        if (running.get(id) === mine) {
          if (coded.has(id)) {
            ended.set(id, mine);
            setTimeout(() => ended.get(id) === mine && ended.delete(id), CODE_WAIT_MS * 2).unref?.();
          }
          running.delete(id);
          coded.delete(id);
        }
      });
      mine.catch(() => {});
      running.set(id, mine);
      coded.delete(id);
      // The sign-in fails before it has a page (no client, a server that can't be found): that error is the answer.
      const shown = await Promise.race([page, done.then(() => null)]);
      if (!shown) throw new Error("That sign-in finished before it needed a browser.");
      if (shown.code) {
        coded.add(id);
        return { url: shown.url, redirect: PHONE_REDIRECT, oauthRedirect: PHONE_OAUTH_REDIRECT, code: shown.code, ...(shown.expiresIn && { expiresIn: shown.expiresIn }) };
      }
      return { url: shown.url, redirect: PHONE_REDIRECT, oauthRedirect: PHONE_OAUTH_REDIRECT };
    },
    /**
     * The address the phone's browser came back to. Answers the tool's sign-in state once the tokens are kept.
     * A sign-in with a code takes no address: this waits for it to end, at most `waitMs`, and answers
     * { pending: true } while it hasn't, so the phone asks again (one request must stay short on the relay).
     */
    async finish(id, address, { waitMs = CODE_WAIT_MS } = {}) {
      const sign = running.get(id) ?? (address === "" ? ended.get(id) : undefined);
      if (!sign) throw new Error("No sign-in is waiting. Start it again.");
      if (running.get(id) === sign && !coded.has(id)) {
        owner(id).answerSignIn(id, address);
        return await sign;
      }
      let timer;
      const later = new Promise((resolve) => (timer = setTimeout(() => resolve({ pending: true }), waitMs)));
      try {
        return await Promise.race([sign, later]);
      } finally {
        clearTimeout(timer);
      }
    },
    cancel(id) {
      if (running.has(id)) owner(id).cancelSignIn(id);
    },
  };
}
