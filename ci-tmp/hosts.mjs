// Two computers behind lines that can be cut or slowed. Throwaway.
import { mkdtempSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LinkHost } from "../mobile/link-host/index.mjs";
import { MockBackend } from "../mobile/link-host/mock-backend.mjs";
const say = (...x) => console.log("HOST", Date.now(), ...x);
const all = [];
for (const [i, name] of ["one", "two"].entries()) {
  const port = 48701 + i, door = 47701 + i;
  const host = new LinkHost({ backend: new MockBackend(), relay: false, port, dir: mkdtempSync(join(tmpdir(), name)) });
  host.voice.setKey("openai", "sk-" + "x".repeat(40));
  host.voice.set({ live: { provider: "openai" } });
  host.voice.live = async () => { say("CALL", name); return { id: "live-" + name, kind: "webrtc", sdp: "v=0" }; };
  await host.setEnabled(true);
  host.hosts = () => ["127.0.0.1:" + door];
  const one = { name, host, door, mode: "pass", ms: 0 };
  net.createServer((from) => {
    all.since ??= Date.now();
    const bad = Date.now() - all.since < one.ms;
    from.on("error", () => {});
    if (one.mode === "refuse" && bad) return from.destroy();
    if (one.mode === "hang" && bad) return;
    const to = net.connect(host.port, "127.0.0.1");
    to.on("error", () => from.destroy());
    const wait = one.mode === "slow" ? one.ms : 0;
    for (const [a, b] of [[from, to], [to, from]]) {
      a.on("data", (chunk) => setTimeout(() => b.writable && b.write(chunk), wait));
      a.on("close", () => setTimeout(() => b.destroy(), wait + 50));
    }
  }).listen(door, "127.0.0.1");
  all.push(one);
}
http.createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  if (url.pathname === "/codes") return res.end(JSON.stringify(all.map((one) => ({ hosts: ["127.0.0.1:" + one.door], code: one.host.startPairing().code }))));
  all.since = undefined;
  for (const one of all) one.mode = "pass";
  Object.assign(all[1], { mode: url.searchParams.get("mode"), ms: Number(url.searchParams.get("ms")) });
  res.end("ok");
}).listen(47799, "127.0.0.1", () => say("ready"));
