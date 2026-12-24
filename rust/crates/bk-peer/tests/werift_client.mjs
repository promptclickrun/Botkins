// A phone's side of a peer connection, on JavaScript's `werift` (the stack the JavaScript host and phone use), for
// the Rust test of the peer. It talks to the test over standard input and output, one JSON object a line. It uses the
// real chunk framing of `link/peer.mjs`, so the wire is checked against the original, not against a copy.
//
//   out: { event: "offer", offer, candidates } | { event: "open" } | { event: "answer", id, status, length, sha } |
//        { event: "part", id, length } | { event: "pong", id } | { event: "closed" } | { event: "error", message }
//   in:  { cmd: "answer", answer, candidates } | { cmd: "candidates", candidates } | { cmd: "call", id, session, push, body (hex) } |
//        { cmd: "big", id, session, bytes } | { cmd: "ping", id } | { cmd: "cancel", id } | { cmd: "close" } | { cmd: "bye" }
import { createHash } from "node:crypto";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const root = process.env.BOTKINS_ROOT;
const { RTCPeerConnection } = await import(pathToFileURL(join(root, "desktop", "node_modules", "werift", "lib", "index.mjs")).href);
const { ChunkAssembler, encodeChunkFrames } = await import(pathToFileURL(join(root, "desktop", "desktop", "link", "peer.mjs")).href);

const say = (message) => process.stdout.write(JSON.stringify(message) + "\n");
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");

const pc = new RTCPeerConnection({ iceServers: [], iceUseDefaultStunServer: false, iceAdditionalHostAddresses: ["127.0.0.1"], iceUseIpv6: false });
const channel = pc.createDataChannel("botkins-link");
const candidates = [];
let gathered = false;
pc.onIceCandidate.subscribe((candidate) => {
  if (candidate) candidates.push(candidate.toJSON());
  else gathered = true;
});
pc.iceGatheringStateChange.subscribe((state) => { if (state === "complete") gathered = true; });

const assembler = new ChunkAssembler();
let nextMsg = 0;
const sendFrame = (frame) => {
  for (const chunk of encodeChunkFrames(++nextMsg, frame)) channel.send(chunk);
};
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };

channel.stateChanged.subscribe((state) => {
  if (state === "open") say({ event: "open" });
  if (state === "closed") say({ event: "closed" });
});
channel.onMessage.subscribe((data) => {
  let frame;
  try {
    frame = assembler.push(Buffer.from(data));
  } catch (error) {
    say({ event: "error", message: String(error.message) });
    return;
  }
  if (!frame) return;
  if (frame[0] === 0x0a) return say({ event: "bye" });
  const id = frame.readUInt32BE(1);
  if (frame[0] === 0x02) say({ event: "answer", id, status: frame.readUInt16BE(5), length: frame.length - 7, sha: sha(frame.subarray(7)) });
  else if (frame[0] === 0x07) say({ event: "part", id, length: frame.length - 5, text: frame.length < 64 ? frame.subarray(5).toString("utf8") : undefined });
  else if (frame[0] === 0x09) say({ event: "pong", id });
});

const call = (id, session, push, body) => {
  const name = Buffer.from(session);
  sendFrame(Buffer.concat([Buffer.from([1]), u32(id), Buffer.from([push ? 1 : 0, name.length]), name, body]));
};

await pc.setLocalDescription(await pc.createOffer());
for (let waited = 0; !gathered && waited < 3000; waited += 20) await new Promise((resolve) => setTimeout(resolve, 20));
say({ event: "offer", offer: { type: "offer", sdp: pc.localDescription.sdp }, candidates });

for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line);
  try {
    if (message.cmd === "answer") {
      await pc.setRemoteDescription({ type: "answer", sdp: message.answer.sdp });
      for (const candidate of message.candidates ?? []) await pc.addIceCandidate(candidate).catch(() => {});
    } else if (message.cmd === "candidates") {
      for (const candidate of message.candidates ?? []) await pc.addIceCandidate(candidate).catch(() => {});
    } else if (message.cmd === "call") call(message.id, message.session, message.push, Buffer.from(message.body, "hex"));
    else if (message.cmd === "big") {
      const body = Buffer.alloc(message.bytes);
      for (let i = 0; i < body.length; i++) body[i] = (i * 31 + 7) & 0xff;
      say({ event: "sent", id: message.id, sha: sha(body) });
      call(message.id, message.session, false, body);
    } else if (message.cmd === "ping") sendFrame(Buffer.concat([Buffer.from([8]), u32(message.id)]));
    else if (message.cmd === "cancel") sendFrame(Buffer.concat([Buffer.from([3]), u32(message.id)]));
    else if (message.cmd === "bye") sendFrame(Buffer.from([0x0a]));
    else if (message.cmd === "close") {
      await pc.close();
      say({ event: "closed" });
      process.exit(0);
    }
  } catch (error) {
    say({ event: "error", message: String(error?.message ?? error) });
  }
}
