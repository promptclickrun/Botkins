// End-to-end and unit tests for optional peer-to-peer WebRTC Link transport ("peer-v1").
// Exercises real pure-JS `werift` RTCPeerConnection + RTCDataChannel across LinkClient and LinkHost
// over FakeRelay: authenticated encrypted signaling, E2E Link preservation, ICE/STUN/TURN policy,
// chunking, relay fallback, direct LAN preference, background cleanup, older hosts, and grant safety.
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { RTCPeerConnection as WeriftPeerConnection } from "werift";
import {
  DEFAULT_RELAY_URL,
  DEFAULT_STUN_URL,
  LinkHost,
  PEER_CAPABILITY,
  cleanIceServers as hostCleanIceServers,
  peerConfigFromEnv,
  resolveHostIceServers,
} from "../link-host/index.mjs";
import { ChunkAssembler as HostAssembler, encodeChunkFrames as hostEncodeChunks, PeerHost } from "../link-host/peer.mjs";
import { MockBackend } from "../link-host/mock-backend.mjs";
import { type FetchLike, LinkClient, pair } from "../src/link/client";
import { parsePairingUrl } from "../src/link/pairing";
import {
  ChunkAssembler,
  PeerClient,
  FRAME_PONG,
  type DataChannelLike,
  type LinkTransport,
  type PeerAdapter,
  type PeerConnectionLike,
  cleanIceServers,
  encodeChunkFrames,
  resolveClientIceServers,
} from "../src/link/peer";
import { isRelayHost, relayFetch } from "../src/link/relay";
import { adaptWebRTCModule } from "../src/state/peerNative";
import { FakeRelay } from "./fake-relay";

const phone = { name: "Peer phone", platform: "ios" };
const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));
const folders: string[] = [];
test("an idle peer probes only after inactivity and stops on close", async t => {
  t.mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"] });
  let receive!: (event: unknown) => void;
  let pings = 0;
  const channel: DataChannelLike = {
    readyState: "open",
    addEventListener(type, listener) { if (type === "message") receive = listener; },
    send() { pings++; },
    close() {},
  };
  const peer = await PeerClient.connect({
    relayHost: null,
    adapter: { createPeerConnection: () => ({
      iceGatheringState: "complete", addEventListener() {}, close() {},
      createDataChannel: () => channel,
      async createOffer() { return { type: "offer", sdp: "offer" }; },
      async setLocalDescription() {}, async setRemoteDescription() {}, async addIceCandidate() {},
    }) },
    signaling: {
      async config() { return { enabled: true, iceServers: [] }; },
      async offer() { return { peerId: "test", answer: { type: "answer", sdp: "reply" }, done: true }; },
      async candidate() { return { done: true }; }, async close() {},
    },
  });
  const tick = async (ms: number) => {
    t.mock.timers.tick(ms);
    await new Promise<void>(resolve => setImmediate(resolve));
  };
  const heard = () => receive({ data: encodeChunkFrames(1, new Uint8Array([FRAME_PONG, 0, 0, 0, 1]))[0] });
  await tick(16_000);
  assert.equal(pings, 0);
  heard();
  await tick(10_000);
  assert.equal(pings, 0, "a recent incoming message proves the connection is live");
  await tick(15_000);
  assert.equal(pings, 1);
  heard();
  peer.close("rest", false);
  await tick(60_000);
  assert.equal(pings, 1);
});
after(() => {
  for (const folder of folders) rmSync(folder, { recursive: true, force: true });
});

async function until(check: () => boolean, what: string, ms = 12_000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("Timed out waiting for " + what);
    await tick(15);
  }
}

/** Wraps real `werift` RTCPeerConnection as a LinkClient PeerAdapter, optionally snooping raw DataChannel wire bytes. */
function weriftAdapter(hooks?: {
  onConfig?: (config: { iceServers: unknown[]; iceTransportPolicy?: string }) => void;
  onWirePacket?: (direction: "out" | "in", bytes: Uint8Array) => void;
}): PeerAdapter {
  return {
    createPeerConnection(config): PeerConnectionLike {
      hooks?.onConfig?.(config);
      const pc = new WeriftPeerConnection({
        iceServers: config.iceServers as never,
        ...(config.iceTransportPolicy && { iceTransportPolicy: config.iceTransportPolicy }),
        iceUseDefaultStunServer: false,
      });
      return {
        get connectionState() { return pc.connectionState; },
        get iceConnectionState() { return pc.iceConnectionState; },
        get iceGatheringState() { return pc.iceGatheringState; },
        get localDescription() { return pc.localDescription; },
        createDataChannel(label, init): DataChannelLike {
          const dc = pc.createDataChannel(label, init);
          if (hooks?.onWirePacket) {
            dc.addEventListener("message", (event: { data?: unknown }) => {
              const raw = event?.data;
              const bytes = raw instanceof Uint8Array ? raw : raw instanceof ArrayBuffer ? new Uint8Array(raw) : null;
              if (bytes) hooks.onWirePacket!("in", bytes);
            });
          }
          return {
            get readyState() { return dc.readyState; },
            get bufferedAmount() { return dc.bufferedAmount; },
            get bufferedAmountLowThreshold() { return dc.bufferedAmountLowThreshold; },
            set bufferedAmountLowThreshold(value) { dc.bufferedAmountLowThreshold = value ?? 0; },
            get binaryType() { return dc.binaryType; },
            set binaryType(value) { if (value) dc.binaryType = value as never; },
            send(data) {
              const buf = data instanceof Uint8Array ? Buffer.from(data.buffer, data.byteOffset, data.byteLength) : Buffer.from(data);
              hooks?.onWirePacket?.("out", buf);
              dc.send(buf);
            },
            close() { dc.close(); },
            addEventListener(type, listener) { dc.addEventListener(type as never, listener as never); },
            removeEventListener(type, listener) { dc.removeEventListener?.(type as never, listener as never); },
          };
        },
        createOffer(options) { return pc.createOffer(options as never) as Promise<{ type?: string | null; sdp: string }>; },
        setLocalDescription(description) { return pc.setLocalDescription(description as never); },
        setRemoteDescription(description) { return pc.setRemoteDescription(description as never); },
        addIceCandidate(candidate) { return pc.addIceCandidate(candidate as never); },
        close() { return pc.close(); },
        addEventListener(type, listener) { pc.addEventListener(type as never, listener as never); },
        removeEventListener(type, listener) { pc.removeEventListener?.(type as never, listener as never); },
      };
    },
  };
}

async function setupHost(options: {
  relayUrl?: string;
  relayOwn?: boolean;
  headless?: boolean;
  peer?: Record<string, unknown> | false;
} = {}) {
  const relay = new FakeRelay();
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "botkins-peer-e2e-")));
  folders.push(dir);
  const backend = new MockBackend({ speed: 0.05 }) as any;
  if (options.headless) {
    backend.headless = true;
    backend.displayStatus = () => ({ available: true, kind: "xvfb" });
  }
  const link = new LinkHost({
    dir,
    backend,
    port: 0,
    extraHosts: ["127.0.0.1"],
    searchPath: [],
    relay: {
      url: options.relayUrl ?? "https://relay.test",
      ...(options.relayOwn && { own: true }),
      WebSocket: relay.WebSocket,
    },
    ...(options.peer !== undefined && { peer: options.peer }),
  });
  await link.setEnabled(true);
  link.setRelay({ enabled: true });
  await until(() => link.status().relay.connected, "host to reach relay");
  const net = { direct: false };
  const inner: FetchLike = (url, init) => (net.direct ? (fetch as unknown as FetchLike)(url, init) : Promise.reject(new TypeError("Network request failed")));
  const fetcher = relayFetch(inner, { WebSocket: relay.WebSocket as any, idleMs: 200 });
  return { relay, link, backend, net, fetcher };
}

test("ICE/STUN/TURN policy: no Cloudflare STUN when disabled, relay off, or custom host unless explicitly configured", () => {
  // Disabled peer -> never includes STUN/TURN.
  assert.deepEqual(
    resolveHostIceServers({ enabled: false, relayEnabled: true, relayUrl: DEFAULT_RELAY_URL }),
    { enabled: false, iceServers: [] },
  );

  // Default Botkins relay with peer enabled -> Cloudflare STUN.
  assert.deepEqual(
    resolveHostIceServers({ enabled: true, relayEnabled: true, relayUrl: DEFAULT_RELAY_URL }),
    { enabled: true, iceServers: [{ urls: [DEFAULT_STUN_URL] }] },
  );

  // Default Botkins relay with allowDefaultStun: false -> no Cloudflare STUN.
  assert.deepEqual(
    resolveHostIceServers({ enabled: true, allowDefaultStun: false, relayEnabled: true, relayUrl: DEFAULT_RELAY_URL }),
    { enabled: true, iceServers: [] },
  );

  // Relay disabled -> no Cloudflare STUN.
  assert.deepEqual(
    resolveHostIceServers({ enabled: true, relayEnabled: false, relayUrl: DEFAULT_RELAY_URL }),
    { enabled: true, iceServers: [] },
  );

  // Custom self-hosted relay -> NO Cloudflare STUN unless explicitly configured.
  assert.deepEqual(
    resolveHostIceServers({ enabled: true, relayEnabled: true, relayUrl: "https://relay.example.com" }),
    { enabled: true, iceServers: [] },
  );
  assert.deepEqual(
    resolveHostIceServers({ enabled: true, relayEnabled: true, relayUrl: "http://127.0.0.1:8787" }),
    { enabled: true, iceServers: [] },
  );

  // Explicit custom STUN + configured TURN on a custom host -> uses ONLY explicit servers.
  const host = new PeerHost({ fromEnv: false, iceServers: [{ urls: "turn:turn.example:3478", username: "test", credential: "private" }] });
  assert.deepEqual(host.config().iceServers, [], "host-only TURN credentials stay local");
  const custom = resolveHostIceServers({
    enabled: true,
    relayEnabled: true,
    relayUrl: "https://relay.example.com",
    iceServers: [
      { urls: "stun:stun.internal.example:3478" },
      { urls: ["turn:turn.internal.example:3478?transport=udp", "turns:turn.internal.example:5349?transport=tcp"], username: "alice", credential: "secret" },
    ],
    iceTransportPolicy: "relay",
  });
  assert.deepEqual(custom, {
    enabled: true,
    iceTransportPolicy: "relay",
    iceServers: [
      { urls: ["stun:stun.internal.example:3478"] },
      { urls: ["turn:turn.internal.example:3478?transport=udp", "turns:turn.internal.example:5349?transport=tcp"], username: "alice", credential: "secret" },
    ],
  });

  // Explicit empty array overrides default Cloudflare STUN even on default relay.
  assert.deepEqual(
    resolveHostIceServers({ enabled: true, relayEnabled: true, relayUrl: DEFAULT_RELAY_URL, iceServers: [] }),
    { enabled: true, iceServers: [] },
  );

  // Validation rejects non-STUN/TURN URLs and credentials on STUN-only entries.
  assert.throws(() => hostCleanIceServers([{ urls: "https://evil.example" }]), /stun:|turn:/i);
  assert.throws(() => hostCleanIceServers([{ urls: "stun:stun.example:3478", username: "u", credential: "p" }]), /TURN/i);
  assert.throws(() => cleanIceServers([{ urls: "stun:stun.example:99999" }]), /port/i);

  // Env parsing.
  assert.deepEqual(peerConfigFromEnv({ BOTKINS_PEER: "0" }), { enabled: false });
  assert.deepEqual(peerConfigFromEnv({ BOTKINS_PEER_DEFAULT_STUN: "false" }), { allowDefaultStun: false });
  assert.deepEqual(
    peerConfigFromEnv({
      BOTKINS_PEER_STUN: "stun:stun.corp.example:3478",
      BOTKINS_PEER_TURN: "turn:turn.corp.example:3478?transport=udp",
      BOTKINS_PEER_TURN_USER: "bot",
      BOTKINS_PEER_TURN_CREDENTIAL: "tok",
      BOTKINS_PEER_ICE_POLICY: "relay",
    }),
    {
      iceTransportPolicy: "relay",
      iceServers: [
        { urls: ["stun:stun.corp.example:3478"] },
        { urls: ["turn:turn.corp.example:3478?transport=udp"], username: "bot", credential: "tok" },
      ],
    },
  );

  // Client ICE policy mirrors host guarantees.
  assert.deepEqual(resolveClientIceServers({ enabled: false, relayHost: "relay.botkins.app" }), []);
  assert.deepEqual(resolveClientIceServers({ enabled: true, relayHost: "relay.example.com" }), []);
  assert.deepEqual(resolveClientIceServers({ enabled: true, relayHost: "relay.botkins.app", hostIceServers: [] }), []);
  assert.deepEqual(resolveClientIceServers({ enabled: true, relayHost: "relay.botkins.app" }), [{ urls: [DEFAULT_STUN_URL] }]);
  assert.deepEqual(resolveClientIceServers({ enabled: true, relayHost: "relay.botkins.app", allowDefaultStun: false }), []);
});

test("chunk framing splits >64 KiB payloads into <=16 KiB SCTP packets and interleaves safely", () => {
  const bigA = new Uint8Array(120 * 1024 + 17);
  for (let i = 0; i < bigA.length; i++) bigA[i] = (i * 31) & 0xff;
  const smallB = new Uint8Array([1, 2, 3, 4, 5]);

  const chunksA = encodeChunkFrames(1, bigA);
  const chunksB = encodeChunkFrames(2, smallB);
  assert.ok(chunksA.length === 8);
  assert.equal(chunksB.length, 1);
  for (const c of [...chunksA, ...chunksB]) assert.ok(c.byteLength <= 16 * 1024 + 10);

  // Interleave B in the middle of A across host and client assemblers.
  const hostAsm = new HostAssembler();
  const clientAsm = new ChunkAssembler();
  let gotA: Uint8Array | null = null;
  let gotB: Uint8Array | null = null;
  const interleaved = [...chunksA.slice(0, 3), chunksB[0], ...chunksA.slice(3)];
  for (const pkt of interleaved) {
    const out = hostAsm.push(pkt);
    if (out) {
      if (out.length === smallB.length) gotB = out;
      else gotA = out;
    }
  }
  assert.ok(gotB && Buffer.from(gotB).equals(Buffer.from(smallB)));
  assert.ok(gotA && Buffer.from(gotA).equals(Buffer.from(bigA)));

  // Host encoder -> client assembler round trip.
  let restored: Uint8Array | null = null;
  for (const pkt of hostEncodeChunks(9, bigA)) restored = clientAsm.push(pkt);
  assert.ok(restored && Buffer.from(restored).equals(Buffer.from(bigA)));

  // Malformed chunk header throws.
  assert.throws(() => clientAsm.push(new Uint8Array([0xff, 0, 0, 0, 1, 0, 0, 0, 1, 0, 42])));
});

test("live werift WebRTC DataChannel: upgrades over relay, preserves E2E encryption, streams follow push and large payloads", async () => {
  const { relay, link, backend, fetcher } = await setupHost({ relayUrl: "https://relay.test" });
  const paired = await pair(fetcher, parsePairingUrl(link.startPairing().url)!, phone);

  const clientIceConfigs: { iceServers: unknown[] }[] = [];
  const wireBytes: Uint8Array[] = [];
  const transports: (LinkTransport | null)[] = [];
  const parts: Record<string, any> = {};
  const client = new LinkClient(paired, {
    fetch: fetcher,
    probeMs: 60_000,
    peer: {
      adapter: weriftAdapter({
        onConfig: (cfg) => clientIceConfigs.push(cfg),
        onWirePacket: (_dir, bytes) => wireBytes.push(new Uint8Array(bytes)),
      }),
      gatherMs: 150,
      handshakeMs: 10_000,
      pingMs: 0,
    },
    onParts: (next) => void Object.assign(parts, next),
    onState() {},
    onTransport: (t) => void transports.push(t),
  });
  client.start();

  try {
    await until(() => !!parts.meta, "initial meta over relay");
    assert.ok(parts.meta.capabilities.includes(PEER_CAPABILITY), "host advertises peer-v1");
    await until(() => client.transport === "peer", "WebRTC DataChannel upgrade");

    // Route stays "relay" (peer is never treated as LAN), while transport is "peer".
    assert.equal(client.route, "relay");
    assert.equal(client.transport, "peer");
    assert.equal(link.status().peer.enabled, true);
    assert.equal(link.status().peer.active, 1);

    // Custom relay host received empty iceServers (NO Cloudflare STUN!).
    assert.equal(clientIceConfigs.length, 1);
    assert.deepEqual(clientIceConfigs[0].iceServers, []);

    // Wait briefly for relay link.follow to settle onto peer, then snapshot relay traffic count.
    await tick(100);
    const relayBefore = relay.passed.length;

    // RPC calls + large multi-chunk payload (> 64 KiB) travel purely over DataChannel with zero relay traffic.
    const models = await client.call<unknown[]>("models");
    assert.ok(Array.isArray(models) && models.length > 0);
    const largeSecret = "PEER_SECRET_PAYLOAD_" + "Z".repeat(70_000);
    const botCountBefore = parts.bots.length;
    await client.call("addBot", { name: "PeerBot", role: "P2P", instructions: largeSecret });
    await until(() => parts.bots.length === botCountBefore + 1, "live link.follow push over DataChannel");
    assert.ok(backend.state.bots.some((b: any) => b.name === "PeerBot" && b.instructions === largeSecret));

    // Zero additional relay packets crossed during the RPC and live follow push.
    assert.equal(relay.passed.length, relayBefore, "traffic moved off the relay onto the DataChannel");

    // E2E Link encryption preserved on the DataChannel wire: no plaintext secrets/methods appear.
    assert.ok(wireBytes.length > 6, "multiple DataChannel chunks crossed");
    const wireText = Buffer.concat(wireBytes.map((b) => Buffer.from(b))).toString("latin1");
    for (const secret of ["PeerBot", "PEER_SECRET_PAYLOAD_", "ZZZZZZZZ", "addBot", "link.follow"]) {
      assert.ok(!wireText.includes(secret), secret + " appeared in the clear on the DataChannel");
    }
    assert.ok(transports.includes("relay") && transports.includes("peer"));
    const concurrent = await Promise.all(Array.from({ length: 18 }, () => client.call("models")));
    assert.ok(concurrent.every(Array.isArray));
    assert.ok(relay.passed.length > relayBefore, "overflow used the existing relay");
    assert.equal(client.transport, "peer", "older commands kept their channel");
  } finally {
    client.stop();
    await link.stop();
  }
});

test("relay fallback on DataChannel drop, background rest() cleanup, and direct LAN preference", async () => {
  const { link, net, fetcher } = await setupHost({ relayUrl: "https://relay.test" });
  const paired = await pair(fetcher, parsePairingUrl(link.startPairing().url)!, phone);

  const states: string[] = [];
  const parts: Record<string, any> = {};
  const client = new LinkClient(paired, {
    fetch: fetcher,
    probeMs: 120,
    probeMaxMs: 240,
    peer: {
      adapter: weriftAdapter(),
      gatherMs: 120,
      handshakeMs: 10_000,
      retryMs: 60_000,
      pingMs: 0,
    },
    onParts: (next) => void Object.assign(parts, next),
    onState: (s) => void states.push(s),
  });
  client.start();

  try {
    await until(() => client.transport === "peer", "initial peer upgrade");

    // 1. Force-drop peer on host -> seamless fallback to relay without going offline.
    await link.peer.closeAll();
    await until(() => client.transport === "relay", "fallback to relay");
    assert.equal(client.route, "relay");
    assert.ok(!states.includes("offline"), "peer drop did not mark client offline");
    assert.ok(Array.isArray(await client.call("models")), "RPC continues over relay");

    // 2. Wake("retry") resets peer backoff -> re-upgrades to peer.
    client.wake("retry");
    await until(() => client.transport === "peer", "peer re-upgrade after retry");
    assert.equal(link.peer.activeCount, 1);

    // 3. Background cleanup: rest() immediately closes DataChannel and RTCPeerConnection on both ends.
    client.rest();
    await until(() => client.transport !== "peer" && link.peer.activeCount === 0, "peer teardown on rest()");
    assert.equal(link.peer.activeCount, 0);

    // 4. Foreground wake() re-establishes peer, then direct LAN returns -> direct LAN wins and closes peer!
    client.wake();
    await until(() => client.transport === "peer", "peer re-established after wake()");
    net.direct = true;
    await until(() => client.route === "direct" && client.transport === "direct", "switch back to direct LAN");
    await until(() => link.peer.activeCount === 0, "peer closed after returning to direct LAN");
  } finally {
    client.stop();
    await link.stop();
  }
});

test("direct LAN at startup never negotiates peer, and older hosts without peer-v1 stay on relay", async () => {
  // Case A: Direct LAN available at startup.
  const directEnv = await setupHost({ relayUrl: "https://relay.test" });
  directEnv.net.direct = true;
  const directPaired = await pair(directEnv.fetcher, parsePairingUrl(directEnv.link.startPairing().url)!, phone);
  let peerCreated = 0;
  const directClient = new LinkClient(directPaired, {
    fetch: directEnv.fetcher,
    peer: {
      adapter: weriftAdapter({ onConfig: () => { peerCreated++; } }),
      gatherMs: 100,
      pingMs: 0,
    },
    onParts() {},
    onState() {},
  });
  directClient.start();
  try {
    await until(() => directClient.state === "online", "direct LAN online");
    await tick(150);
    assert.equal(directClient.route, "direct");
    assert.equal(directClient.transport, "direct");
    assert.equal(peerCreated, 0, "direct LAN never negotiated peer");
    assert.equal(directEnv.link.peer.activeCount, 0);
  } finally {
    directClient.stop();
    await directEnv.link.stop();
  }

  // Case B: Older/disabled host without peer-v1 capability.
  const oldEnv = await setupHost({ relayUrl: "https://relay.test", peer: false });
  const oldPaired = await pair(oldEnv.fetcher, parsePairingUrl(oldEnv.link.startPairing().url)!, phone);
  let oldPeerCreated = 0;
  const oldParts: Record<string, any> = {};
  const oldClient = new LinkClient(oldPaired, {
    fetch: oldEnv.fetcher,
    probeMs: 60_000,
    peer: {
      adapter: weriftAdapter({ onConfig: () => { oldPeerCreated++; } }),
      gatherMs: 100,
      pingMs: 0,
    },
    onParts: (next) => void Object.assign(oldParts, next),
    onState() {},
  });
  oldClient.start();
  try {
    await until(() => !!oldParts.meta, "older host meta");
    assert.ok(!oldParts.meta.capabilities.includes(PEER_CAPABILITY), "disabled host omits peer-v1");
    await tick(150);
    assert.equal(oldClient.route, "relay");
    assert.equal(oldClient.transport, "relay");
    assert.equal(oldPeerCreated, 0, "client never attempted peer on host without peer-v1");
    assert.deepEqual(await oldClient.call("link.peer.config"), { enabled: false, iceServers: [], maxChunkBytes: 16384, protocol: 1 });
  } finally {
    oldClient.stop();
    await oldEnv.link.stop();
  }
});

test("security: peer is NEVER treated as LAN for screen grants, signaling is session-bound, and revocation closes peer", async () => {
  // Test both relayOwn: false and relayOwn: true: via="peer" is NEVER treated as LAN for grants!
  for (const relayOwn of [false, true]) {
    const { link, fetcher } = await setupHost({ relayUrl: "https://relay.test", headless: true, relayOwn });
    // Pair directly over HTTP so the device actually has a valid presenceKey (proving only `via` blocks the grant).
    const directFetcher = fetch as unknown as FetchLike;
    const { generateKeyPairSync } = await import("node:crypto");
    const { publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const presenceKey = publicKey.export({ type: "spki", format: "der" }).toString("base64url");
    const paired = await pair(directFetcher, parsePairingUrl(link.startPairing().url)!, { ...phone, presenceKey });

    // Connect over relay and upgrade to peer.
    const client = new LinkClient(paired, {
      fetch: fetcher,
      probeMs: 60_000,
      peer: { adapter: weriftAdapter(), gatherMs: 120, handshakeMs: 10_000, pingMs: 0 },
      onParts() {},
      onState() {},
    });
    client.start();

    try {
      await until(() => client.transport === "peer", "peer connected (relayOwn=" + relayOwn + ")");
      const [hostPeer] = [...link.peer.peers.values()];
      assert.ok(hostPeer?.open, "host holds open peer session");

      // Send a sealed link.screen.grant.begin directly through the host's via="peer" serve hook!
      const session = link.sessions.get(hostPeer.sessionId);
      assert.ok(session);
      await assert.rejects(
        () => link.dispatch(session, { m: "link.screen.grant.begin", a: ["view"] }, new Promise(() => {}), "peer", undefined, 999),
        /can't be changed through the relay/i,
        "via='peer' MUST be refused for screen grants (relayOwn=" + relayOwn + ")",
      );
      await assert.rejects(
        () => link.dispatch(session, { m: "link.screen.revoke", a: [] }, new Promise(() => {}), "peer", undefined, 1000),
        /can't be changed through the relay/i,
        "via='peer' MUST be refused for screen revoke (relayOwn=" + relayOwn + ")",
      );

      // Cross-device signaling isolation: a second paired device cannot touch device 1's peerId.
      const paired2 = await pair(fetcher, parsePairingUrl(link.startPairing().url)!, { name: "Other phone", platform: "ios" });
      const client2 = new LinkClient(paired2, { fetch: fetcher, peer: false, onParts() {}, onState() {} });
      try {
        await assert.rejects(
          () => client2.call("link.peer.candidate", { peerId: hostPeer.id, candidates: [] }),
          /no longer active/i,
        );
        await assert.rejects(
          () => client2.call("link.peer.close", { peerId: hostPeer.id }),
          /doesn't belong to this session/i,
        );
      } finally {
        client2.stop();
      }

      // Device revocation immediately tears down its active peer connection.
      link.removeDevice(paired.deviceId);
      await until(() => link.peer.activeCount === 0, "peer closed upon device revocation");
    } finally {
      client.stop();
      await link.stop();
    }
  }
});

test("react-native-webrtc native adapter bridges descriptions, candidates, and exact ArrayBuffer slices", async () => {
  assert.equal(adaptWebRTCModule(null), null);
  assert.equal(adaptWebRTCModule({} as any), null);

  const sent: ArrayBuffer[] = [];
  const calls: string[] = [];
  class FakeDesc {
    constructor(public init: { type: string; sdp: string }) {}
  }
  class FakeCand {
    constructor(public init: unknown) {}
  }
  class FakeDC {
    readyState = "open";
    bufferedAmount = 0;
    bufferedAmountLowThreshold = 0;
    binaryType = "arraybuffer";
    send(data: ArrayBuffer) { sent.push(data); }
    close() { calls.push("dc.close"); }
    addEventListener() {}
  }
  class FakePC {
    connectionState = "connected";
    iceConnectionState = "connected";
    iceGatheringState = "complete";
    localDescription = { type: "offer", sdp: "v=0\r\n" };
    constructor(public config: unknown) { calls.push("pc.new"); }
    createDataChannel(label: string) { calls.push("dc:" + label); return new FakeDC(); }
    async createOffer() { return { type: "offer", sdp: "v=0\r\n" }; }
    async setLocalDescription(d: unknown) { assert.ok(d instanceof FakeDesc); calls.push("setLocal"); }
    async setRemoteDescription(d: unknown) { assert.ok(d instanceof FakeDesc); calls.push("setRemote"); }
    async addIceCandidate(c: unknown) { assert.ok(c instanceof FakeCand); calls.push("addIce"); }
    close() { calls.push("pc.close"); }
    addEventListener() {}
  }

  const adapter = adaptWebRTCModule({
    RTCPeerConnection: FakePC as any,
    RTCSessionDescription: FakeDesc,
    RTCIceCandidate: FakeCand,
  });
  assert.ok(adapter);
  const pc = await adapter.createPeerConnection({ iceServers: [] });
  const dc = pc.createDataChannel("botkins-link", { ordered: true });
  await pc.setLocalDescription({ type: "offer", sdp: "v=0\r\n" });
  await pc.setRemoteDescription({ type: "answer", sdp: "v=0\r\n" });
  await pc.addIceCandidate({ candidate: "candidate:1 1 UDP 1 127.0.0.1 9 typ host" });

  // Subarray with non-zero byteOffset is sliced to exact ArrayBuffer length.
  const backing = new Uint8Array([9, 9, 1, 2, 3, 9, 9]);
  dc.send(backing.subarray(2, 5));
  assert.equal(sent.length, 1);
  assert.ok(sent[0] instanceof ArrayBuffer);
  assert.deepEqual([...new Uint8Array(sent[0])], [1, 2, 3]);
  dc.close();
  await pc.close();
  assert.deepEqual(calls, ["pc.new", "dc:botkins-link", "setLocal", "setRemote", "addIce", "dc.close", "pc.close"]);
});
