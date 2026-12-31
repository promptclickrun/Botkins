// Run with node --import tsx tests/attachment-bench.ts direct|relay RTT_MS MiB... (0 = a 3072x2400 PNG).
// A loopback sink, not a host performance test. Uses the phone's LinkClient, relay framing,
// and disk I/O. Only random fixtures, ephemeral keys and a synthetic established session.
import assert from "node:assert/strict";
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { appendFileSync, closeSync, mkdtempSync, openSync, read, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { promisify } from "node:util";
import { crc32, deflateSync } from "node:zlib";
import { Server as WebSocketServer } from "ws";
import { LinkClient } from "../src/link/client";
import { b64u, newKeyPair, seqNonce, setCipher } from "../src/link/crypto";
import { relayFetch } from "../src/link/relay";
import { phoneModule } from "./render-phone";

function png() {
  const word = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    return Buffer.concat([word(data.length), body, word(crc32(body))]);
  };
  const width = 3072, height = 2400, stride = width * 3 + 1;
  const pixels = randomBytes(stride * height);
  for (let i = 0; i < height; i++) pixels[i * stride] = 0;
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", Buffer.concat([word(width), word(height), Buffer.from([8, 2, 0, 0, 0])])),
    chunk("IDAT", deflateSync(pixels, { level: 0 })), chunk("IEND", Buffer.alloc(0))]);
}

const now = () => performance.now();
const hash = () => createHash("sha256");
const readAsync = promisify(read);
async function run(dir: string) {
  const [route, latency, ...sizes] = process.argv.slice(2);
  assert.ok(["direct", "relay"].includes(route) && +latency >= 0 && sizes.length);
  const files = sizes.map((size, i) => {
    const data = +size ? randomBytes(+size * 1024 ** 2) : png();
    const name = i + (+size ? ".bin" : ".png");
    const uri = join(dir, name);
    writeFileSync(uri, data);
    return { name, uri, size: data.length, digest: hash().update(data).digest("hex") };
  });

  const toHost = randomBytes(32), toPhone = randomBytes(32);
  let serialMs = 0, started = 0, readMs = 0, encodeMs = 0, sealMs = 0, sinkMs = 0, wireBytes = 0, open = 0, peak = 0;
  const calls: object[] = [];
  const received = new Map<string, { size: number; hash: ReturnType<typeof hash> }>();
  function seal(key: Uint8Array, nonce: Uint8Array, data: Uint8Array, aad: string) {
    const cipher = createCipheriv("chacha20-poly1305", key, nonce, { authTagLength: 16 });
    cipher.setAAD(Buffer.from(aad), { plaintextLength: data.length });
    return Buffer.concat([cipher.update(data), cipher.final(), cipher.getAuthTag()]);
  }
  function openText(key: Uint8Array, nonce: Uint8Array, data: Uint8Array, aad: string) {
    const cipher = createDecipheriv("chacha20-poly1305", key, nonce, { authTagLength: 16 });
    cipher.setAAD(Buffer.from(aad), { plaintextLength: data.length - 16 });
    cipher.setAuthTag(data.subarray(-16));
    return Buffer.concat([cipher.update(data.subarray(0, -16)), cipher.final()]).toString();
  }
  setCipher({ openText, open: () => assert.fail(), seal(...args) {
    const start = now();
    serialMs += start - started;
    const result = seal(...args);
    sealMs += now() - start;
    return result;
  } });
  async function answer(frame: Buffer) {
    wireBytes += frame.length;
    const start = now();
    const wire = route === "relay" ? frame.subarray(7 + frame[6]) : frame;
    const nonce = seqNonce(Number(wire.readBigUInt64BE()));
    const { m, a: [part] } = JSON.parse(openText(toHost, nonce, wire.subarray(8), "rpc:test"));
    assert.equal(m, "link.upload");
    const { name, data, last } = part;
    const file = received.get(name) ?? { size: 0, hash: hash() };
    assert.equal(part.offset ?? 0, file.size);
    const bytes = Buffer.from(data, "base64");
    file.hash.update(bytes);
    appendFileSync(join(dir, "out-" + name), bytes);
    file.size += bytes.length;
    received.set(name, file);
    const r = { name, size: file.size, id: name, acceptsOffset: true, ...(last && { path: "out-" + name }) };
    const reply = seal(toPhone, nonce, Buffer.from(JSON.stringify({ r })), "ok:test");
    sinkMs += now() - start;
    if (+latency) await wait(+latency);
    if (route === "direct") return reply;
    return Buffer.concat([Buffer.from([2]), frame.subarray(1, 5), Buffer.from([0, 200]), reply]);
  }

  const server = createServer(async (req, res) => {
    const body = [];
    for await (const part of req) body.push(part);
    res.end(await answer(Buffer.concat(body)));
  });
  const ws = new WebSocketServer({ server });
  ws.on("connection", socket => socket.on("message", async frame => socket.send(await answer(frame as Buffer))));
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  const addr = "127.0.0.1:" + server.address()!.port;
  const host = route === "relay" ? "relay!" + "a".repeat(43) + "@" + addr : addr;
  const send = relayFetch(fetch);
  const client = new LinkClient({ serverId: "test", deviceId: "test", name: "test", hosts: [host],
    serverKey: b64u(newKeyPair().publicKey), secretKey: b64u(newKeyPair().secretKey) },
    { fetch: send, onParts() {}, onState() {} });
  Object.assign(client, { transport: route, session: { id: "test", toHost, toPhone, host, seq: 0, directUploads: true, uploadOffsets: true } });
  const uploadFile = client.uploadFile.bind(client);
  client.uploadFile = source => uploadFile({ ...source, encode(bytes) {
    const start = now();
    const encoded = source.encode(bytes);
    encodeMs += now() - start;
    return encoded;
  } });
  const call = client.callWithSignal.bind(client);
  client.callWithSignal = async (method, signal, part) => {
    const start = now();
    started = start;
    const result = await call(method, signal, part);
    calls.push({ file: part.name, offset: part.offset ?? 0, ms: +(now() - start).toFixed(2) });
    return result;
  };
  const { upload } = phoneModule("../src/features/chat/uploads", {
    "expo-crypto": { randomUUID },
    "@/state/link": { attachmentLink: () => client, holdBackgroundLink: () => () => {} },
    "expo-file-system": { FileMode: {}, File: class {
      constructor(readonly uri: string) {}
      open() {
        const fd = openSync(this.uri, "r");
        peak = Math.max(peak, ++open);
        return { size: statSync(this.uri).size, close() { closeSync(fd); open--; }, async readBytes(n: number) {
          const start = now();
          const { buffer, bytesRead } = await readAsync(fd, new Uint8Array(n), 0, n, null);
          readMs += now() - start;
          return buffer.subarray(0, bytesRead);
        } };
      }
    } },
  });
  try {
    global.gc?.();
    const initial = process.memoryUsage().rss;
    const start = now();
    const fileMs = await Promise.all(files.map(async f => {
      const result = await upload(f.uri, f.name);
      assert.equal(result.size, f.size);
      assert.equal(received.get(f.name)?.hash.digest("hex"), f.digest);
      return Math.round(now() - start);
    }));
    const ms = now() - start;
    const bytes = files.reduce((sum, f) => sum + f.size, 0);
    assert.equal(open, 0);
    console.log(JSON.stringify({ route, latency, sizes: files.map(f => f.size), bytes, wireBytes, ms, MiBs: bytes * 1000 / ms / 2 ** 20,
      serialMs, peak, requests: calls.length, readMs, encodeMs, sealMs, sinkMs, initial, peakRSS: process.resourceUsage().maxRSS * 1024, fileMs, calls }));
  } finally {
    send.rest({ force: true });
    ws.close();
    server.close();
    setCipher(null);
  }
}
const dir = mkdtempSync(join(tmpdir(), "attachment-bench-"));
run(dir).finally(() => rmSync(dir, { recursive: true, force: true }));
