// A stand-in for the profile service, for hosts of one owner on this computer (BOTKINS_PROFILE_ORIGIN). Whoever signs in
// is at once the one person there is, and each host is listed at this computer's loopback address.
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";

const PROFILE = { id: "profile-1", name: "Test Person" };

export async function startProfileService() {
  const tokens = new Set();
  const hosts = new Map();
  const said = {
    "enroll/start": () => ({ id: randomBytes(24).toString("base64url"), code: "123456" }),
    "enroll/finish": () => {
      const token = randomBytes(32).toString("base64url");
      tokens.add(token);
      return { session: { token, profileId: PROFILE.id, name: PROFILE.name } };
    },
    home: () => ({ profile: PROFILE, hosts: [...hosts.values()], devices: [], pending: [] }),
    "hosts/put": ({ serverId, serverKey, name, hosts: at }) => {
      const port = at.map((one) => /:(\d+)$/.exec(one)?.[1]).find(Boolean);
      hosts.set(serverId, { serverId, serverKey, name, hosts: ["127.0.0.1:" + port] });
      return {};
    },
    "hosts/remove": ({ serverId }) => (hosts.delete(serverId), {}),
    "proofs/issue": ({ serverId }) => ({ ticket: PROFILE.id + "|" + serverId }),
    "proofs/redeem": ({ ticket }) => ({ profileId: ticket.split("|")[0], deviceId: "device-" + ticket.split("|")[1], name: PROFILE.name, statusKey: "status-" + ticket.split("|")[1] }),
    "devices/status": () => ({ active: true }),
  };
  const open = new Set(["enroll/start", "enroll/finish", "proofs/redeem", "devices/status"]);
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const path = request.url.replace(/^\/v1\//, "");
    const send = (status, value) => response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
    if (!said[path]) return send(404, { error: "unknown" });
    if (!open.has(path) && !tokens.has(request.headers.authorization?.replace("Bearer ", ""))) return send(401, { error: "Sign in again." });
    send(200, said[path](JSON.parse(body || "{}")));
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  return { origin: "http://127.0.0.1:" + server.address().port, hosts, close: () => (server.closeAllConnections(), new Promise((done) => server.close(done))) };
}
