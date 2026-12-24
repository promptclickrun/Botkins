// The real `installTeamworkPeers` of the JavaScript host, as the other computer of the interop test (tests/interop.rs).
//
// It is a host of one owner like any other: keys, a Link store with a binding, an HTTP server that answers the hello and the
// profile POST, and handlers that write down what they were asked. The profile service is the stand-in the Rust test runs;
// this process asks it for the directory with its own token. Commands come as JSON lines on stdin, answers go out on stdout.
//
// node interop.mjs <profile service URL> <token> <profile id> <server id>
import http from "node:http";
import readline from "node:readline";
import { createHash } from "node:crypto";
import { installTeamworkPeers } from "../../../../desktop/desktop/teamwork-peers.mjs";
import { b64u, newKeyPair } from "../../../../desktop/desktop/link/crypto.mjs";

const [serviceUrl, token, profileId, serverId] = process.argv.slice(2);
const keys = newKeyPair();
const seen = [];
const link = { enabled: true, server: {}, store: { data: { serverId, keys, profiles: { owner: { profileId } } } } };
const profile = {
  localDisconnected: false,
  session: { profileId },
  token: () => token,
  profileApi: () => ({
    async home(bearer) {
      const response = await fetch(`${serviceUrl}/v1/home`, { method: "POST", headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" }, body: "{}" });
      const body = await response.json();
      if (!response.ok) throw Object.assign(new Error(body.error), { status: response.status });
      return body;
    },
  }),
};
const peerOf = ({ verify, ...peer }) => peer;
const answer = (kind) => async (peer, operation, payload) => {
  seen.push({ kind, peer: peerOf(peer), operation, payload });
  if (kind === "dispatch") await peer.verify();
  if (payload?.big) return { blob: "x".repeat(1_200_000) };
  if (payload?.fail) throw new Error("That did not work.");
  if (operation.endsWith("status")) return { status: "done", output: "all good" };
  return { answered: operation, by: kind, payload };
};
const workspace = {
  nodeHost: { receive: answer("node") },
  channels: { receiveRemoteTurn: answer("channel") },
  hostDispatch: { receive: answer("dispatch") },
};
installTeamworkPeers({ workspace, link }, profile);

const server = http.createServer((request, response) => {
  const chunks = [];
  request.on("data", (chunk) => chunks.push(chunk));
  request.on("end", async () => {
    const send = (status, body) => { response.writeHead(status, { "content-type": "application/json" }); response.end(JSON.stringify(body)); };
    if (request.method === "GET" && request.url === "/botkins/v1/hello") {
      return send(200, { botkins: 1, serverId, publicKey: b64u(keys.publicKey), name: "The JavaScript host", pairing: false, teamworkBoot: link.teamworkPeer.boot });
    }
    if (request.method === "POST" && request.url === "/botkins/v1/profile") {
      try { return send(200, await link.teamworkPeer.receive(JSON.parse(Buffer.concat(chunks).toString("utf8")))); } catch (error) {
        return send(error?.code === "TEAMWORK_OFFLINE" ? 503 : 403, { error: "teamwork_unavailable" });
      }
    }
    return send(404, {});
  });
});

const say = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
const pin = ({ profileId, source, target }) => createHash("sha256").update(JSON.stringify([profileId, source.serverId, source.serverKey, target.serverId, target.serverKey])).digest("hex");
const commands = {
  call: ({ server, operation, payload, pin }) => workspace.teamworkPeers.call(server, operation, payload, pin ?? undefined),
  hosts: ({ withPin }) => workspace.teamworkPeers.hosts(withPin),
  available: async () => workspace.teamworkPeers.available(),
  pin: async (args) => pin(args),
  seen: async () => seen.splice(0),
  revoke: async () => { link.store.data.profiles.owner.revoked = true; return true; },
  boot: async () => link.teamworkPeer.boot,
};

server.listen(0, "127.0.0.1", () => {
  say({ ready: { serverId, serverKey: b64u(keys.publicKey), addr: `127.0.0.1:${server.address().port}` } });
  readline.createInterface({ input: process.stdin }).on("line", async (line) => {
    const { id, cmd, ...args } = JSON.parse(line);
    if (cmd === "quit") process.exit(0);
    try { say({ id, value: await commands[cmd](args) ?? null }); } catch (error) { say({ id, error: String(error?.message ?? error), code: error?.code ?? null }); }
  });
});
