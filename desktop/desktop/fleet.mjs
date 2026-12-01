// Settings › Computers: every computer this window reaches, and their updates, on one page.
// This computer is always first. A paired computer is asked over its link; one the window reaches
// as a team member is listed but never updated (updates are the owner's, desktop/link/team.mjs).

export const LOCAL_FLEET_ID = "local";

/**
 * The computers to show: this one, then each paired host (`RemoteHosts.list()` rows). A host with
 * no live connection (not in the unified view, or not the one in use) is "idle": it can't be asked.
 */
export function fleetHosts({ localName = "This computer", localVersion = null, localBots, localCanPair = true, hosts = [], bots = {} }) {
  const rows = [{ id: LOCAL_FLEET_ID, name: localName, local: true, state: "online", route: null, version: localVersion, canPair: localCanPair, ...(localBots !== undefined && { bots: localBots }) }];
  for (const host of hosts) {
    rows.push({
      id: host.id,
      name: host.name,
      local: false,
      ...(host.member && { member: true }),
      ...(host.team && { team: host.team }),
      included: host.included !== false,
      state: host.state ?? "idle",
      route: host.route ?? null,
      version: host.version ?? null,
      canPair: !host.member && host.state === "online" && Array.isArray(host.capabilities) && host.capabilities.includes("device-pairing-v1"),
      ...(bots[host.id] !== undefined && { bots: bots[host.id] }),
    });
  }
  return rows;
}

/** Whether a computer can be asked about its updates now. */
export const askable = (host) => host.local || (!host.member && host.state === "online");

/**
 * The computers Update all installs on: online, owned, with a newer release ready and able to
 * install it. This computer goes last, because installing restarts the window that asked.
 */
export function updateTargets(hosts, updates) {
  const ready = hosts.filter((host) => {
    const update = updates[host.id];
    return askable(host) && update?.status === "available" && update.canInstall === true;
  });
  return [...ready.filter((h) => !h.local), ...ready.filter((h) => h.local)];
}

/** One line for the top of the page: how many are online and how many updates are ready. */
export function fleetSummary(hosts, updates) {
  const online = hosts.filter((h) => h.state === "online").length;
  const ready = hosts.filter((h) => updates[h.id]?.status === "available").length;
  const installable = updateTargets(hosts, updates).length;
  return { total: hosts.length, online, ready, installable };
}

/** Runs `call` for each computer in turn and keeps each answer or error by id; one failure never stops the rest. */
export async function eachHost(hosts, call) {
  const out = {};
  await Promise.all(
    hosts.map(async (host) => {
      try {
        out[host.id] = { update: await call(host) };
      } catch (error) {
        out[host.id] = { error: String(error?.message ?? error) };
      }
    }),
  );
  return out;
}
