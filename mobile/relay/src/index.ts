// The Botkins relay: a Worker in front of Durable Objects for rooms, invite cards and the sealed
// copies of spaces shared by link.
//
// The host and phone wire formats are documented in ../README.md. A v3 room retains a bounded
// set of opaque requests in instance memory for short transport gaps. It never inspects their bodies.
// Logs contain only event kinds, counts and close codes or fixed reasons.

import { PendingRequests } from "./pending.ts";
import { RoomFlow, WEDGED_CLOSE, WEDGED_REASON } from "./flow.ts";
import { DurableObject } from "cloudflare:workers";
import { HOST_GROUP_LENGTH, HOST_PROTOCOL, HOST_PROTOCOL_V3, PHONE_PROTOCOL, hex, hostProof, hostProofV3, networkOf, sha256, unhex } from "./pure.ts";
import { handleFeedback } from "./feedback.ts";
import { readPublicClip } from './public-clip.ts';
import {
  GITHUB_AGENT_SLUG_DEFAULT,
  GITHUB_CLAIM_MAX,
  GITHUB_CLAIM_TTL_MS,
  GITHUB_DELIVERY_DEDUPE_MAX,
  GITHUB_DELIVERY_DEDUPE_TTL_MS,
  GITHUB_EVENTS_PATH,
  GITHUB_NONCE_MAX,
  GITHUB_NONCE_TTL_MS,
  GITHUB_SETUP_PATH,
  agentAppOf,
  allowsLegacyUserTokenAuth,
  authorizeSubscribedRepos,
  checkGitHubWebhookRequest,
  clampPermissionsForRepoAccess,
  fetchInstallationRepos,
  githubSetupResultPage,
  mintSingleRepoInstallationToken,
  accessRecheckMsOf,
  checkBinderRepoAccess,
  confirmInstallationEnded,
  normalizeRepoPermissions,
  verifyGitHubClaimRequest,
  verifyGitHubInstallationsListRequest,
  verifyGitHubInstallationOAuth,
  verifyGitHubSetupState,
  verifyGitHubSubscribe,
  verifyGitHubTokenRequest,
  verifyGitHubUnbindRequest,
} from "./github.ts";
import { handlePush } from "./push.ts";
import { guestPage } from "./guest.ts";
import { spaceFrame, spacePage, keptPicture } from "./space.ts";
import spaceFrameScript from "./space-frame.js.txt";
import guestPageScript from "./guest-page.js.txt";
import spacePageScript from "./space-page.js.txt";
import {
  BASE64URL_22,
  BASE64URL_43,
  INVITE_ROUTE,
  MAX_MESSAGE,
  MAX_PER_FROM,
  MAX_PHONES,
  MAX_PHONE_MESSAGE,
  MAX_V3_HOSTS,
  NOTICE_ANSWER_ACCEPTED,
  NOTICE_HOST_CLOSED,
  NOTICE_OFFLINE,
  NOTICE_PHONE_CLOSED,
  REQUEST,
  ROOM_NAME,
  ROUTE,
  SPACE_PAGE_ROUTE,
  SPACE_PIECE,
  SPACE_ROUTE,
  V3_FAST_HEARTBEAT,
  V3_FAST_SILENCE,
  V3_HEARTBEAT_PROBE,
  V3_LEGACY_SILENCE,
  V3_RECONNECT_WINDOW,
  V3_RESEAT_CLOSE,
  type InviteBody,
  type SpaceOwnerState,
  MAX_SPACE_BYTES_ALL,
  admitSpace,
  checkInviteDelete,
  checkInvitePut,
  checkSpaceDelete,
  checkSpacePut,
  joinPage,
  mcpAuthRedirect,
  plain,
  prefixed,
  readU32,
  spaceBytes,
  spaceGoneUntil,
  spacePutAllowed,
  u32Bytes,
} from "./shared.ts";

const RECOVERY_KEY = "room:recovery";
const SEAT_KEY = "room:seat";
const PENDING_KEY = "room:pending";
// The Worker sets these two headers itself. The Durable Object is only reachable through this Worker.
const KIND_HEADER = "x-relay-kind";
const FROM_HEADER = "x-relay-from";
const HOST_VERSION_HEADER = "x-relay-host-version";
const HOST_GROUP_HEADER = "x-relay-host-group";
const ROOM_NAME_HEADER = "x-relay-room-name";
const INVITE_OWNER_HEADER = "x-relay-invite-owner";
const ROOM_NAME_KEY = "room:name";

const OPEN = 1;

async function putInvite(request: Request, env: Env, lookup: string): Promise<Response> {
  const checked = await checkInvitePut(request, lookup);
  if (checked instanceof Response) return checked;
  const forwarded = new Request("https://invite.internal/", {
    method: "PUT",
    headers: { "content-type": "application/json", [INVITE_OWNER_HEADER]: checked.owner },
    body: JSON.stringify(checked.body),
  });
  return env.INVITE.getByName(lookup).fetch(forwarded);
}

async function deleteInvite(request: Request, env: Env, lookup: string): Promise<Response> {
  const checked = await checkInviteDelete(request, lookup);
  if (checked instanceof Response) return checked;
  const forwarded = new Request("https://invite.internal/", {
    method: "DELETE",
    headers: { [INVITE_OWNER_HEADER]: checked.owner },
  });
  return env.INVITE.getByName(lookup).fetch(forwarded);
}

const SPACE_TIME_HEADER = "x-relay-space-time";
const SPACE_EXPIRES_HEADER = "x-relay-space-expires";
const SPACE_OWNER_HEADER = "x-relay-space-owner";

/** A space's sealed copy: put and taken back by its computer, read by anyone with the link. */
async function handleSpace(request: Request, env: Env, limited: boolean, network: string, shareId: string): Promise<Response> {
  if (limited && !(await env.REQUESTS.limit({ key: network })).success) return plain("Too many requests", 429);
  if (!BASE64URL_22.test(shareId)) return plain("Not found", 404);
  const copy = env.SPACE.getByName(shareId);
  if (request.method === "GET") {
    if (limited && !(await env.SPACES.limit({ key: network })).success) return plain("Too many requests", 429);
    return copy.fetch(new Request("https://space.internal/"));
  }
  if (request.method === "PUT") {
    const checked = await checkSpacePut(request, shareId);
    if (checked instanceof Response) return checked;
    // How many copies one computer holds, and how often it puts one.
    const admitted = await env.SPACE_OWNER.getByName(checked.owner).fetch(
      new Request("https://owner.internal/admit", { method: "POST", headers: { [SPACE_OWNER_HEADER]: checked.owner }, body: JSON.stringify({ shareId, expiresAt: checked.expiresAt, size: checked.body.length }) }),
    );
    if (admitted.status === 507) return plain("Insufficient storage", 507);
    if (!admitted.ok) return plain("Too many requests", 429);
    return copy.fetch(
      new Request("https://space.internal/", {
        method: "PUT",
        headers: { [SPACE_TIME_HEADER]: String(checked.time), [SPACE_EXPIRES_HEADER]: String(checked.expiresAt) },
        body: checked.body,
      }),
    );
  }
  if (request.method === "DELETE") {
    const checked = await checkSpaceDelete(request, shareId);
    if (checked instanceof Response) return checked;
    const answer = await copy.fetch(new Request("https://space.internal/", { method: "DELETE", headers: { [SPACE_TIME_HEADER]: String(checked.time) } }));
    if (answer.status === 204 || answer.status === 404) {
      await env.SPACE_OWNER.getByName(checked.owner).fetch(new Request("https://owner.internal/forget", { method: "POST", headers: { [SPACE_OWNER_HEADER]: checked.owner }, body: JSON.stringify({ shareId }) }));
    }
    return answer;
  }
  return plain("Not found", 404);
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);
    // One network (an IPv4 address, or an IPv6 /64) is one source for the limits and for `from`.
    const network = networkOf(request.headers.get("CF-Connecting-IP") ?? "local");
    // The generated type knows only the deployed value ("on"); a local test run passes "off".
    const limited = (env.RATE_LIMITS as string) !== "off";
    // Push notifications: its own checks, in ./push.ts. It counts against the network limit first.
    if (url.pathname === "/v1/push") return handlePush(request, env, limited, network);
    // Bug reports and feature requests become GitHub issues: its own checks, in ./feedback.ts.
    if (url.pathname === "/v1/feedback") return handleFeedback(request, env, limited, network, fetch, (promise) => ctx.waitUntil(promise));
    if (url.pathname === '/v2/feedback') return handleFeedback(request, env, limited, network, fetch, promise=>ctx.waitUntil(promise));
    if (url.pathname.startsWith('/v2/feedback/')) {
      if (limited && !(await env.REQUESTS.limit({key:network})).success) return plain('Too many requests',429);
      return readPublicClip(request,env);
    }
    // GitHub App webhooks ("Botkins Agent"): HMAC-verified, rate-limited, deduped, fanned out to bound & subscribed hosts.
    if (url.pathname === GITHUB_EVENTS_PATH) return handleGitHubWebhook(request, env, limited, network);
    // GitHub App installation OAuth setup callback ("Botkins Agent"): binds installation_id -> room.
    if (url.pathname === GITHUB_SETUP_PATH) return handleGitHubSetup(request, env, limited, network);
    const space = SPACE_ROUTE.exec(url.pathname);
    if (space) return handleSpace(request, env, limited, network, space[1]!);
    const invite = INVITE_ROUTE.exec(url.pathname);
    if (invite) {
      const lookup = invite[1]!;
      if (limited && !(await env.REQUESTS.limit({ key: network })).success) return plain("Too many requests", 429);
      if (!BASE64URL_43.test(lookup)) return plain("Not found", 404);
      if (request.method === "GET") {
        if (limited && !(await env.INVITES.limit({ key: network })).success) return plain("Too many requests", 429);
        return env.INVITE.getByName(lookup).fetch(new Request("https://invite.internal/"));
      }
      if (request.method === "PUT") return putInvite(request, env, lookup);
      if (request.method === "DELETE") return deleteInvite(request, env, lookup);
      return plain("Not found", 404);
    }
    const route = ROUTE.exec(url.pathname);
    const room = route?.[2] ?? "";
    // Only a GET that asks for a socket on a well-formed room is a new socket. Whatever else comes
    // in (another method, a bad name, a plain page) is counted as an ordinary request first, so no
    // kind of junk gets past the limits.
    const socket = request.method === "GET" && !!route && ROOM_NAME.test(room) && request.headers.get("Upgrade")?.toLowerCase() === "websocket";

    if (!socket) {
      if (limited && !(await env.REQUESTS.limit({ key: network })).success) return plain("Too many requests", 429);
      if (request.method !== "GET") return plain("Not found", 404);
      if (url.pathname === "/") return plain("Botkins relay. Messages pass through sealed.");
      if (url.pathname === "/v1/health") return Response.json({ ok: true });
      if (url.pathname === "/join") return joinPage();
      if (url.pathname === "/mcp-auth") return mcpAuthRedirect(url);
      // A shared space's page is the same for every id: the relay never learns what a link opens.
      if (url.pathname === "/g") return guestPage(guestPageScript);
      if (url.pathname === "/s/frame") return spaceFrame(spaceFrameScript);
      const page = SPACE_PAGE_ROUTE.exec(url.pathname);
      if (page) return BASE64URL_22.test(page[1]!) ? spacePage(spacePageScript) : plain("Not found", 404);
      // Pictures are served without the Worker; only a file that isn't there reaches this.
      const picture = url.pathname.startsWith("/s/botkin/") && keptPicture(url.pathname.slice("/s/botkin/".length));
      if (picture) return Response.redirect(new URL("/s/botkin/" + picture, url).href, 302);
      if (!route || !ROOM_NAME.test(room)) return plain("Not found", 404);
      return plain("Expected a WebSocket", 426);
    }
    const kind = route[1] === "host" ? "host" : "phone";
    // New sockets are counted before any other work is done for them.
    if (limited && !(await env.SOCKETS.limit({ key: network })).success) return plain("Too many requests", 429);

    const offered = (request.headers.get("Sec-WebSocket-Protocol") ?? "")
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean);

    let hostVersion = "";
    let hostGroup = "";
    if (kind === "host") {
      // The computer proves it owns the room by signing with the key the room is a hash of.
      // Nothing secret is sent, so nothing here can be replayed for long: the signature holds a time.
      if (offered.includes(HOST_PROTOCOL_V3)) {
        if (!(await hostProofV3(offered, room, Math.floor(Date.now() / 1000)))) return plain("Unauthorized", 401);
        hostVersion = "v3";
        hostGroup = offered.find((entry) => entry.startsWith("g."))?.slice(2) ?? "";
        if (!new RegExp(`^[A-Za-z0-9_-]{${HOST_GROUP_LENGTH}}$`).test(hostGroup)) return plain("Unauthorized", 401);
      } else {
        if (!(await hostProof(offered, room, Math.floor(Date.now() / 1000)))) return plain("Unauthorized", 401);
        hostVersion = "v2";
      }
    } else if (!offered.includes(PHONE_PROTOCOL)) {
      return plain("Bad request", 400);
    }

    // `from` stands for the client's network without revealing it, and differs per room.
    const from = hex((await sha256(room + ":" + network)).subarray(0, 8));

    // Build the headers from scratch: nothing the client sent can reach the Durable Object.
    const headers: Record<string, string> = { Upgrade: "websocket", [KIND_HEADER]: kind, [FROM_HEADER]: from, [ROOM_NAME_HEADER]: room };
    if (kind === "host") {
      headers[HOST_VERSION_HEADER] = hostVersion;
      if (hostVersion === "v3") headers[HOST_GROUP_HEADER] = hostGroup;
    }
    const forwarded = new Request("https://room.internal/", { headers });
    return env.ROOM.getByName(room).fetch(forwarded);
  },
} satisfies ExportedHandler<Env>;

async function handleGitHubSetup(request: Request, env: Env, limited: boolean, network: string): Promise<Response> {
  if (limited && !(await env.REQUESTS.limit({ key: network })).success) return plain("Too many requests", 429);
  if (request.method !== "GET") return plain("Method not allowed", 405);
  const app = agentAppOf(env);
  if (!app) {
    return githubSetupResultPage({ ok: false, message: "Botkins Agent GitHub App credentials are not configured on this relay." });
  }
  const url = new URL(request.url);
  const code = (url.searchParams.get("code") ?? "").trim();
  const stateParam = (url.searchParams.get("state") ?? "").trim();
  const instParam = (url.searchParams.get("installation_id") ?? "").trim();
  const installationId = /^\d{1,12}$/.test(instParam) ? Number(instParam) : 0;

  if (!code || !stateParam || !installationId) {
    return githubSetupResultPage({ ok: false, message: "Missing installation_id, code, or state from GitHub." });
  }

  const verifiedState = await verifyGitHubSetupState(stateParam);
  if (!verifiedState.ok) {
    log("github_setup", { status: 400, reason: verifiedState.error });
    return githubSetupResultPage({
      ok: false,
      message: verifiedState.error === "expired_state"
        ? "This install link expired (10-minute limit). Start again from Botkins Settings › GitHub."
        : "This install link signature is invalid. Start again from Botkins Settings › GitHub.",
    });
  }

  const router = env.GITHUB_ROUTER.getByName("all");
  const nonceRes = await router.fetch(
    new Request("https://github-router.internal/consume-nonce", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ nonce: verifiedState.nonce, until: Math.max(Date.now() + GITHUB_NONCE_TTL_MS, verifiedState.exp * 1000) }),
    }),
  );
  if (!nonceRes.ok) {
    log("github_setup", { status: 400, reason: "replayed_nonce" });
    return githubSetupResultPage({ ok: false, message: "This install link was already used. Start again from Botkins Settings › GitHub." });
  }

  const oauth = await verifyGitHubInstallationOAuth(app, code, installationId, {
    apiBase: env.GITHUB_API_BASE || undefined,
    webBase: env.GITHUB_WEB_BASE || undefined,
  });
  if (!oauth.ok) {
    log("github_setup", { status: oauth.status, reason: oauth.error });
    return githubSetupResultPage({
      ok: false,
      message: oauth.error === "installation_not_authorized"
        ? "GitHub confirmed you do not have access to that installation."
        : "GitHub could not verify this installation. Please try again.",
    });
  }

  const bindRes = await router.fetch(
    new Request("https://github-router.internal/bind", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ room: verifiedState.room, installation: oauth.installation }),
    }),
  );
  if (!bindRes.ok) {
    log("github_setup", { status: 503, reason: "router_bind_failed" });
    return githubSetupResultPage({ ok: false, message: "Could not save installation binding. Please try again." });
  }

  // Push updated installation list to the connected host immediately if online.
  try {
    const listRes = await router.fetch(
      new Request("https://github-router.internal/room-installations", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ room: verifiedState.room }),
      }),
    );
    if (listRes.ok) {
      const data = (await listRes.json()) as { installations?: unknown[] };
      await env.ROOM.getByName(verifiedState.room).fetch(
        new Request("https://room.internal/github-deliver", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            type: "github-installations",
            version: 1,
            appSlug: app.appSlug,
            installations: data.installations ?? [],
          }),
        }),
      );
    }
  } catch {}

  log("github_setup", { status: 200, repos: oauth.installation.repos.length });
  return githubSetupResultPage({
    ok: true,
    accountLogin: oauth.installation.accountLogin,
    repoCount: oauth.installation.repos.length,
  });
}

/** Sends each affected room its installations as they are now, so its host sees a revocation at once. */
async function pushRoomInstallations(env: Env, rooms: readonly string[]): Promise<void> {
  const router = env.GITHUB_ROUTER.getByName("all");
  const appSlug = agentAppOf(env)?.appSlug || env.GITHUB_AGENT_APP_SLUG || GITHUB_AGENT_SLUG_DEFAULT;
  for (const room of rooms) {
    try {
      const listRes = await router.fetch(
        new Request("https://github-router.internal/room-installations", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ room }),
        }),
      );
      if (!listRes.ok) continue;
      const data = (await listRes.json()) as { installations?: unknown[] };
      await env.ROOM.getByName(room).fetch(
        new Request("https://room.internal/github-deliver", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ type: "github-installations", version: 1, appSlug, installations: data.installations ?? [] }),
        }),
      );
    } catch {}
  }
}

/**
 * Unbinds an installation GitHub no longer serves (found lazily, when minting a token answers 404 or
 * "suspended"), exactly as an `installation` deleted/suspend webhook would, and tells the bound hosts.
 */
async function revokeInstallation(env: Env, installationId: number, action: "deleted" | "suspend"): Promise<void> {
  try {
    const res = await env.GITHUB_ROUTER.getByName("all").fetch(
      new Request("https://github-router.internal/installation-event", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ deliveryId: `mint-${action}-${installationId}-${Date.now()}`, event: "installation", action, installationId }),
      }),
    );
    if (!res.ok) return;
    const result = (await res.json()) as { affectedRooms?: string[] };
    log("github_installation_revoked", { action, rooms: (result.affectedRooms ?? []).length });
    await pushRoomInstallations(env, result.affectedRooms ?? []);
  } catch {}
}

/**
 * Checks the binder's access to `repo` again with GitHub for each binding that is due (see
 * `GITHUB_ACCESS_RECHECK_MS`): one room's before a token, or every subscribed room's before a delivery.
 * Lowered access is written back, lost access drops the repo (and the binding when no repo is left), and
 * a confirmed uninstall or suspension unbinds the installation. GitHub being unreachable changes nothing.
 */
async function recheckRepoAccess(
  env: Env,
  repo: string,
  target: { room: string } | { installationId: number },
): Promise<void> {
  const app = agentAppOf(env);
  if (!app) return;
  const router = env.GITHUB_ROUTER.getByName("all");
  try {
    const dueRes = await router.fetch(
      new Request("https://github-router.internal/access-due", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...target, repo, maxAgeMs: accessRecheckMsOf(env.GITHUB_ACCESS_RECHECK_MS) }),
      }),
    );
    if (!dueRes.ok) return;
    const { due = [] } = (await dueRes.json()) as { due?: Array<{ room: string; installationId: number; login: string }> };
    const ended = new Set<number>();
    for (const entry of due) {
      if (ended.has(entry.installationId)) continue;
      const result = await checkBinderRepoAccess(app, entry.installationId, repo, entry.login, {
        apiBase: env.GITHUB_API_BASE || undefined,
      });
      if (result.kind === "installation_gone" || result.kind === "installation_suspended") {
        ended.add(entry.installationId);
        await revokeInstallation(env, entry.installationId, result.kind === "installation_gone" ? "deleted" : "suspend");
        continue;
      }
      if (result.kind !== "access") {
        log("github_access_check", { error: result.error });
        continue;
      }
      const res = await router.fetch(
        new Request("https://github-router.internal/access-result", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ room: entry.room, installationId: entry.installationId, repo, ...result }),
        }),
      );
      if (!res.ok) continue;
      const outcome = (await res.json()) as { changed?: boolean; removed?: boolean };
      if (outcome.changed) {
        log("github_access_changed", { removed: outcome.removed ? 1 : 0 });
        await pushRoomInstallations(env, [entry.room]);
      }
    }
  } catch {}
}

async function handleGitHubWebhook(request: Request, env: Env, limited: boolean, network: string): Promise<Response> {
  const checked = await checkGitHubWebhookRequest(request, env.GITHUB_WEBHOOK_SECRET, {
    checkIp: async () => !limited || (await env.GITHUB_IP.limit({ key: network })).success,
    checkInstallation: async (key) => !limited || (await env.GITHUB_INSTALL.limit({ key })).success,
  });
  if (checked instanceof Response) return checked;

  const router = env.GITHUB_ROUTER.getByName("all");

  if (checked.kind === "installation") {
    let repos = checked.repositories;
    const app = agentAppOf(env);
    if (
      checked.event === "installation" &&
      (checked.action === "created" || checked.action === "unsuspend") &&
      checked.repositorySelection === "all" &&
      app
    ) {
      const fetched = await fetchInstallationRepos(app, checked.installationId, {
        apiBase: env.GITHUB_API_BASE || undefined,
      });
      if (fetched.length) repos = fetched;
    }

    const updateRes = await router.fetch(
      new Request("https://github-router.internal/installation-event", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          deliveryId: checked.deliveryId,
          event: checked.event,
          action: checked.action,
          installationId: checked.installationId,
          accountLogin: checked.accountLogin,
          accountType: checked.accountType,
          repositorySelection: checked.repositorySelection,
          repositories: repos,
          repositoriesAdded: checked.repositoriesAdded,
          repositoriesRemoved: checked.repositoriesRemoved,
        }),
      }),
    );
    if (!updateRes.ok) return Response.json({ error: "router_error" }, { status: 503, headers: { "cache-control": "no-store" } });
    const result = (await updateRes.json()) as { duplicate?: boolean; affectedRooms?: string[] };
    if (result.duplicate) {
      return Response.json({ ok: true, duplicate: true }, { status: 202, headers: { "cache-control": "no-store" } });
    }
    const appSlug = app?.appSlug || env.GITHUB_AGENT_APP_SLUG || GITHUB_AGENT_SLUG_DEFAULT;
    for (const room of result.affectedRooms ?? []) {
      try {
        const listRes = await router.fetch(
          new Request("https://github-router.internal/room-installations", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ room }),
          }),
        );
        if (listRes.ok) {
          const data = (await listRes.json()) as { installations?: unknown[] };
          await env.ROOM.getByName(room).fetch(
            new Request("https://room.internal/github-deliver", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                type: "github-installations",
                version: 1,
                appSlug,
                installations: data.installations ?? [],
              }),
            }),
          );
        }
      } catch {}
    }
    log("github_installation_event", { event: checked.event, action: checked.action, rooms: (result.affectedRooms ?? []).length });
    return Response.json({ ok: true }, { status: 202, headers: { "cache-control": "no-store" } });
  }

  if (checked.kind === "membership") {
    const updateRes = await router.fetch(
      new Request("https://github-router.internal/membership-event", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          deliveryId: checked.deliveryId,
          event: checked.event,
          action: checked.action,
          installationId: checked.installationId,
          accountLogin: checked.accountLogin,
          memberLogin: checked.memberLogin,
        }),
      }),
    );
    if (!updateRes.ok) return Response.json({ error: "router_error" }, { status: 503, headers: { "cache-control": "no-store" } });
    const result = (await updateRes.json()) as { duplicate?: boolean; affectedRooms?: string[] };
    if (result.duplicate) {
      return Response.json({ ok: true, duplicate: true }, { status: 202, headers: { "cache-control": "no-store" } });
    }
    const app = agentAppOf(env);
    const appSlug = app?.appSlug || env.GITHUB_AGENT_APP_SLUG || GITHUB_AGENT_SLUG_DEFAULT;
    for (const room of result.affectedRooms ?? []) {
      try {
        const listRes = await router.fetch(
          new Request("https://github-router.internal/room-installations", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ room }),
          }),
        );
        if (listRes.ok) {
          const data = (await listRes.json()) as { installations?: unknown[] };
          await env.ROOM.getByName(room).fetch(
            new Request("https://room.internal/github-deliver", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                type: "github-installations",
                version: 1,
                appSlug,
                installations: data.installations ?? [],
              }),
            }),
          );
        }
      } catch {}
    }
    log("github_membership_event", { event: checked.event, action: checked.action, rooms: (result.affectedRooms ?? []).length });
    return Response.json({ ok: true }, { status: 202, headers: { "cache-control": "no-store" } });
  }

  const legacyMode = allowsLegacyUserTokenAuth(env);
  if (checked.installationId !== null) {
    await recheckRepoAccess(env, checked.repositoryLower, { installationId: checked.installationId });
  }
  const routerResp = await router.fetch(
    new Request("https://github-router.internal/route", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        deliveryId: checked.deliveryId,
        repo: checked.repositoryLower,
        installationId: checked.installationId,
        allowUnboundLegacy: legacyMode,
      }),
    }),
  );
  if (!routerResp.ok) return Response.json({ error: "router_error" }, { status: 503, headers: { "cache-control": "no-store" } });
  const routed = (await routerResp.json()) as { duplicate?: boolean; rooms?: string[] };
  if (routed.duplicate) {
    log("github_delivery", { event: checked.event, status: 202, duplicate: 1, delivered: 0 });
    return Response.json({ ok: true, duplicate: true, delivered: 0 }, { status: 202, headers: { "cache-control": "no-store" } });
  }
  const rooms = Array.isArray(routed.rooms) ? routed.rooms : [];
  if (!rooms.length) {
    log("github_delivery", { event: checked.event, status: 204, delivered: 0 });
    return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
  }

  const frameText = JSON.stringify(checked.frame);
  const results = await Promise.all(
    rooms.map(async (room) => {
      try {
        const res = await env.ROOM.getByName(room).fetch(
          new Request("https://room.internal/github-deliver", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: frameText,
          }),
        );
        return res.status === 202;
      } catch {
        return false;
      }
    }),
  );
  const delivered = results.filter(Boolean).length;
  log("github_delivery", { event: checked.event, status: delivered > 0 ? 202 : 204, targets: rooms.length, delivered });
  if (delivered > 0) {
    return Response.json({ ok: true, delivered }, { status: 202, headers: { "cache-control": "no-store" } });
  }
  return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
}

type StoredInvite = { card: string; expiresAt: number; owner: string };

async function readStoredInvite(storage: DurableObjectStorage): Promise<StoredInvite | null> {
  const stored = await storage.get<StoredInvite>("invite");
  if (!stored || typeof stored.card !== "string" || typeof stored.owner !== "string" || !Number.isSafeInteger(stored.expiresAt)) return null;
  return stored;
}

/** One sealed invite card, named by the hash of its invite code. */
export class Invite extends DurableObject<Env> {
  async fetch(request: Request): Promise<Response> {
    const owner = request.headers.get(INVITE_OWNER_HEADER);
    const stored = await readStoredInvite(this.ctx.storage);
    const now = Date.now();
    if (stored && stored.expiresAt <= now) await this.clear();
    const current = stored && stored.expiresAt > now ? stored : null;

    if (request.method === "GET") {
      if (!current) return plain("Not found", 404);
      return Response.json({ card: current.card }, { headers: { "cache-control": "no-store" } });
    }
    if (!owner) return plain("Bad request", 400);
    if (request.method === "PUT") {
      if (current && current.owner !== owner) return plain("Forbidden", 403);
      let body: InviteBody;
      try {
        body = (await request.json()) as InviteBody;
      } catch {
        return plain("Bad request", 400);
      }
      await this.ctx.storage.put("invite", { ...body, owner } satisfies StoredInvite);
      await this.ctx.storage.setAlarm(body.expiresAt);
      return new Response(null, { status: 204 });
    }
    if (request.method === "DELETE") {
      if (!current) return plain("Not found", 404);
      if (current.owner !== owner) return plain("Forbidden", 403);
      await this.clear();
      return new Response(null, { status: 204 });
    }
    return plain("Not found", 404);
  }

  async alarm(): Promise<void> {
    const stored = await readStoredInvite(this.ctx.storage);
    if (stored && stored.expiresAt > Date.now()) {
      await this.ctx.storage.setAlarm(stored.expiresAt);
      return;
    }
    await this.clear();
  }

  private async clear(): Promise<void> {
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }
}

type StoredSpace = { time: number; expiresAt: number; size: number; pieces: number };

/**
 * One space's sealed copy, named by its share id. The bytes are opaque here: the key that opens
 * them is in the link's fragment and never reaches the relay. `gone` is the signed time of the last
 * DELETE, kept for a while so a PUT that was on its way cannot put the space out again.
 */
export class Space extends DurableObject<Env> {
  async fetch(request: Request): Promise<Response> {
    // The body is read before anything is read from storage: from the first read to the write no other
    // request can run in between, so a DELETE is either wholly before this PUT's check or after its write.
    const body = request.method === "PUT" ? new Uint8Array(await request.arrayBuffer()) : null;
    const now = Date.now();
    const storage = this.ctx.storage;
    let held = (await storage.get<StoredSpace>("meta")) ?? null;
    let gone = (await storage.get<number>("gone")) ?? null;
    if (held && held.expiresAt <= now) {
      await this.drop(held);
      held = null;
    }
    if (gone !== null && spaceGoneUntil(gone) <= now) {
      await storage.delete("gone");
      gone = null;
    }

    if (request.method === "GET") {
      if (!held) return plain("Not found", 404);
      const pieces = await storage.get<Uint8Array>(pieceKeys(held.pieces));
      const whole = new Uint8Array(held.size);
      let at = 0;
      for (const key of pieceKeys(held.pieces)) {
        const piece = pieces.get(key);
        if (!piece || at + piece.length > held.size) return plain("Not found", 404);
        whole.set(piece, at);
        at += piece.length;
      }
      if (at !== held.size) return plain("Not found", 404);
      return new Response(whole, { headers: { "content-type": "application/octet-stream", "cache-control": "no-store", "x-content-type-options": "nosniff" } });
    }
    const time = Number(request.headers.get(SPACE_TIME_HEADER));
    if (!Number.isSafeInteger(time)) return plain("Bad request", 400);
    if (request.method === "PUT") {
      const expiresAt = Number(request.headers.get(SPACE_EXPIRES_HEADER));
      if (!Number.isSafeInteger(expiresAt)) return plain("Bad request", 400);
      if (!body || !spacePutAllowed(held?.time ?? null, gone, time)) return plain("Conflict", 409);
      const entries: Record<string, unknown> = {};
      const count = Math.ceil(body.length / SPACE_PIECE);
      for (let n = 0; n < count; n++) entries["p:" + n] = body.subarray(n * SPACE_PIECE, (n + 1) * SPACE_PIECE);
      entries.meta = { time, expiresAt, size: body.length, pieces: count } satisfies StoredSpace;
      // One write: no await between them, so a reader sees the old copy or the new one, never a mix.
      const writes: Promise<unknown>[] = [];
      if (held && held.pieces > count) writes.push(storage.delete(pieceKeys(held.pieces).slice(count)));
      writes.push(storage.put(entries));
      await Promise.all(writes);
      await this.settle(expiresAt, gone);
      return new Response(null, { status: 204 });
    }
    if (request.method === "DELETE") {
      if (held && time <= held.time) return plain("Conflict", 409);
      const last = Math.max(gone ?? 0, time);
      if (held) await this.drop(held);
      await storage.put("gone", last);
      await this.settle(null, last);
      return new Response(null, { status: held ? 204 : 404 });
    }
    return plain("Not found", 404);
  }

  async alarm(): Promise<void> {
    const now = Date.now();
    const held = (await this.ctx.storage.get<StoredSpace>("meta")) ?? null;
    const gone = (await this.ctx.storage.get<number>("gone")) ?? null;
    const live = held && held.expiresAt > now ? held : null;
    const remembered = gone !== null && spaceGoneUntil(gone) > now ? gone : null;
    if (!live && remembered === null) {
      await this.ctx.storage.deleteAlarm();
      await this.ctx.storage.deleteAll();
      return;
    }
    if (held && !live) await this.drop(held);
    if (gone !== null && remembered === null) await this.ctx.storage.delete("gone");
    await this.settle(live?.expiresAt ?? null, remembered);
  }

  /** Wakes when the copy ends or when the taken-back time may be forgotten, whichever is first. */
  private async settle(expiresAt: number | null, gone: number | null): Promise<void> {
    const times = [expiresAt, gone === null ? null : spaceGoneUntil(gone)].filter((time): time is number => time !== null);
    if (times.length) await this.ctx.storage.setAlarm(Math.min(...times));
  }

  private async drop(held: StoredSpace): Promise<void> {
    await this.ctx.storage.delete(["meta", ...pieceKeys(held.pieces)]);
  }
}

const pieceKeys = (count: number) => Array.from({ length: count }, (_unused, n) => "p:" + n);

/** One computer's copies, named by its relay key: how many it holds, how large they are together, and how often it puts one. */
export class SpaceOwner extends DurableObject<Env> {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const owner = request.headers.get(SPACE_OWNER_HEADER) ?? "";
    const body = (await request.json()) as { shareId: string; expiresAt?: number; size?: number };
    const state = (await this.ctx.storage.get<SpaceOwnerState>("state")) ?? null;
    if (url.pathname === "/admit") {
      const next = admitSpace(state, body.shareId, Number(body.expiresAt), Number(body.size) || 0, Date.now());
      if (!next) return plain("Too many requests", 429);
      // The relay's storage for all copies together has room for this, or the copy is not taken.
      if (!(await this.tell(owner, next)).ok) return plain("Insufficient storage", 507);
      await this.ctx.storage.put("state", next);
      await this.ctx.storage.setAlarm(Math.max(...Object.values(next.live).map((copy) => copy.until)));
      return new Response(null, { status: 204 });
    }
    if (url.pathname === "/forget" && state && Object.hasOwn(state.live, body.shareId)) {
      const { [body.shareId]: _gone, ...live } = state.live;
      const next = { ...state, live };
      await this.ctx.storage.put("state", next);
      await this.tell(owner, next);
    }
    return new Response(null, { status: 204 });
  }

  /** Tells the relay's one count of all copies what this computer holds now. */
  private tell(owner: string, state: SpaceOwnerState): Promise<Response> {
    const copies = Object.values(state.live);
    return this.env.SPACE_BUDGET.getByName("all").fetch(
      new Request("https://budget.internal/", { method: "POST", body: JSON.stringify({ owner, bytes: spaceBytes(state.live), until: Math.max(0, ...copies.map((copy) => copy.until)) }) }),
    );
  }

  /** Nothing is kept for a computer whose copies have all ended. */
  async alarm(): Promise<void> {
    const state = (await this.ctx.storage.get<SpaceOwnerState>("state")) ?? null;
    const ends = Object.values(state?.live ?? {}).map((copy) => copy.until).filter((time) => time > Date.now());
    if (ends.length) await this.ctx.storage.setAlarm(Math.max(...ends));
    else await this.ctx.storage.deleteAll();
  }
}

/**
 * How much all computers' copies take together: one object for the whole relay, asked only when a
 * copy is put or taken back, never when one is read. A computer's row says what it holds and until
 * when; a row is counted until then, so the count can only be too high, never too low.
 */
export class SpaceBudget extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS owners (owner TEXT PRIMARY KEY, bytes INTEGER NOT NULL, until INTEGER NOT NULL)");
  }

  async fetch(request: Request): Promise<Response> {
    const { owner, bytes, until } = (await request.json()) as { owner: string; bytes: number; until: number };
    if (typeof owner !== "string" || !owner || !Number.isSafeInteger(bytes) || !Number.isSafeInteger(until)) return plain("Bad request", 400);
    const sql = this.ctx.storage.sql;
    sql.exec("DELETE FROM owners WHERE until <= ?", Date.now());
    if (bytes <= 0) {
      sql.exec("DELETE FROM owners WHERE owner = ?", owner);
      return new Response(null, { status: 204 });
    }
    const others = Number(sql.exec("SELECT COALESCE(SUM(bytes), 0) AS total FROM owners WHERE owner != ?", owner).one().total);
    const before = Number(sql.exec("SELECT COALESCE(SUM(bytes), 0) AS total FROM owners WHERE owner = ?", owner).one().total);
    // A computer that holds less than before is always let through, also on a full relay.
    if (bytes > before && others + bytes > (Number(this.env.SPACE_BYTES_MAX) || MAX_SPACE_BYTES_ALL)) return plain("Insufficient storage", 507);
    sql.exec("INSERT INTO owners (owner, bytes, until) VALUES (?, ?, ?) ON CONFLICT (owner) DO UPDATE SET bytes = excluded.bytes, until = excluded.until", owner, bytes, until);
    return new Response(null, { status: 204 });
  }
}

/**
 * Stores GitHub App installation bindings (`installation_id` -> metadata + repos + bound rooms),
 * short-lived host repository subscriptions (`owner/repo` -> room), per-delivery claim locks (so
 * exactly one host in a team acts on a mention), one-time setup nonces, and recent delivery dedupe IDs.
 * Keeps no webhook payloads and no GitHub tokens.
 */
export class GitHubRouter extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS subs (repo TEXT NOT NULL, room TEXT NOT NULL, until INTEGER NOT NULL, PRIMARY KEY (repo, room))");
    ctx.storage.sql.exec("CREATE INDEX IF NOT EXISTS subs_room_idx ON subs (room)");
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS deliveries (delivery_id TEXT PRIMARY KEY, until INTEGER NOT NULL)");
    ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS installations (installation_id INTEGER PRIMARY KEY, account_login TEXT NOT NULL, account_type TEXT NOT NULL, installer_login TEXT NOT NULL, repo_selection TEXT NOT NULL, suspended INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL)",
    );
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS installation_repos (installation_id INTEGER NOT NULL, repo TEXT NOT NULL, PRIMARY KEY (installation_id, repo))");
    ctx.storage.sql.exec("CREATE INDEX IF NOT EXISTS inst_repos_repo_idx ON installation_repos (repo)");
    ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS room_installations (room TEXT NOT NULL, installation_id INTEGER NOT NULL, installer_login TEXT NOT NULL DEFAULT '', bound_at INTEGER NOT NULL, expires_at INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (room, installation_id))",
    );
    // Schema migration for pre-existing DO SQLite tables without installer_login / expires_at columns.
    const riCols = new Set(
      ctx.storage.sql.exec("PRAGMA table_info(room_installations)").toArray().map((r) => String(r.name)),
    );
    if (!riCols.has("installer_login")) {
      ctx.storage.sql.exec("ALTER TABLE room_installations ADD COLUMN installer_login TEXT NOT NULL DEFAULT ''");
    }
    if (!riCols.has("expires_at")) {
      ctx.storage.sql.exec("ALTER TABLE room_installations ADD COLUMN expires_at INTEGER NOT NULL DEFAULT 0");
    }
    ctx.storage.sql.exec("CREATE INDEX IF NOT EXISTS room_inst_id_idx ON room_installations (installation_id)");
    // Per-room verified repo access & permissions (captured from GET /user/installations/{id}/repositories for that room's binder).
    ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS room_installation_repos (room TEXT NOT NULL, installation_id INTEGER NOT NULL, repo TEXT NOT NULL, can_pull INTEGER NOT NULL DEFAULT 1, can_push INTEGER NOT NULL DEFAULT 0, can_admin INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (room, installation_id, repo))",
    );
    ctx.storage.sql.exec("CREATE INDEX IF NOT EXISTS room_inst_repos_lookup_idx ON room_installation_repos (room, repo)");
    // When the binder's access to the repo was last confirmed with GitHub. 0 (every row from before this
    // column) means never: such a row is checked again before its first token or delivery.
    const rirCols = new Set(
      ctx.storage.sql.exec("PRAGMA table_info(room_installation_repos)").toArray().map((r) => String(r.name)),
    );
    if (!rirCols.has("checked_at")) {
      ctx.storage.sql.exec("ALTER TABLE room_installation_repos ADD COLUMN checked_at INTEGER NOT NULL DEFAULT 0");
    }
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS setup_nonces (nonce TEXT PRIMARY KEY, until INTEGER NOT NULL)");
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS delivery_claims (delivery_id TEXT PRIMARY KEY, room TEXT NOT NULL, until INTEGER NOT NULL)");
  }

  private roomInstallations(room: string) {
    const sql = this.ctx.storage.sql;
    const rows = sql
      .exec(
        "SELECT i.installation_id, i.account_login, i.account_type, ri.installer_login AS room_installer_login, i.installer_login AS inst_installer_login, i.repo_selection, i.suspended, i.updated_at, ri.bound_at " +
          "FROM room_installations ri JOIN installations i ON i.installation_id = ri.installation_id " +
          "WHERE ri.room = ? AND i.suspended = 0 ORDER BY i.installation_id ASC",
        room,
      )
      .toArray();
    return rows.map((r) => {
      const id = Number(r.installation_id);
      const boundAt = Number(r.bound_at) || 0;
      // A binding lasts until GitHub says it ended (uninstall, suspension, repo or member removal). The old
      // `expires_at` column is no longer read: rows stored with a past expiry work again with no reinstall.
      const repoRows = sql
        .exec(
          "SELECT repo, can_pull, can_push, can_admin FROM room_installation_repos WHERE room = ? AND installation_id = ? AND can_pull != 0 ORDER BY repo ASC",
          room,
          id,
        )
        .toArray();
      const repoPermissions = repoRows.map((rr) => ({
        fullName: String(rr.repo),
        pull: Number(rr.can_pull) !== 0,
        push: Number(rr.can_push) !== 0,
        admin: Number(rr.can_admin) !== 0,
      }));
      const installerLogin = String(r.room_installer_login || r.inst_installer_login || "");
      return {
        installationId: id,
        accountLogin: String(r.account_login || ""),
        accountType: String(r.account_type || "User"),
        installerLogin,
        repositorySelection: String(r.repo_selection) === "all" ? "all" : "selected",
        repos: repoPermissions.map((rp) => rp.fullName),
        repoPermissions,
        suspended: Number(r.suspended) !== 0,
        updatedAt: Number(r.updated_at) || 0,
        boundAt,
      };
    });
  }

  /**
   * Resolves the active room binding for `(room, repoLower)` strictly from `room_installation_repos`
   * (never from `installation_repos` or `repo_selection = 'all'`). Returns `{ installationId, canWrite }` or `null`.
   */
  private roomBoundAccessForRepo(room: string, repoLower: string): { installationId: number; canWrite: boolean } | null {
    const sql = this.ctx.storage.sql;
    const rows = sql
      .exec(
        "SELECT ri.installation_id, rir.can_push, rir.can_admin " +
          "FROM room_installations ri " +
          "JOIN installations i ON i.installation_id = ri.installation_id " +
          "JOIN room_installation_repos rir ON rir.room = ri.room AND rir.installation_id = ri.installation_id AND rir.repo = ? " +
          "WHERE ri.room = ? AND i.suspended = 0 AND rir.can_pull != 0 " +
          "ORDER BY (CASE WHEN rir.can_push != 0 OR rir.can_admin != 0 THEN 0 ELSE 1 END), ri.installation_id ASC",
        repoLower,
        room,
      )
      .toArray();
    if (!rows.length) return null;
    const first = rows[0]!;
    return {
      installationId: Number(first.installation_id),
      canWrite: Number(first.can_push) !== 0 || Number(first.can_admin) !== 0,
    };
  }

  /** Removes a room's binding to one installation, and the installation itself once no room holds it. */
  private unbindRoomInstallation(room: string, installationId: number): void {
    const sql = this.ctx.storage.sql;
    sql.exec("DELETE FROM room_installation_repos WHERE room = ? AND installation_id = ?", room, installationId);
    sql.exec("DELETE FROM room_installations WHERE room = ? AND installation_id = ?", room, installationId);
    this.pruneRoomSubscriptions(room);
    const remaining = sql.exec("SELECT COUNT(*) AS n FROM room_installations WHERE installation_id = ?", installationId).one();
    if (Number(remaining.n) === 0) {
      sql.exec("DELETE FROM installation_repos WHERE installation_id = ?", installationId);
      sql.exec("DELETE FROM installations WHERE installation_id = ?", installationId);
    }
  }

  private pruneRoomSubscriptions(room: string): void {
    const sql = this.ctx.storage.sql;
    const subRows = sql.exec("SELECT repo FROM subs WHERE room = ?", room).toArray();
    for (const sr of subRows) {
      if (this.roomBoundAccessForRepo(room, String(sr.repo)) === null) {
        sql.exec("DELETE FROM subs WHERE room = ? AND repo = ?", room, String(sr.repo));
      }
    }
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const now = Date.now();
    const sql = this.ctx.storage.sql;

    if (url.pathname === "/consume-nonce" && request.method === "POST") {
      const body = (await request.json()) as { nonce?: string; until?: number };
      const nonce = typeof body.nonce === "string" ? body.nonce : "";
      const until = Number(body.until);
      if (!nonce || !Number.isSafeInteger(until)) return plain("Bad request", 400);
      sql.exec("DELETE FROM setup_nonces WHERE until <= ?", now);
      const exists = sql.exec("SELECT 1 AS hit FROM setup_nonces WHERE nonce = ?", nonce).toArray();
      if (exists.length > 0) return plain("Conflict", 409);
      sql.exec("INSERT INTO setup_nonces (nonce, until) VALUES (?, ?)", nonce, Math.max(until, now + GITHUB_NONCE_TTL_MS));
      const countRow = sql.exec("SELECT COUNT(*) AS n FROM setup_nonces").one();
      if (Number(countRow.n) > GITHUB_NONCE_MAX) {
        sql.exec(
          "DELETE FROM setup_nonces WHERE nonce IN (SELECT nonce FROM setup_nonces ORDER BY until ASC LIMIT ?)",
          Number(countRow.n) - GITHUB_NONCE_MAX,
        );
      }
      await this.armAlarm();
      return Response.json({ ok: true });
    }

    if (url.pathname === "/bind" && request.method === "POST") {
      const body = (await request.json()) as {
        room?: string;
        installation?: {
          installationId: number;
          accountLogin?: string;
          accountType?: string;
          installerLogin?: string;
          repositorySelection?: string;
          repos?: string[];
          repoPermissions?: Array<{ fullName?: string; full_name?: string; pull?: boolean; push?: boolean; admin?: boolean }>;
          suspended?: boolean;
          updatedAt?: number;
        };
      };
      const room = typeof body.room === "string" && ROOM_NAME.test(body.room) ? body.room : "";
      const inst = body.installation;
      const installationId = Number(inst?.installationId);
      if (!room || !Number.isSafeInteger(installationId) || installationId <= 0) return plain("Bad request", 400);
      const accountLogin = String(inst?.accountLogin || "");
      const accountType = String(inst?.accountType || "User");
      const installerLogin = String(inst?.installerLogin || accountLogin);
      const repoSelection = inst?.repositorySelection === "all" ? "all" : "selected";
      const suspended = inst?.suspended ? 1 : 0;
      const updatedAt = Number(inst?.updatedAt) || now;

      // Upsert installation-level metadata without ever wiping installation_repos from one user's narrower view.
      sql.exec(
        "INSERT INTO installations (installation_id, account_login, account_type, installer_login, repo_selection, suspended, updated_at) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?) " +
          "ON CONFLICT (installation_id) DO UPDATE SET account_login = excluded.account_login, account_type = excluded.account_type, " +
          "repo_selection = excluded.repo_selection, suspended = excluded.suspended, updated_at = excluded.updated_at",
        installationId,
        accountLogin,
        accountType,
        installerLogin,
        repoSelection,
        suspended,
        updatedAt,
      );

      // Compute this binding user's verified per-repo permissions (fail closed on write if permissions are missing).
      const normalizedPerms = Array.isArray(inst?.repoPermissions)
        ? normalizeRepoPermissions(inst!.repoPermissions)
        : normalizeRepoPermissions(
            (Array.isArray(inst?.repos) ? inst!.repos : []).map((r) => ({ fullName: r, pull: true, push: false, admin: false })),
          );

      // Store per-room binding metadata (installer login) and replace ONLY this room's repo set. OAuth just
      // confirmed the permissions, so `checked_at` is now. `expires_at` is kept only for old rows, never read.
      sql.exec(
        "INSERT OR REPLACE INTO room_installations (room, installation_id, installer_login, bound_at, expires_at) VALUES (?, ?, ?, ?, 0)",
        room,
        installationId,
        installerLogin,
        now,
      );
      sql.exec("DELETE FROM room_installation_repos WHERE room = ? AND installation_id = ?", room, installationId);
      for (const entry of normalizedPerms) {
        sql.exec(
          "INSERT OR REPLACE INTO room_installation_repos (room, installation_id, repo, can_pull, can_push, can_admin, checked_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
          room,
          installationId,
          entry.fullName,
          entry.pull ? 1 : 0,
          entry.push ? 1 : 0,
          entry.admin ? 1 : 0,
          now,
        );
        // Additively record in installation_repos for installation_repositories bookkeeping only (never delete others).
        sql.exec("INSERT OR IGNORE INTO installation_repos (installation_id, repo) VALUES (?, ?)", installationId, entry.fullName);
      }

      // Drop any existing subscriptions for this room that are no longer in this room's verified repo set.
      this.pruneRoomSubscriptions(room);
      await this.armAlarm();
      return Response.json({ ok: true });
    }

    if (url.pathname === "/unbind" && request.method === "POST") {
      const body = (await request.json()) as { room?: string; installationId?: number };
      const room = typeof body.room === "string" && ROOM_NAME.test(body.room) ? body.room : "";
      const installationId = Number(body.installationId);
      if (!room || !Number.isSafeInteger(installationId) || installationId <= 0) return plain("Bad request", 400);
      this.unbindRoomInstallation(room, installationId);
      return Response.json({ ok: true, installations: this.roomInstallations(room) });
    }

    // The bindings whose binder's access to `repo` is due to be checked again with GitHub: one room's
    // (before a token), or every room subscribed to the repo through `installationId` (before a delivery).
    if (url.pathname === "/access-due" && request.method === "POST") {
      const body = (await request.json()) as { room?: string; repo?: string; installationId?: number; maxAgeMs?: number };
      const repo = typeof body.repo === "string" ? body.repo.trim().toLowerCase() : "";
      const maxAgeMs = Number(body.maxAgeMs);
      if (!repo || !Number.isSafeInteger(maxAgeMs) || maxAgeMs < 0) return plain("Bad request", 400);
      const dueBefore = now - maxAgeMs;
      const select =
        "SELECT ri.room, ri.installation_id, COALESCE(NULLIF(ri.installer_login, ''), i.installer_login) AS login " +
        "FROM room_installations ri " +
        "JOIN installations i ON i.installation_id = ri.installation_id AND i.suspended = 0 " +
        "JOIN room_installation_repos rir ON rir.room = ri.room AND rir.installation_id = ri.installation_id AND rir.repo = ? ";
      let rows: Array<Record<string, unknown>> = [];
      if (typeof body.room === "string") {
        if (!ROOM_NAME.test(body.room)) return plain("Bad request", 400);
        rows = sql.exec(select + "WHERE ri.room = ? AND rir.checked_at <= ? LIMIT 20", repo, body.room, dueBefore).toArray();
      } else {
        const installationId = Number(body.installationId);
        if (!Number.isSafeInteger(installationId) || installationId <= 0) return plain("Bad request", 400);
        rows = sql
          .exec(
            select + "JOIN subs s ON s.room = ri.room AND s.repo = rir.repo AND s.until > ? WHERE ri.installation_id = ? AND rir.checked_at <= ? LIMIT 20",
            repo,
            now,
            installationId,
            dueBefore,
          )
          .toArray();
      }
      return Response.json({
        due: rows.map((r) => ({ room: String(r.room), installationId: Number(r.installation_id), login: String(r.login || "") })),
      });
    }

    // What GitHub says the binder may do on `repo` now. Never widens the room's repo set: a repo with no
    // read access leaves it, and a binding with no repo left is unbound.
    if (url.pathname === "/access-result" && request.method === "POST") {
      const body = (await request.json()) as { room?: string; installationId?: number; repo?: string; pull?: boolean; push?: boolean; admin?: boolean };
      const room = typeof body.room === "string" && ROOM_NAME.test(body.room) ? body.room : "";
      const installationId = Number(body.installationId);
      const repo = typeof body.repo === "string" ? body.repo.trim().toLowerCase() : "";
      if (!room || !repo || !Number.isSafeInteger(installationId) || installationId <= 0) return plain("Bad request", 400);
      const current = sql
        .exec("SELECT can_pull, can_push, can_admin FROM room_installation_repos WHERE room = ? AND installation_id = ? AND repo = ?", room, installationId, repo)
        .toArray()[0];
      if (!current) return Response.json({ changed: false });
      const admin = body.admin === true;
      const push = admin || body.push === true;
      const pull = push || body.pull === true;
      if (!pull) {
        sql.exec("DELETE FROM room_installation_repos WHERE room = ? AND installation_id = ? AND repo = ?", room, installationId, repo);
        const left = sql.exec("SELECT COUNT(*) AS n FROM room_installation_repos WHERE room = ? AND installation_id = ?", room, installationId).one();
        if (Number(left.n) === 0) this.unbindRoomInstallation(room, installationId);
        else this.pruneRoomSubscriptions(room);
        return Response.json({ changed: true, removed: true });
      }
      const changed =
        Number(current.can_push) !== 0 !== push || Number(current.can_admin) !== 0 !== admin || Number(current.can_pull) === 0;
      sql.exec(
        "UPDATE room_installation_repos SET can_pull = 1, can_push = ?, can_admin = ?, checked_at = ? WHERE room = ? AND installation_id = ? AND repo = ?",
        push ? 1 : 0,
        admin ? 1 : 0,
        now,
        room,
        installationId,
        repo,
      );
      return Response.json({ changed, removed: false });
    }

    if (url.pathname === "/room-installations" && request.method === "POST") {
      const body = (await request.json()) as { room?: string };
      const room = typeof body.room === "string" && ROOM_NAME.test(body.room) ? body.room : "";
      if (!room) return plain("Bad request", 400);
      return Response.json({ installations: this.roomInstallations(room) });
    }

    if (url.pathname === "/resolve-installation" && request.method === "POST") {
      const body = (await request.json()) as { room?: string; repo?: string };
      const room = typeof body.room === "string" && ROOM_NAME.test(body.room) ? body.room : "";
      const repo = typeof body.repo === "string" ? body.repo.trim().toLowerCase() : "";
      if (!room || !repo) return plain("Bad request", 400);
      const access = this.roomBoundAccessForRepo(room, repo);
      return Response.json({
        installationId: access?.installationId ?? null,
        canWrite: access?.canWrite ?? false,
      });
    }

    if (url.pathname === "/installation-event" && request.method === "POST") {
      const body = (await request.json()) as {
        deliveryId?: string;
        event?: string;
        action?: string;
        installationId?: number;
        accountLogin?: string;
        accountType?: string;
        repositorySelection?: string;
        repositories?: string[];
        repositoriesAdded?: string[];
        repositoriesRemoved?: string[];
      };
      const deliveryId = typeof body.deliveryId === "string" ? body.deliveryId : "";
      const event = typeof body.event === "string" ? body.event : "";
      const action = typeof body.action === "string" ? body.action : "";
      const installationId = Number(body.installationId);
      if (!deliveryId || !Number.isSafeInteger(installationId) || installationId <= 0) return plain("Bad request", 400);

      sql.exec("DELETE FROM deliveries WHERE until <= ?", now);
      const seen = sql.exec("SELECT 1 AS hit FROM deliveries WHERE delivery_id = ?", deliveryId).toArray();
      if (seen.length > 0) return Response.json({ duplicate: true, affectedRooms: [] });
      sql.exec("INSERT OR REPLACE INTO deliveries (delivery_id, until) VALUES (?, ?)", deliveryId, now + GITHUB_DELIVERY_DEDUPE_TTL_MS);

      const affectedRooms = sql
        .exec("SELECT room FROM room_installations WHERE installation_id = ?", installationId)
        .toArray()
        .map((r) => String(r.room));

      if (event === "installation") {
        if (action === "deleted" || action === "suspend") {
          sql.exec("DELETE FROM room_installation_repos WHERE installation_id = ?", installationId);
          sql.exec("DELETE FROM room_installations WHERE installation_id = ?", installationId);
          sql.exec("DELETE FROM installation_repos WHERE installation_id = ?", installationId);
          sql.exec("DELETE FROM installations WHERE installation_id = ?", installationId);
          for (const room of affectedRooms) {
            this.pruneRoomSubscriptions(room);
          }
        } else if (action === "unsuspend" || action === "created" || action === "new_permissions_accepted") {
          const existing = sql.exec("SELECT installation_id FROM installations WHERE installation_id = ?", installationId).toArray();
          if (existing.length > 0) {
            const sel = body.repositorySelection === "all" ? "all" : "selected";
            sql.exec(
              "UPDATE installations SET account_login = COALESCE(NULLIF(?, ''), account_login), account_type = COALESCE(NULLIF(?, ''), account_type), repo_selection = ?, suspended = 0, updated_at = ? WHERE installation_id = ?",
              String(body.accountLogin || ""),
              String(body.accountType || ""),
              sel,
              now,
              installationId,
            );
            // Bookkeeping only on installation_repos — never expand any room's verified repo set without fresh OAuth.
            if (Array.isArray(body.repositories) && body.repositories.length > 0) {
              sql.exec("DELETE FROM installation_repos WHERE installation_id = ?", installationId);
              for (const r of body.repositories) {
                sql.exec("INSERT OR IGNORE INTO installation_repos (installation_id, repo) VALUES (?, ?)", installationId, String(r).toLowerCase());
              }
            }
          }
        }
      } else if (event === "installation_repositories") {
        const existing = sql.exec("SELECT installation_id FROM installations WHERE installation_id = ?", installationId).toArray();
        if (existing.length > 0) {
          const sel = body.repositorySelection === "all" ? "all" : "selected";
          sql.exec("UPDATE installations SET repo_selection = ?, updated_at = ? WHERE installation_id = ?", sel, now, installationId);
          // Bookkeeping only: NEVER add newly added installation repos to existing rooms automatically.
          // Each room's user must re-verify through OAuth setup to prove access to the added repo.
          for (const r of Array.isArray(body.repositoriesAdded) ? body.repositoriesAdded : []) {
            sql.exec("INSERT OR IGNORE INTO installation_repos (installation_id, repo) VALUES (?, ?)", installationId, String(r).toLowerCase());
          }
          // Removal revokes access immediately across installation_repos and every bound room's repo set.
          for (const r of Array.isArray(body.repositoriesRemoved) ? body.repositoriesRemoved : []) {
            const lower = String(r).toLowerCase();
            sql.exec("DELETE FROM installation_repos WHERE installation_id = ? AND repo = ?", installationId, lower);
            sql.exec("DELETE FROM room_installation_repos WHERE installation_id = ? AND repo = ?", installationId, lower);
            for (const room of affectedRooms) {
              if (this.roomBoundAccessForRepo(room, lower) === null) {
                sql.exec("DELETE FROM subs WHERE room = ? AND repo = ?", room, lower);
              }
            }
          }
        }
      }

      await this.armAlarm();
      return Response.json({ duplicate: false, affectedRooms });
    }

    if (url.pathname === "/membership-event" && request.method === "POST") {
      const body = (await request.json()) as {
        deliveryId?: string;
        event?: string;
        action?: string;
        installationId?: number | null;
        accountLogin?: string;
        memberLogin?: string;
      };
      const deliveryId = typeof body.deliveryId === "string" ? body.deliveryId : "";
      const event = typeof body.event === "string" ? body.event : "";
      const action = typeof body.action === "string" ? body.action : "";
      const installationId =
        typeof body.installationId === "number" && Number.isSafeInteger(body.installationId) && body.installationId > 0
          ? body.installationId
          : null;
      const accountLogin = String(body.accountLogin || "").trim().toLowerCase();
      const memberLogin = String(body.memberLogin || "").trim().toLowerCase();
      if (!deliveryId) return plain("Bad request", 400);

      sql.exec("DELETE FROM deliveries WHERE until <= ?", now);
      const seen = sql.exec("SELECT 1 AS hit FROM deliveries WHERE delivery_id = ?", deliveryId).toArray();
      if (seen.length > 0) return Response.json({ duplicate: true, affectedRooms: [] });
      sql.exec("INSERT OR REPLACE INTO deliveries (delivery_id, until) VALUES (?, ?)", deliveryId, now + GITHUB_DELIVERY_DEDUPE_TTL_MS);

      const isRemoval =
        (event === "organization" && action === "member_removed") ||
        (event === "membership" && action === "removed");
      if (!isRemoval || !memberLogin) {
        await this.armAlarm();
        return Response.json({ duplicate: false, affectedRooms: [] });
      }

      // Unbind matching room bindings for the removed member (they set up again if they still have other access).
      const matchingRows = installationId !== null
        ? sql
            .exec(
              "SELECT ri.room, ri.installation_id FROM room_installations ri " +
                "WHERE ri.installation_id = ? AND LOWER(ri.installer_login) = ?",
              installationId,
              memberLogin,
            )
            .toArray()
        : accountLogin
          ? sql
              .exec(
                "SELECT ri.room, ri.installation_id FROM room_installations ri " +
                  "JOIN installations i ON i.installation_id = ri.installation_id " +
                  "WHERE LOWER(i.account_login) = ? AND LOWER(ri.installer_login) = ?",
                accountLogin,
                memberLogin,
              )
              .toArray()
          : [];

      const affectedSet = new Set<string>();
      for (const row of matchingRows) {
        const room = String(row.room);
        const instId = Number(row.installation_id);
        affectedSet.add(room);
        sql.exec("DELETE FROM room_installation_repos WHERE room = ? AND installation_id = ?", room, instId);
        sql.exec("DELETE FROM room_installations WHERE room = ? AND installation_id = ?", room, instId);
        this.pruneRoomSubscriptions(room);
      }

      await this.armAlarm();
      return Response.json({ duplicate: false, affectedRooms: [...affectedSet] });
    }

    if (url.pathname === "/claim" && request.method === "POST") {
      const body = (await request.json()) as { deliveryId?: string; room?: string };
      const deliveryId = typeof body.deliveryId === "string" ? body.deliveryId : "";
      const room = typeof body.room === "string" && ROOM_NAME.test(body.room) ? body.room : "";
      if (!deliveryId || !room) return plain("Bad request", 400);
      sql.exec("DELETE FROM delivery_claims WHERE until <= ?", now);
      const existing = sql.exec("SELECT room FROM delivery_claims WHERE delivery_id = ?", deliveryId).toArray();
      if (existing.length > 0) {
        return Response.json({ claimed: String(existing[0]!.room) === room });
      }
      sql.exec("INSERT INTO delivery_claims (delivery_id, room, until) VALUES (?, ?, ?)", deliveryId, room, now + GITHUB_CLAIM_TTL_MS);
      const countRow = sql.exec("SELECT COUNT(*) AS n FROM delivery_claims").one();
      if (Number(countRow.n) > GITHUB_CLAIM_MAX) {
        sql.exec(
          "DELETE FROM delivery_claims WHERE delivery_id IN (SELECT delivery_id FROM delivery_claims ORDER BY until ASC LIMIT ?)",
          Number(countRow.n) - GITHUB_CLAIM_MAX,
        );
      }
      await this.armAlarm();
      return Response.json({ claimed: true });
    }

    if (url.pathname === "/filter-bound-repos" && request.method === "POST") {
      const body = (await request.json()) as { room?: string; repos?: string[] };
      const room = typeof body.room === "string" && ROOM_NAME.test(body.room) ? body.room : "";
      const repos = Array.isArray(body.repos) ? body.repos.filter((r): r is string => typeof r === "string" && r.length > 0) : [];
      if (!room) return plain("Bad request", 400);
      const allowed: string[] = [];
      const denied: string[] = [];
      for (const repo of repos) {
        const lower = repo.toLowerCase();
        if (this.roomBoundAccessForRepo(room, lower) !== null) allowed.push(lower);
        else denied.push(lower);
      }
      allowed.sort();
      denied.sort();
      return Response.json({ allowed, denied });
    }

    if (url.pathname === "/subscribe" && request.method === "POST") {
      const body = (await request.json()) as { room?: string; repos?: string[]; expiresAt?: number };
      const room = typeof body.room === "string" && ROOM_NAME.test(body.room) ? body.room : "";
      const repos = Array.isArray(body.repos) ? body.repos.filter((r): r is string => typeof r === "string" && r.length > 0) : [];
      const expiresAt = Number(body.expiresAt);
      if (!room || !Number.isSafeInteger(expiresAt)) return plain("Bad request", 400);
      sql.exec("DELETE FROM subs WHERE room = ? OR until <= ?", room, now);
      if (expiresAt > now) {
        for (const repo of repos) {
          sql.exec("INSERT OR REPLACE INTO subs (repo, room, until) VALUES (?, ?, ?)", repo.toLowerCase(), room, expiresAt);
        }
      }
      await this.armAlarm();
      return Response.json({ ok: true, count: repos.length });
    }

    if (url.pathname === "/active" && request.method === "POST") {
      const body = (await request.json()) as { room?: string };
      const room = typeof body.room === "string" && ROOM_NAME.test(body.room) ? body.room : "";
      if (!room) return plain("Bad request", 400);
      sql.exec("DELETE FROM subs WHERE until <= ?", now);
      const rows = sql.exec("SELECT repo, until FROM subs WHERE room = ? AND until > ?", room, now).toArray();
      return Response.json({ repos: rows.map((r) => ({ repo: String(r.repo), until: Number(r.until) })) });
    }

    if (url.pathname === "/unsubscribe" && request.method === "POST") {
      const body = (await request.json()) as { room?: string };
      const room = typeof body.room === "string" && ROOM_NAME.test(body.room) ? body.room : "";
      if (!room) return plain("Bad request", 400);
      sql.exec("DELETE FROM subs WHERE room = ?", room);
      await this.armAlarm();
      return new Response(null, { status: 204 });
    }

    if (url.pathname === "/route" && request.method === "POST") {
      const body = (await request.json()) as { deliveryId?: string; repo?: string; installationId?: number | null; allowUnboundLegacy?: boolean };
      const deliveryId = typeof body.deliveryId === "string" ? body.deliveryId : "";
      const repo = typeof body.repo === "string" ? body.repo.toLowerCase() : "";
      const installationId = typeof body.installationId === "number" && Number.isSafeInteger(body.installationId) && body.installationId > 0
        ? body.installationId
        : null;
      const allowUnboundLegacy = body.allowUnboundLegacy === true;
      if (!deliveryId || !repo) return plain("Bad request", 400);

      sql.exec("DELETE FROM deliveries WHERE until <= ?", now);
      const seen = sql.exec("SELECT 1 AS hit FROM deliveries WHERE delivery_id = ?", deliveryId).toArray();
      if (seen.length > 0) {
        return Response.json({ duplicate: true, rooms: [] });
      }
      sql.exec("INSERT OR REPLACE INTO deliveries (delivery_id, until) VALUES (?, ?)", deliveryId, now + GITHUB_DELIVERY_DEDUPE_TTL_MS);
      const countRow = sql.exec("SELECT COUNT(*) AS n FROM deliveries").one();
      if (Number(countRow.n) > GITHUB_DELIVERY_DEDUPE_MAX) {
        sql.exec(
          "DELETE FROM deliveries WHERE delivery_id IN (SELECT delivery_id FROM deliveries ORDER BY until ASC LIMIT ?)",
          Number(countRow.n) - GITHUB_DELIVERY_DEDUPE_MAX,
        );
      }

      sql.exec("DELETE FROM subs WHERE until <= ?", now);
      let rows: Array<Record<string, unknown>> = [];
      if (installationId !== null) {
        // Strict per-room installation routing: ONLY rooms whose active binding for
        // `payload.installation.id` explicitly includes `repo` (from their own OAuth verification) AND subscribed.
        rows = sql
          .exec(
            "SELECT DISTINCT s.room FROM subs s " +
              "JOIN room_installations ri ON ri.room = s.room AND ri.installation_id = ? " +
              "JOIN installations i ON i.installation_id = ri.installation_id AND i.suspended = 0 " +
              "JOIN room_installation_repos rir ON rir.room = s.room AND rir.installation_id = ri.installation_id AND rir.repo = s.repo AND rir.can_pull != 0 " +
              "WHERE s.repo = ? AND s.until > ?",
            installationId,
            repo,
            now,
          )
          .toArray();
      }
      if (!rows.length && allowUnboundLegacy) {
        // Explicit opt-in legacy mode for self-hosted relays without GitHub App credentials.
        rows = sql.exec("SELECT DISTINCT room FROM subs WHERE repo = ? AND until > ?", repo, now).toArray();
      }
      const rooms = rows.map((r) => String(r.room));
      await this.armAlarm();
      return Response.json({ duplicate: false, rooms });
    }

    return plain("Not found", 404);
  }

  async alarm(): Promise<void> {
    const now = Date.now();
    this.ctx.storage.sql.exec("DELETE FROM subs WHERE until <= ?", now);
    this.ctx.storage.sql.exec("DELETE FROM deliveries WHERE until <= ?", now);
    this.ctx.storage.sql.exec("DELETE FROM setup_nonces WHERE until <= ?", now);
    this.ctx.storage.sql.exec("DELETE FROM delivery_claims WHERE until <= ?", now);
    await this.armAlarm();
  }

  private async armAlarm(): Promise<void> {
    const subMin = this.ctx.storage.sql.exec("SELECT MIN(until) AS t FROM subs").one().t;
    const delMin = this.ctx.storage.sql.exec("SELECT MIN(until) AS t FROM deliveries").one().t;
    const nonceMin = this.ctx.storage.sql.exec("SELECT MIN(until) AS t FROM setup_nonces").one().t;
    const claimMin = this.ctx.storage.sql.exec("SELECT MIN(until) AS t FROM delivery_claims").one().t;
    const times = [subMin, delMin, nonceMin, claimMin].filter((v): v is number => typeof v === "number" && Number.isFinite(v));
    if (times.length) await this.ctx.storage.setAlarm(Math.min(...times));
    else await this.ctx.storage.deleteAlarm();
  }
}

/**
 * What each socket carries through hibernation. A phone's `ids` is `[conn 8][from 8]`, the prefix
 * the computer sees, and `at` is when it opened (milliseconds), to find the oldest. `notified` is set
 * once the other side has been told this socket is gone.
 */
type HostAttachment = {
  kind: "host";
  version?: "v2" | "v3";
  group?: string;
  role?: "active" | "standby";
  openedAt?: number;
  lastBinaryAt?: number;
  lastAutoResponseAt?: number;
  sampledAt?: number;
  heartbeat?: "legacy" | "fast";
  notified: boolean;
  closing?: boolean;
};
type PhoneAttachment = { kind: "phone"; ids: Uint8Array; at: number; notified: boolean; closing?: boolean };
type Attachment = HostAttachment | PhoneAttachment;
type RecoveryState = { version: "v3"; group: string; until: number; phones?: string[] };
type SeatState = { version: "v3"; group: string };

/** Socket attachments survive hibernation. The bounded request queue can be lost on any wake. */
export class Room extends DurableObject<Env> {
  private readonly pending = new PendingRequests();
  private savedSeat?: SeatState | null;
  private savedRecovery?: RecoveryState | null;
  private savedRoomName?: string | null;
  private holdTimer?: ReturnType<typeof setTimeout>;
  private pumpTimer?: ReturnType<typeof setTimeout>;
  /** Backpressure, wedged peers and heavy-session throttling for this room's outbound frames (src/flow.ts). */
  private readonly flow = new RoomFlow<WebSocket>({
    buffered: (ws) => (typeof ws.bufferedAmount === "number" ? ws.bufferedAmount : 0),
    write: (ws, data) => (typeof data === "string" ? sendText(ws, data) : send(ws, data)),
    // Closed outside the send that found it, so a pump or a drain is never cut off halfway.
    wedged: (ws) => {
      setTimeout(() => void this.ctx.blockConcurrencyWhile(async () => {
        await this.end(ws, WEDGED_CLOSE, WEDGED_REASON);
        await this.scheduleAlarm();
      }), 0);
    },
  });

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Answered by the runtime without waking the object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    log("wake", { sockets: ctx.getWebSockets().length });
  }

  fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/github-deliver" && request.method === "POST") {
      return this.deliverGitHubFrame(request);
    }
    return this.ctx.blockConcurrencyWhile(() => this.upgrade(request));
  }

  private async deliverGitHubFrame(request: Request): Promise<Response> {
    const frameText = await request.text();
    const host = this.activeHost();
    if (!host) return new Response(null, { status: 204 });
    return this.sendText(host, frameText) ? new Response(null, { status: 202 }) : new Response(null, { status: 204 });
  }

  private async roomName(): Promise<string | null> {
    if (this.savedRoomName !== undefined) return this.savedRoomName;
    const stored = await this.ctx.storage.get<string>(ROOM_NAME_KEY);
    this.savedRoomName = typeof stored === "string" && ROOM_NAME.test(stored) ? stored : null;
    return this.savedRoomName;
  }

  private async upgrade(request: Request): Promise<Response> {
    const kind = request.headers.get(KIND_HEADER);
    const from = request.headers.get(FROM_HEADER) ?? "";
    const room = request.headers.get(ROOM_NAME_HEADER) ?? "";
    if (request.headers.get("Upgrade") !== "websocket" || !/^[0-9a-f]{16}$/.test(from)) {
      return plain("Bad request", 400);
    }
    if (ROOM_NAME.test(room) && (await this.roomName()) !== room) {
      await this.ctx.storage.put(ROOM_NAME_KEY, room);
      this.savedRoomName = room;
    }
    this.expirePending();
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];

    if (kind === "host") {
      const version = request.headers.get(HOST_VERSION_HEADER);
      const group = request.headers.get(HOST_GROUP_HEADER) ?? "";
      if (version !== "v2" && version !== "v3") return plain("Bad request", 400);
      if (version === "v3" && !new RegExp(`^[A-Za-z0-9_-]{${HOST_GROUP_LENGTH}}$`).test(group)) return plain("Bad request", 400);

      await this.cleanLegacyPending();
      const oldHosts = this.open("host");
      const oldSides = oldHosts.map((ws) => ws.deserializeAttachment() as Attachment | null);
      let recovery = await this.recovery();
      if (!oldHosts.length && !recovery) {
        const previous = await this.seatedV3();
        if (previous) recovery = await this.beginRecovery(previous.group);
      }
      const resume = version === "v3" && recovery?.group === group && recovery.until > Date.now();
      const sameGroup =
        version === "v3" &&
        oldHosts.length > 0 &&
        oldSides.every((side) => side?.kind === "host" && side.version === "v3" && side.group === group);
      let role: "active" | "standby" = "active";
      let replayPending = resume;
      if (!sameGroup) {
        // v2 keeps its historical one-seat behavior. A v3 group may replace v2 or a distinct v3
        // runtime, but sockets from one v3 group are active/standby peers and stay together.
        const replacingV3 = oldSides.some((side) => side?.kind === "host" && side.version === "v3");
        const staleRecovery = !!recovery && (version !== "v3" || recovery.group !== group || recovery.until <= Date.now());
        if (replacingV3 || staleRecovery) {
          // A new incarnation must not inherit opaque requests from the old one. Fail them before
          // closing the old seats; v3's normal disconnect path waits for the reconnect window.
          this.failPending(!(staleRecovery && !replacingV3 && oldHosts.length > 0));
        }
        for (const old of oldHosts) await this.end(old, 4000, "replaced");
      } else {
        // A reconnect from the same proven runtime is not a competing computer. With two existing
        // seats, retire only the stalest/oldest peer and make this newest proven socket active.
        const reseat = await this.reseatSameGroup(oldHosts, Date.now());
        role = reseat.role;
        replayPending ||= reseat.replay;
      }
      this.releaseHold();
      this.ctx.acceptWebSocket(server, ["host"]);
      server.serializeAttachment({
        kind: "host",
        version,
        ...(version === "v3" ? { group } : {}),
        role: version === "v3" ? role : "active",
        openedAt: Date.now(),
        notified: false,
      } satisfies Attachment);
      await this.setSeat(version === "v3" ? group : null);
      if (recovery) await this.clearRecovery();
      if (version === "v3") {
        if (replayPending) {
          for (const ids of recovery?.phones ?? []) {
            if (!this.open("c:" + ids.slice(0, 16)).length) this.send(server, prefixed(unhex(ids), Uint8Array.of(NOTICE_PHONE_CLOSED)));
          }
          this.drainPending(server, true);
        }
      } else {
        this.pending.clear();
      }
    } else if (kind === "phone") {
      // A new phone is never turned away. Its address's oldest socket makes room first, then the room's.
      const phones = this.open("phone")
        .map((ws) => ({ ws, side: ws.deserializeAttachment() as Attachment | null }))
        .filter((phone): phone is { ws: WebSocket; side: Extract<Attachment, { kind: "phone" }> } => phone.side?.kind === "phone")
        .sort((a, b) => a.side.at - b.side.at);
      const same = phones.filter((phone) => hex(phone.side.ids.subarray(8)) === from);
      const closed = new Set<WebSocket>();
      if (same.length >= MAX_PER_FROM) closed.add(same[0]!.ws);
      if (phones.length - closed.size >= MAX_PHONES) closed.add(phones.find((phone) => !closed.has(phone.ws))!.ws);
      for (const ws of closed) await this.end(ws, 4008, "replaced");

      const conn = crypto.getRandomValues(new Uint8Array(8));
      const ids = prefixed(conn, unhex(from));
      this.ctx.acceptWebSocket(server, ["phone", "c:" + hex(conn)]);
      server.serializeAttachment({ kind: "phone", ids, at: Date.now(), notified: false } satisfies Attachment);
      await this.reapStaleHosts(Date.now());
    } else {
      return plain("Bad request", 400);
    }
    await this.scheduleAlarm();
    log("open", { kind, phones: this.open("phone").length });
    const protocol = kind === "host" ? (request.headers.get(HOST_VERSION_HEADER) === "v3" ? HOST_PROTOCOL_V3 : HOST_PROTOCOL) : PHONE_PROTOCOL;
    return new Response(null, { status: 101, webSocket: client, headers: { "Sec-WebSocket-Protocol": protocol } });
  }

  webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): void | Promise<void> {
    this.expirePending();
    if (this.flow.busy) this.flow.pump(Date.now());
    if (ws.readyState !== OPEN) return;
    if (typeof message === "string") {
      // "ping" never gets here (auto-response). Only a host's signed github-subscribe JSON control message is handled.
      const side = ws.deserializeAttachment() as Attachment | null;
      if (side?.kind === "host" && !side.closing && message.length <= 64 * 1024 && message.startsWith("{")) {
        return this.handleHostControl(ws, message);
      }
      return;
    }
    const bytes = new Uint8Array(message);
    const side = ws.deserializeAttachment() as Attachment | null;
    if (message.byteLength > (side?.kind === "phone" ? MAX_PHONE_MESSAGE : MAX_MESSAGE)) return this.ctx.blockConcurrencyWhile(() => this.end(ws, 1009, "too big"));

    if (side?.kind === "phone") {
      if (side.closing) return;
      const now = Date.now();
      const hosts = this.open("host");
      if (hosts.some(host => (this.hostActivity(host)?.deadline ?? Infinity) <= now)) {
        return this.ctx.blockConcurrencyWhile(async () => {
          await this.reapStaleHosts(now);
          await this.forwardRequest(ws, side, bytes);
          await this.scheduleAlarm();
        });
      }
      if (!hosts.length) {
        return this.ctx.blockConcurrencyWhile(async () => {
          await this.holdOrRefuse(ws, side.ids, bytes);
          await this.scheduleAlarm();
        });
      }
      return this.forwardRequest(ws, side, bytes);
    } else if (side?.kind === "host") {
      if (side.closing) return;
      if (side.version === "v3") {
        ws.serializeAttachment({ ...side, lastBinaryAt: Date.now() } satisfies Attachment);
      }
      // [conn 8] + the answer. A short message, or a phone that is gone, is dropped.
      if (bytes.length < 9) return;
      const conn = hex(bytes.subarray(0, 8));
      const phone = this.open("c:" + conn)[0];
      if (side.version === "v3" && bytes.length >= 13 && bytes[8] === 0x02) {
        const hadPending = this.pending.length > 0;
        const phoneSide = phone?.deserializeAttachment() as PhoneAttachment | undefined;
        const accepted = this.pending.accept(conn, readU32(bytes, 9), phoneSide?.ids);
        this.send(ws, prefixed(unhex(accepted.ids), prefixed(Uint8Array.of(NOTICE_ANSWER_ACCEPTED), bytes.subarray(9, 13))));
        if (accepted.duplicate) return;
        // A view of the same bytes: the 8 are stripped without a copy.
        if (phone) this.send(phone, bytes.subarray(8), true);
        if (hadPending && !this.pending.length) return this.scheduleAlarm();
        return;
      }
      // A view of the same bytes: the 8 are stripped without a copy.
      if (phone) this.send(phone, bytes.subarray(8), true);
    }
  }

  private async handleHostControl(ws: WebSocket, message: string): Promise<void> {
    const room = await this.roomName();
    if (!room) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(message);
    } catch {
      this.sendText(ws, JSON.stringify({ type: "github-subscribed", ok: false, error: "bad_json" }));
      return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
    const rec = parsed as Record<string, unknown>;
    const msgType = typeof rec.type === "string" ? rec.type : "";
    const router = this.env.GITHUB_ROUTER.getByName("all");

    if (msgType === "github-token") {
      const checked = await verifyGitHubTokenRequest(rec, room);
      const requestId = typeof rec.requestId === "string" ? rec.requestId : "";
      if (!checked.ok) {
        this.sendText(ws, JSON.stringify({ type: "github-token-result", requestId, ok: false, error: checked.error }));
        return;
      }
      const app = agentAppOf(this.env);
      if (!app) {
        this.sendText(ws, JSON.stringify({ type: "github-token-result", requestId: checked.requestId, ok: false, error: "app_not_configured" }));
        return;
      }
      await recheckRepoAccess(this.env, checked.repo, { room });
      const resolveRes = await router.fetch(
        new Request("https://github-router.internal/resolve-installation", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ room, repo: checked.repo }),
        }),
      );
      if (!resolveRes.ok) {
        this.sendText(ws, JSON.stringify({ type: "github-token-result", requestId: checked.requestId, ok: false, error: "router_error" }));
        return;
      }
      const { installationId, canWrite } = (await resolveRes.json()) as { installationId?: number | null; canWrite?: boolean };
      if (!installationId) {
        this.sendText(ws, JSON.stringify({ type: "github-token-result", requestId: checked.requestId, ok: false, error: "not_bound" }));
        return;
      }
      const effectivePermissions = clampPermissionsForRepoAccess(checked.permissions, Boolean(canWrite));
      const minted = await mintSingleRepoInstallationToken(app, installationId, checked.repo, effectivePermissions, {
        apiBase: this.env.GITHUB_API_BASE || undefined,
      });
      if (!minted.ok) {
        log("github_token", { status: minted.status, error: minted.error });
        this.sendText(ws, JSON.stringify({ type: "github-token-result", requestId: checked.requestId, ok: false, error: minted.error }));
        // The mint says the installation is gone or suspended (a webhook may have been missed). Unbind it
        // everywhere only once GitHub confirms that for this app, so a wrong app id or key unbinds nothing.
        if (minted.error === "installation_gone" || minted.error === "installation_suspended") {
          const confirmed = await confirmInstallationEnded(app, installationId, { apiBase: this.env.GITHUB_API_BASE || undefined });
          if (confirmed === "gone" || confirmed === "suspended") {
            await revokeInstallation(this.env, installationId, confirmed === "gone" ? "deleted" : "suspend");
          }
        }
        return;
      }
      log("github_token", { status: 201 });
      this.sendText(
        ws,
        JSON.stringify({
          type: "github-token-result",
          requestId: checked.requestId,
          ok: true,
          repo: checked.repo,
          installationId,
          token: minted.token,
          expiresAt: minted.expiresAt,
          permissions: minted.permissions,
        }),
      );
      return;
    }

    if (msgType === "github-claim") {
      const checked = await verifyGitHubClaimRequest(rec, room);
      const requestId = typeof rec.requestId === "string" ? rec.requestId : "";
      if (!checked.ok) {
        this.sendText(ws, JSON.stringify({ type: "github-claim-result", requestId, ok: false, claimed: false, error: checked.error }));
        return;
      }
      const claimRes = await router.fetch(
        new Request("https://github-router.internal/claim", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ deliveryId: checked.deliveryId, room }),
        }),
      );
      if (!claimRes.ok) {
        this.sendText(ws, JSON.stringify({ type: "github-claim-result", requestId: checked.requestId, ok: false, claimed: false, error: "router_error" }));
        return;
      }
      const data = (await claimRes.json()) as { claimed?: boolean };
      this.sendText(ws, JSON.stringify({ type: "github-claim-result", requestId: checked.requestId, ok: true, claimed: data.claimed === true }));
      return;
    }

    if (msgType === "github-installations-list") {
      const checked = await verifyGitHubInstallationsListRequest(rec, room);
      const requestId = typeof rec.requestId === "string" ? rec.requestId : "";
      if (!checked.ok) {
        this.sendText(ws, JSON.stringify({ type: "github-installations-result", requestId, ok: false, error: checked.error }));
        return;
      }
      const listRes = await router.fetch(
        new Request("https://github-router.internal/room-installations", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ room }),
        }),
      );
      if (!listRes.ok) {
        this.sendText(ws, JSON.stringify({ type: "github-installations-result", requestId: checked.requestId, ok: false, error: "router_error" }));
        return;
      }
      const data = (await listRes.json()) as { installations?: unknown[] };
      const appSlug = agentAppOf(this.env)?.appSlug || this.env.GITHUB_AGENT_APP_SLUG || GITHUB_AGENT_SLUG_DEFAULT;
      this.sendText(
        ws,
        JSON.stringify({
          type: "github-installations-result",
          requestId: checked.requestId,
          ok: true,
          appSlug,
          installations: data.installations ?? [],
        }),
      );
      return;
    }

    if (msgType === "github-unbind") {
      const checked = await verifyGitHubUnbindRequest(rec, room);
      const requestId = typeof rec.requestId === "string" ? rec.requestId : "";
      if (!checked.ok) {
        this.sendText(ws, JSON.stringify({ type: "github-unbind-result", requestId, ok: false, error: checked.error }));
        return;
      }
      const unbindRes = await router.fetch(
        new Request("https://github-router.internal/unbind", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ room, installationId: checked.installationId }),
        }),
      );
      if (!unbindRes.ok) {
        this.sendText(ws, JSON.stringify({ type: "github-unbind-result", requestId: checked.requestId, ok: false, error: "router_error" }));
        return;
      }
      const data = (await unbindRes.json()) as { installations?: unknown[] };
      this.sendText(ws, JSON.stringify({ type: "github-unbind-result", requestId: checked.requestId, ok: true, installations: data.installations ?? [] }));
      return;
    }

    if (msgType !== "github-subscribe") return;

    const checked = await verifyGitHubSubscribe(message, room);
    if (!checked.ok) {
      this.sendText(ws, JSON.stringify({ type: "github-subscribed", ok: false, error: checked.error }));
      return;
    }

    // Always prefer the room's active Botkins Agent installation binding (`room_installation_repos`).
    const boundRes = await router.fetch(
      new Request("https://github-router.internal/filter-bound-repos", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ room, repos: checked.repos }),
      }),
    );
    if (!boundRes.ok) {
      this.sendText(ws, JSON.stringify({ type: "github-subscribed", ok: false, error: "router_error" }));
      return;
    }
    const boundData = (await boundRes.json()) as { allowed?: string[]; denied?: string[] };
    let allowed: string[] = Array.isArray(boundData.allowed) ? boundData.allowed : [];
    let denied: string[] = Array.isArray(boundData.denied) ? boundData.denied : [];

    // Fallback for unbound repos only when legacy user-token mode is explicitly enabled on this relay.
    // Public repos stay allowed with no token; private repos require a valid proof token (never logged/stored).
    if (denied.length > 0 && allowsLegacyUserTokenAuth(this.env)) {
      const cachedAllowed = new Set<string>();
      try {
        const activeRes = await router.fetch(
          new Request("https://github-router.internal/active", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ room }),
          }),
        );
        if (activeRes.ok) {
          const data = (await activeRes.json()) as { repos?: Array<{ repo: string; until: number }> };
          const now = Date.now();
          for (const entry of data.repos ?? []) {
            if (entry.until > now && entry.until >= checked.expiresAt) {
              cachedAllowed.add(entry.repo);
            }
          }
        }
      } catch {}
      const legacyResult = await authorizeSubscribedRepos(denied, checked.proofs, {
        cachedAllowed,
        apiBase: this.env.GITHUB_API_BASE || undefined,
      });
      allowed = [...allowed, ...legacyResult.allowed].sort();
      denied = legacyResult.denied;
    }

    const res = await router.fetch(
      new Request("https://github-router.internal/subscribe", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ room, repos: allowed, expiresAt: checked.expiresAt }),
      }),
    );
    if (res.ok) {
      this.sendText(
        ws,
        JSON.stringify({
          type: "github-subscribed",
          ok: true,
          count: allowed.length,
          allowed,
          denied,
          expiresAt: checked.expiresAt,
        }),
      );
    } else {
      this.sendText(ws, JSON.stringify({ type: "github-subscribed", ok: false, error: "router_error" }));
    }
  }

  private async clearGitHubSubscriptions(): Promise<void> {
    const room = await this.roomName();
    if (!room) return;
    await this.env.GITHUB_ROUTER.getByName("all").fetch(
      new Request("https://github-router.internal/unsubscribe", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ room }),
      }),
    ).catch(() => {});
  }

  private forwardRequest(ws: WebSocket, side: PhoneAttachment, bytes: Uint8Array): void | Promise<void> {
    const host = this.activeHost();
    if (!host) return this.holdOrRefuse(ws, side.ids, bytes);
    if ((host.deserializeAttachment() as HostAttachment).version !== "v3") {
      this.send(host, prefixed(side.ids, bytes), true);
      return;
    }
    if (bytes.length < 5 || bytes[0] !== REQUEST) return;
    const hadPending = this.pending.length > 0;
    const pending = this.pending.add(side.ids, bytes);
    if (pending) {
      this.drainPending(host);
      if (!hadPending) return this.scheduleAlarm();
    } else this.send(ws, prefixed(Uint8Array.of(NOTICE_OFFLINE), bytes.subarray(1, 5)));
  }

  private async holdOrRefuse(ws: WebSocket, ids: Uint8Array, bytes: Uint8Array): Promise<void> {
    if (bytes.length < 5 || bytes[0] !== REQUEST) return;
    // A phone frame can precede the last host's close handler.
    let recovery = await this.recovery();
    if (!recovery) {
      const seat = await this.seatedV3();
      if (seat) recovery = await this.beginRecovery(seat.group);
    }
    if (recovery && recovery.until > Date.now() && this.pending.add(ids, bytes)) {
      this.holdUntil(recovery.until);
    } else {
      this.send(ws, prefixed(Uint8Array.of(NOTICE_OFFLINE), bytes.subarray(1, 5)));
    }
  }

  webSocketClose(ws: WebSocket, code: number): Promise<void> {
    return this.ctx.blockConcurrencyWhile(() => this.closed(ws, code));
  }

  private async closed(ws: WebSocket, code: number): Promise<void> {
    this.expirePending();
    log("close", { kind: this.kindOf(ws), code });
    const side = ws.deserializeAttachment() as Attachment | null;
    await this.ended(ws);
    if (side?.kind === "host" && !side.closing && !side.notified) await this.hostEnded(side);
    await this.scheduleAlarm();
    this.resetFlowIfIdle();
    // Complete the handshake only if we did not already initiate a close. Repeating ws.close()
    // on a server-closed hibernated socket keeps the object from hibernating until TCP timeout.
    if (!side?.closing) {
      try {
        if (code >= 1000 && code < 5000 && ![1004, 1005, 1006, 1015].includes(code)) ws.close(code);
        else ws.close();
      } catch {
        // Already closed.
      }
    }
  }

  webSocketError(ws: WebSocket): Promise<void> {
    return this.ctx.blockConcurrencyWhile(() => this.errored(ws));
  }

  private async errored(ws: WebSocket): Promise<void> {
    this.expirePending();
    log("error", { kind: this.kindOf(ws) });
    const side = ws.deserializeAttachment() as Attachment | null;
    await this.ended(ws);
    if (side?.kind === "host" && !side.closing && !side.notified) await this.hostEnded(side);
    await this.scheduleAlarm();
    this.resetFlowIfIdle();
    if (!side?.closing) {
      try {
        ws.close();
      } catch {
        // Already closed.
      }
    }
  }

  /**
   * The room's sockets with a tag that are still open and not already closing from our side.
   * A server-closed socket whose peer never completes the close handshake can linger in
   * `getWebSockets` across hibernation with `readyState === OPEN`; checking `side.closing`
   * keeps it out of seat selection, reaping and alarms, and prevents duplicate `ws.close()` calls.
   */
  private open(tag: string): WebSocket[] {
    return this.ctx.getWebSockets(tag).filter((ws) => {
      if (ws.readyState !== OPEN) return false;
      const side = ws.deserializeAttachment() as Attachment | null;
      return !side?.closing;
    });
  }

  private kindOf(ws: WebSocket): string {
    return (ws.deserializeAttachment() as Attachment | null)?.kind ?? "unknown";
  }

  /** The role survives hibernation; old v2 attachments without one use a safe compatibility fallback. */
  private activeHost(): WebSocket | null {
    const hosts = this.open("host");
    return hosts.find((ws) => (ws.deserializeAttachment() as Attachment | null)?.kind === "host" && (ws.deserializeAttachment() as HostAttachment).role === "active") ?? hosts[0] ?? null;
  }

  /**
   * Reads activity without requiring a message event. Auto-replies are handled while the object is
   * hibernated; the timestamp is therefore the only liveness signal that survives a quiet object.
   * Binary host traffic is also retained in the attachment, so a busy host is never judged from an
   * older ping that happened before its last answer.
   */
  private hostActivity(ws: WebSocket): { side: HostAttachment; last: number; deadline: number } | null {
    const raw = ws.deserializeAttachment() as Attachment | null;
    if (raw?.kind !== "host" || raw.version !== "v3") return null;
    const now = Date.now();
    let side = raw;
    // Attachments written by v0.16.1 have no baseline. Seed it on the first wake so a deploy does
    // not compare an idle legacy socket with Unix epoch and immediately re-arm the same alarm.
    if (!side.openedAt || !Number.isSafeInteger(side.openedAt)) {
      side = { ...side, openedAt: now };
      ws.serializeAttachment(side satisfies Attachment);
    }
    let autoAt = 0;
    try {
      autoAt = this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? 0;
    } catch {
      // Older local workerd builds did not expose the timestamp accessor. Binary traffic and the
      // conservative legacy deadline still give those builds safe stale-seat behavior.
    }
    if (autoAt > 0 && (autoAt !== side.lastAutoResponseAt || (!side.heartbeat && side.sampledAt !== now))) {
      const interval = autoAt - (side.lastAutoResponseAt ?? 0);
      // Two nearby pongs prove a fast cadence. Widely spaced samples can miss intervening pings.
      const fast = side.lastAutoResponseAt && side.sampledAt && now - side.sampledAt <= V3_FAST_HEARTBEAT &&
        interval > 0 && interval <= V3_FAST_HEARTBEAT;
      side = { ...side, sampledAt: now, lastAutoResponseAt: autoAt, heartbeat: side.heartbeat ?? (fast ? "fast" : undefined) };
      ws.serializeAttachment(side satisfies Attachment);
    }
    const last = Math.max(side.openedAt ?? 0, side.lastBinaryAt ?? 0, side.lastAutoResponseAt ?? 0);
    const silence = side.heartbeat === "fast" ? V3_FAST_SILENCE : V3_LEGACY_SILENCE;
    return { side, last, deadline: last + silence };
  }

  /**
   * Same-group replacement is a repair of one runtime's two-seat transport, not a takeover. With
   * two seats, the newest proven socket is always active and the survivor is standby; the close
   * code is deliberately not 4000, which means a different computer took the room to 0.16.1.
   */
  private async reseatSameGroup(hosts: WebSocket[], now: number): Promise<{ role: "active" | "standby"; replay: boolean }> {
    const ordered = hosts
      .map((ws) => {
        const raw = ws.deserializeAttachment() as Attachment | null;
        const activity = this.hostActivity(ws);
        return { ws, side: activity?.side ?? raw, activity };
      })
      .filter((entry): entry is { ws: WebSocket; side: HostAttachment; activity: { side: HostAttachment; last: number; deadline: number } | null } => entry.side?.kind === "host" && entry.side.version === "v3");
    if (!ordered.length) return { role: "active", replay: true };

    const active = ordered.find((entry) => entry.side.role === "active") ?? ordered[0]!;
    const stale = ordered.filter((entry) => entry.activity && entry.activity.deadline <= now);
    const staleActive = stale.some((entry) => entry.ws === active.ws);
    if (ordered.length < MAX_V3_HOSTS && !staleActive) {
      // The first standby joins before either legacy 25-second ping has fired. That alone is not
      // evidence of a dead active, so do not churn a healthy-looking one during normal startup.
      return { role: "standby", replay: false };
    }
    // Two OPEN seats are a full re-seat, even when both recently answered a ping. A ping proves
    // only that the old transport was alive before this admission; the new proven socket must be
    // the active route. Evict down to one survivor (least recently heard first), demote that
    // survivor to standby, and replay the bounded opaque request index on the incoming active seat.
    const sorted = [...ordered].sort((a, b) => {
      const last = (entry: (typeof ordered)[number]) => entry.activity?.last ?? entry.side.openedAt ?? 0;
      const delta = last(a) - last(b);
      return delta || (a.side.openedAt ?? 0) - (b.side.openedAt ?? 0);
    });
    const evictCount = Math.max(1, sorted.length - (MAX_V3_HOSTS - 1));
    for (const victim of sorted.slice(0, evictCount)) {
      await this.end(victim.ws, V3_RESEAT_CLOSE, "replaced");
    }
    const survivor = sorted[evictCount];
    if (survivor) survivor.ws.serializeAttachment({ ...survivor.side, role: "standby" } satisfies Attachment);
    return { role: "active", replay: true };
  }

  alarm(): Promise<void> {
    return this.ctx.blockConcurrencyWhile(() => this.expire());
  }

  private async expire(): Promise<void> {
    const now = Date.now();
    this.expirePending();
    if (this.open("phone").length) await this.reapStaleHosts(now);
    const recovery = await this.recovery();
    if (recovery && this.activeHost()) {
      await this.clearRecovery();
    } else if (recovery && recovery.until <= now) {
      // The old runtime did not return. Fail both queued and in-flight phones once, then leave
      // subsequent requests to the normal immediate [0x03][id] path.
      await this.failRecovery();
    }
    await this.scheduleAlarm();
  }

  /** Check on phone activity and on a liveness alarm. */
  private async reapStaleHosts(now: number): Promise<void> {
    const hosts = this.open("host");
    const entries = hosts
      .map((ws) => {
        const raw = ws.deserializeAttachment() as Attachment | null;
        const activity = this.hostActivity(ws);
        return { ws, side: activity?.side ?? raw, activity };
      })
      .filter((entry): entry is { ws: WebSocket; side: HostAttachment; activity: { side: HostAttachment; last: number; deadline: number } | null } => entry.side?.kind === "host" && entry.side.version === "v3");
    const stale = entries.filter((entry) => entry.activity && entry.activity.deadline <= now);
    if (!stale.length) return;
    const active = entries.find((entry) => entry.side.role === "active") ?? entries[0];
    const staleActive = !!active && stale.some((entry) => entry.ws === active.ws);
    const victims = staleActive ? stale : stale.filter((entry) => entry.ws !== active?.ws);
    for (const victim of victims) await this.end(victim.ws, V3_RESEAT_CLOSE, "replaced");

    const survivors = entries.filter((entry) => !victims.some((victim) => victim.ws === entry.ws));
    if (staleActive && survivors.length) {
      const promoted = survivors[0]!;
      promoted.ws.serializeAttachment({ ...promoted.side, role: "active" } satisfies Attachment);
      for (const survivor of survivors.slice(1)) {
        survivor.ws.serializeAttachment({ ...survivor.side, role: "standby" } satisfies Attachment);
      }
      this.drainPending(promoted.ws, true);
    } else if (!survivors.length) {
      const group = stale[0]?.side.group;
      if (group) {
        const until = Math.max(...stale.map(entry => entry.activity!.deadline)) + V3_RECONNECT_WINDOW;
        if (until <= now) await this.failRecovery();
        else await this.beginRecovery(group, undefined, until);
      }
    }
  }

  private async recovery(): Promise<RecoveryState | null> {
    if (this.savedRecovery !== undefined) return this.savedRecovery;
    const stored = await this.ctx.storage.get<RecoveryState>(RECOVERY_KEY);
    this.savedRecovery = stored?.version === "v3" && BASE64URL_43.test(stored.group) && Number.isSafeInteger(stored.until) ? stored : null;
    return this.savedRecovery;
  }

  private async seatedV3(): Promise<SeatState | null> {
    if (this.savedSeat !== undefined) return this.savedSeat;
    const stored = await this.ctx.storage.get<SeatState>(SEAT_KEY);
    this.savedSeat = stored?.version === "v3" && BASE64URL_43.test(stored.group) ? stored : null;
    return this.savedSeat;
  }

  private async setSeat(group: string | null): Promise<void> {
    if (((await this.seatedV3())?.group ?? null) === group) return;
    const seat = group ? { version: "v3", group } satisfies SeatState : null;
    if (seat) await this.ctx.storage.put(SEAT_KEY, seat);
    else await this.ctx.storage.delete(SEAT_KEY);
    this.savedSeat = seat;
  }

  private async beginRecovery(group: string, leaving?: Uint8Array, until = Date.now() + V3_RECONNECT_WINDOW): Promise<RecoveryState | null> {
    if (this.open("host").length) return null;
    const current = await this.recovery();
    if (current?.group === group) {
      // A phone leaving can open the window before the host's own close: still keep what is in flight.
      this.holdUntil(current.until);
      return current;
    }
    const phones = this.open("phone").map(ws => hex((ws.deserializeAttachment() as PhoneAttachment).ids));
    if (leaving && !phones.includes(hex(leaving))) phones.push(hex(leaving));
    const recovery = { version: "v3", group, until, phones } satisfies RecoveryState;
    this.holdUntil(until);
    await this.ctx.storage.put(RECOVERY_KEY, recovery);
    this.savedRecovery = recovery;
    await this.scheduleAlarm();
    return recovery;
  }

  private async clearRecovery(): Promise<void> {
    this.releaseHold();
    await this.ctx.storage.delete(RECOVERY_KEY);
    this.savedRecovery = null;
  }

  private async hostEnded(side: HostAttachment): Promise<void> {
    const other = this.open("host");
    if (other.length) {
      if (side.version === "v3") {
        const currentActive = other.find((ws) => (ws.deserializeAttachment() as Attachment | null)?.kind === "host" && (ws.deserializeAttachment() as HostAttachment).role === "active");
        const standby = side.role === "active" || !currentActive ? other.find((ws) => {
          const candidate = ws.deserializeAttachment() as Attachment | null;
          return candidate?.kind === "host" && candidate.role !== "active";
        }) ?? other[0] : null;
        if (standby) {
          const candidate = standby.deserializeAttachment() as HostAttachment;
          standby.serializeAttachment({ ...candidate, role: "active" } satisfies Attachment);
          this.drainPending(standby, true);
        }
      }
      return;
    }
    if (side.version === "v3" && side.group && /^[A-Za-z0-9_-]{43}$/.test(side.group)) {
      await this.beginRecovery(side.group);
    } else {
      this.pending.clear(true);
    }
  }

  /** Ends a v3 reconnect window or an explicit cross-runtime takeover. */
  private async failRecovery(): Promise<void> {
    if (await this.recovery()) await this.clearRecovery();
    await this.setSeat(null);
    await this.clearGitHubSubscriptions();
    this.failPending();
  }

  private failPending(notify = true): void {
    this.pending.clear(true);
    if (notify) for (const phone of this.open("phone")) this.send(phone, Uint8Array.of(NOTICE_HOST_CLOSED));
  }

  private drainPending(host: WebSocket, replay = false): void {
    this.pending.drain(item => this.send(host, prefixed(unhex(item.ids), item.body), true), replay);
  }

  private expirePending(): void {
    this.pending.expire(Date.now(), item => {
      const phone = this.open("c:" + item.ids.slice(0, 16))[0];
      if (phone) this.send(phone, prefixed(Uint8Array.of(NOTICE_OFFLINE), u32Bytes(item.requestId)));
    });
    if (!this.pending.length) this.releaseHold();
  }

  private holdUntil(until: number): void {
    if (!this.pending.length || this.holdTimer !== undefined) return;
    // The durable alarm handles expiry, including after eviction. This timer only retains the
    // queue through the short gap and is cancelled when the host returns or the queue empties.
    this.holdTimer = setTimeout(() => { this.holdTimer = undefined; }, Math.max(0, until - Date.now()));
  }

  private releaseHold(): void {
    if (this.holdTimer !== undefined) clearTimeout(this.holdTimer);
    this.holdTimer = undefined;
  }

  private async cleanLegacyPending(): Promise<void> {
    // Old chunk keys can outlive their index. Bound the values read in each pass.
    if (await this.ctx.storage.get(PENDING_KEY) !== undefined) await this.ctx.storage.delete(PENDING_KEY);
    for (;;) {
      const keys = await this.ctx.storage.list({ prefix: PENDING_KEY + ":", limit: 32 });
      if (!keys.size) return;
      await this.ctx.storage.delete([...keys.keys()]);
    }
  }

  private async scheduleAlarm(): Promise<void> {
    const recovery = await this.recovery();
    let due = Math.min(recovery?.until ?? Infinity, this.pending.nextExpiry());
    const hasPending = this.pending.length > 0;
    const now = Date.now();
    for (const host of this.open("host")) {
      const activity = this.hostActivity(host);
      if (!activity) continue;
      // Only watch host liveness while a request is actually in flight (not for idle open phones).
      if (hasPending) due = Math.min(due, activity.deadline);
      const { openedAt, heartbeat } = activity.side;
      if (!heartbeat && openedAt) {
        // Four samples at fixed offsets from admission. Later events cannot extend the probe.
        const step = Math.floor((now - openedAt) / V3_HEARTBEAT_PROBE) + 1;
        if (step <= 4) due = Math.min(due, openedAt + step * V3_HEARTBEAT_PROBE);
      }
    }
    const current = await this.ctx.storage.getAlarm();
    if (Number.isFinite(due)) {
      if (current !== due) await this.ctx.storage.setAlarm(due);
    } else if (current !== null) await this.ctx.storage.deleteAlarm();
  }

  /** Tells the other side, once, that a socket is gone: the computer about a phone, every phone about the computer. */
  private async ended(ws: WebSocket): Promise<void> {
    this.flow.forget(ws);
    const side = ws.deserializeAttachment() as Attachment | null;
    if (!side || side.notified) return;
    ws.serializeAttachment({ ...side, notified: true } satisfies Attachment);
    if (side.kind === "phone") {
      this.pending.drop(side.ids);
      if (!this.pending.length) this.releaseHold();
      const host = this.activeHost();
      if (host) this.send(host, prefixed(side.ids, Uint8Array.of(NOTICE_PHONE_CLOSED)));
      else {
        const seat = await this.seatedV3();
        if (seat) await this.beginRecovery(seat.group, side.ids);
      }
    } else if (side.version !== "v3") {
      // What the phones still wait for will not be answered; they can try again at once. A v3
      // standby is already a usable seat, so its active peer disappearing is intentionally silent.
      for (const phone of this.open("phone")) if (phone !== ws) this.send(phone, Uint8Array.of(NOTICE_HOST_CLOSED));
      if (!this.open("host").length) await this.clearGitHubSubscriptions();
    }
  }

  /**
   * Every frame the room sends goes through the flow: in order, held while the peer is congested,
   * and throttled while the session is heavy. `metered` marks forwarded traffic (requests and
   * answers); the room's own notices keep their place in line but don't count toward the window.
   */
  private send(ws: WebSocket, data: Uint8Array, metered = false): boolean {
    if (ws.readyState !== OPEN) return false;
    const taken = this.flow.send(ws, data, Date.now(), metered);
    this.armPump();
    return taken;
  }

  private sendText(ws: WebSocket, data: string): boolean {
    if (ws.readyState !== OPEN) return false;
    const taken = this.flow.send(ws, data, Date.now(), false);
    this.armPump();
    return taken;
  }

  private armPump(): void {
    if (this.pumpTimer !== undefined) return;
    const now = Date.now();
    const next = this.flow.nextPump(now);
    if (next === null) return;
    this.pumpTimer = setTimeout(() => {
      this.pumpTimer = undefined;
      this.flow.pump(Date.now());
      this.armPump();
    }, Math.max(1, next - now));
  }

  /** A session is over when the room has no computer and no phone left: nothing of its flow is kept. */
  private resetFlowIfIdle(): void {
    if (this.open("host").length || this.open("phone").length) return;
    this.flow.reset();
    if (this.pumpTimer !== undefined) clearTimeout(this.pumpTimer);
    this.pumpTimer = undefined;
  }

  /** Closes a socket from this side. The reason is always one of our own fixed words. */
  private async end(ws: WebSocket, code: number, reason: string): Promise<void> {
    const side = ws.deserializeAttachment() as Attachment | null;
    if (side?.closing) return;
    log("drop", { kind: this.kindOf(ws), code, reason });
    const replacing = reason === "replaced";
    if (side) ws.serializeAttachment({ ...side, closing: true } satisfies Attachment);
    try {
      ws.close(code, reason);
    } catch {
      // Already closed.
    }
    await this.ended(ws);
    // A deliberate protocol close (for example, an oversized v3 host frame) still needs to
    // promote standby or arm the reconnect window. Replacement closes are handled by the new seat.
    if (side?.kind === "host" && !replacing) await this.hostEnded({ ...side, closing: true });
  }
}

function send(ws: WebSocket, data: Uint8Array): boolean {
  if (ws.readyState !== OPEN) return false;
  try {
    ws.send(data);
    return true;
  } catch {
    // The socket closed between the check and the send.
    return false;
  }
}

function sendText(ws: WebSocket, data: string): boolean {
  if (ws.readyState !== OPEN) return false;
  try {
    ws.send(data);
    return true;
  } catch {
    return false;
  }
}

/** One JSON line. Callers pass counts, kinds, codes and our own reasons, never names or contents. */
function log(event: string, fields: Record<string, string | number>): void {
  console.log(JSON.stringify({ event, ...fields }));
}
