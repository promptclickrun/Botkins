// Runs the phone's own TypeScript (mobile/src/link) on many inputs and writes what it answers, so the
// Rust port can be held to it. Run from the repository root:
//   node rust/crates/bk-linkclient/tests/generate.mjs
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { register } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// TypeScript as the phone has it takes an option of Node.js, and imports that leave the file's ending out (hooks.mjs).
const OPTION = "--experimental-transform-types";
if (!process.execArgv.includes(OPTION)) process.exit(spawnSync(process.execPath, [OPTION, "--no-warnings", fileURLToPath(import.meta.url)], { stdio: "inherit" }).status ?? 1);
register(new URL("./hooks.mjs", import.meta.url));

const here = dirname(fileURLToPath(import.meta.url));
const link = (name) => import("../../../../mobile/src/link/" + name + ".ts");
const pairing = await link("pairing");
const relay = await link("relay");
const client = await link("client");
const crypto = await link("crypto");
const prRef = await link("pr-reference");

const room = "A".repeat(43);
const key = "k".repeat(43);
const hostInputs = [
  "192.168.1.20", " Foo.COM:8080 ", "http://host:99/x", "HTTPS://h", "host:0", "host:65536", "host:123456", "host:", "", " ", "a b", "ex ample.com",
  "h/ost", "host\nx", "[::1]", "::1", "host.com.", "-a", "http://", "ftp://x:7", "x:08", "1.2.3.4:0080", "ｈ.com", "münchen.de", "host:65535", "host:1",
  "http://user@host", "host/path with space", "a/b\nc/d", "  http://Example.com/  ", "host:80/x:y", "a:b:c", "1:2", "http://:80", "HOST", "x\u00a0y",
  `relay!${room}@relay.botkins.app`, `relay!${room}@127.0.0.1:8787`, `relay!${room}@[::1]:9`, `  relay!${room}@a.b  `, `relay!${room}@bad host`, "relay!short@x",
  `relay!${room}@a..b`, `relay!${room}@-a`, `relay!${room}@a-`, `relay!${room}@a:0`, `relay!${room}@a:99999`, `relay!${room}@`, `relay!${room}@[::1]x`, `relay!${room}@localhost`,
  `RELAY!${room}@x.y`, `relay!${room}@x.y\n`,
];
const hosts = hostInputs.map((input) => ({ input, port: 47610, out: pairing.normalizeHost(input) }));
hosts.push({ input: "myhost", port: 1234, out: pairing.normalizeHost("myhost", 1234) }, { input: "myhost:5", port: 1234, out: pairing.normalizeHost("myhost:5", 1234) });

const urlInputs = [
  `botkins://pair?v=1&s=server&k=${key}&c=ABCD2345EFGH&h=192.168.1.2%3A47630%2Chost%3A9&n=My+Computer`,
  `BOTKINS://PAIR/?v=1&k=${key}&c=abcd-2345-efgh&h=10.0.0.1`,
  `  botkins://pair?k=${key}&c=ABCD2345&h=a.b:7  `,
  `botkins://pair?v=2&k=${key}&c=ABCD2345&h=a.b`,
  `botkins://pair?v=&k=${key}&c=ABCD2345&h=a.b`,
  `botkins://pair?k=${key}&c=ABCD23&h=a.b`,
  `botkins://pair?k=short&c=ABCD2345&h=a.b`,
  `botkins://pair?k=${key}&c=ABCD2345`,
  `botkins://pair?k=${key}&c=ABCD2345&h=a b,c.d`,
  `botkins://pair?k=${key}&c=ABCD2345&h=a.b#frag&n=x`,
  `botkins://pair?k=${key}&c=ABCD2345&h=a.b&n=${"é".repeat(70)}`,
  `botkins://pair?k=${key}&c=ABCD2345&h=a.b&n=${"😀".repeat(40)}`,
  `botkins://pair?k=${key}&c=ABCD2345&h=a.b&s=`,
  `botkins://pair?k=${key}&c=ABCD2345&h=a.b&%ZZ=1&x=%E0%A4%A`,
  `botkins://pair?k=${key}&k=${"j".repeat(43)}&c=ABCD2345&h=a.b`,
  `botkins://pair?k=${key}&c=ABCD2345&h=a.b\nc`,
  `botkins://pair?`, `botkins://pair`, `botkins://pairs?k=${key}`, `http://pair?k=${key}`, "", "botkins://pair?&&&k=" + key + "&c=ABCD2345&h=a.b&",
  `botkins://pair?k=${key}&c=ß2345678&h=a.b`,
  `botkins://pair?k=${key}&c=ABCD2345&h=a.b,relay!${room}@r.example`,
  `botkins://pair?novalue&k=${key}&c=ABCD2345&h=a.b`,
];
const pairUrls = urlInputs.map((input) => ({ input, out: pairing.parsePairingUrl(input) }));

const codeInputs = ["abcd-efgh ij", "OIL0", "  a b-c ", "abcdefghij", "abcdefghijk", "ABCD", "ABCDE", "", "ab", "1234567", "😀😀😀", "éééé-éééé-éé", "a\u00a0b"];
const codes = codeInputs.map((input) => ({ input, normal: pairing.normalizeCode(input), format: pairing.formatCode(input) }));

const joinInputs = [
  `botkins://join?c=ABCDE-FGHIJ&k=${key}`, `botkins://join/?c=abcdefghij&k=${key}#x`, `botkins://join?k=${key}&c=short`, `botkins://join?c=ABCDEFGHIJ&k=x`,
  `https://botkins.app/join#c=ABCDEFGHIJ&k=${key}`, `https://botkins.app/join#c=ABCDEFGHIJ`, `https://botkins.app/join`, `https://botkins.app/join#`, `https://botkins.app/other#c=ABCDEFGHIJ&k=${key}`,
  `http://botkins.app/join#c=ABCDEFGHIJ&k=${key}`, `https://botkins.app/join?x=1#c=ABCDEFGHIJ&k=${key}`, `  https://botkins.app/join#c=ABCDE%20FGHIJ&k=${key}  `, `not a url`, "", `botkins://join?c=OIL0123456&k=${key}`,
  `botkins://join?k=${key}`, `https://botkins.app/join/#c=ABCDEFGHIJ&k=${key}`,
];
const joins = joinInputs.map((input) => ({ input, out: pairing.parseJoinUrl(input) }));

const relays = [
  `relay!${room}@relay.botkins.app`, `relay!${room}@localhost:8`, `relay!${room}@LOCALHOST`, `relay!${room}@127.0.0.1`, `relay!${room}@[::1]`, `relay!${room}@[::1]:7`, `relay!${room}@a`, `relay!${room}@a:1`, `relay!${room}@a:65535`,
  `relay!${room}@a:65536`, `relay!${room}@a.`, `relay!${room}@.a`, `relay!${room}@a_b`, `relay!${room}@a b`, `relay!${room}@a/b`, `relay!${room.slice(1)}@a`, `relay!${room}b@a`, `relay!${room}`, `relay!${room}@a\nb`, "", "relay!", `relay!${"é".repeat(43)}@a`,
  `relay!${room}@a:b`, `relay!${room}@[::1]:`, `relay!${room}@[::2]`, `relay!${room}@a-b.c-d:00080`,
].map((input) => ({ input, out: relay.parseRelayHost(input), is: relay.isRelayHost(input) }));
const made = [[room, "relay.botkins.app"], ["x", "y"]].map(([r, a]) => ({ room: r, authority: a, out: relay.makeRelayHost(r, a) }));

const priorities = [];
for (const route of ["hello", "rpc", "session", "pair"]) for (const bodyBytes of [0, 100, 32 * 1024, 32 * 1024 + 1, 5e6]) for (const hasOnPart of [false, true]) for (const priority of [undefined, "", "interactive", "STREAM", "screen", "Bulk", "other"]) {
  priorities.push({ route, bodyBytes, hasOnPart, priority: priority ?? null, out: relay.classifyRequestPriority({ route, bodyBytes, hasOnPart, ...(priority !== undefined && { priority }) }) });
}

const pressures = [];
for (const bufferedBytes of [undefined, -5, 63 * 1024, 64 * 1024, 256 * 1024, 512 * 1024]) for (const queuedBytes of [undefined, 1, 256 * 1024]) for (const rttMs of [undefined, null, 150, 151, 400, 700, NaN]) {
  const input = { ...(bufferedBytes !== undefined && { bufferedBytes }), ...(queuedBytes !== undefined && { queuedBytes }), ...(rttMs !== undefined && { rttMs }), queuedFrames: 2, bulkInFlight: queuedBytes === 1 ? 1 : 0 };
  pressures.push({ input: { bufferedBytes: bufferedBytes ?? null, queuedBytes: queuedBytes ?? null, rttMs: rttMs === undefined ? null : Number.isNaN(rttMs) ? "nan" : rttMs, queuedFrames: 2, bulkInFlight: input.bulkInFlight }, out: relay.computeRelayPressure(input) });
}
pressures.push({ input: {}, out: relay.computeRelayPressure() });

const bounds = [];
for (const route of ["direct", "relay", null]) for (const direction of ["upload", "download"]) bounds.push({ route, direction, out: relay.transferChunkBounds(route, direction) });
const chunks = [];
for (const route of ["direct", "relay"]) for (const direction of ["upload", "download"]) for (const current of [undefined, 1, 70000, 700000]) for (const rttMs of [undefined, 220, 221, 450, 900]) for (const pressure of [0, 0.2, 0.35, 0.65, NaN]) for (const cap of [undefined, 100000]) {
  chunks.push({ route, direction, current: current ?? null, rttMs: rttMs ?? null, pressure: Number.isNaN(pressure) ? "nan" : pressure, cap: cap ?? null,
    out: relay.nextTransferChunkBytes({ ...(current !== undefined && { current }), route, direction, ...(rttMs !== undefined && { rttMs }), pressure, ...(cap !== undefined && { cap }) }) });
}
const yields = [];
for (const route of ["direct", "relay"]) for (const rttMs of [0, 100, 449, 450, 500, 800, 2000]) for (const pressure of [0, 0.29, 0.3, 0.5, 1, 9, NaN]) yields.push({ route, rttMs, pressure: Number.isNaN(pressure) ? "nan" : pressure, out: relay.transferYieldMs({ route, rttMs, pressure }) });

const b64 = ["", "a", "ab", "abc", "abcd", "-_8", "+/8=", "AAAA====", "a=b", "é", "ab cd", "QUJD", "QUJDRA", "QUJDREU"].map((input) => {
  let out; try { out = Array.from(crypto.unb64u(input)); } catch (error) { out = { error: String(error.message) }; }
  return { input, out };
});
const encoded = [[], [0], [0xfb, 0xff], [1, 2, 3], [1, 2, 3, 4], [255, 255, 255, 255, 255]].map((bytes) => ({ bytes, out: crypto.b64u(new Uint8Array(bytes)) }));
const nonces = [0, 1, 255, 256, 2 ** 32 - 1, 2 ** 32, 2 ** 40 + 5, Number.MAX_SAFE_INTEGER].map((seq) => ({ seq, nonce: Array.from(crypto.seqNonce(seq)), push: Array.from(crypto.pushNonce(seq)), bytes: Array.from(crypto.seqBytes(seq)) }));
const cleaned = ["ab-cd 23", "ÀBC", "x_y", ""].map((input) => ({ input, out: crypto.cleanCode(input) }));
const sk = new Uint8Array(32).fill(0x11);
const serverKey = crypto.b64u(crypto.publicKeyOf(new Uint8Array(32).fill(0x22)));
const pushKey = (deviceId) => Array.from(client.pushKeyOf({ serverId: "s", serverKey, deviceId, secretKey: crypto.b64u(sk), hosts: [], name: "n" }));
const push = ["dev", "device-2", ""].map((deviceId) => ({ serverKey, secretKey: crypto.b64u(sk), deviceId, out: pushKey(deviceId) }));
const grants = [["s", "d", "view", "t"], ["s", "d", "control", "t\"x"]].map((a) => ({ args: a, out: client.grantMessage(...a) }));
const hk = [["secret", "salt", "info"], ["", "", "x"]].map(([s, salt, info]) => ({ secret: s, salt, info, out: Array.from(crypto.hkdf(crypto.utf8(s), crypto.utf8(salt), info)) }));
const pulls = [{ number: 12, title: "Fix [the] \\ thing", url: "https://github.com/a/b/pull/12" }, { number: 1, title: "plain", url: "https://github.com/a/b/pull/1" }].map((pull) => ({ pull, out: prRef.pullReference(pull) }));
const drafts = [
  "see [#12 Fix \\[the\\] \\\\ thing](https://github.com/a/b/pull/12) and [#1 plain](https://github.com/a/b/pull/1) again [#1 plain](https://github.com/a/b/pull/1)",
  "[#0 zero](https://github.com/a/b/pull/0)", "[#5 x](https://github.com/a-b/c.d/pull/5)", "[#5 x](https://example.com/a/b/pull/5)", "[5 x](https://github.com/a/b/pull/5)", "", "[#7 line\nbreak](https://github.com/a/b/pull/7)", "[#7 ](https://github.com/a/b/pull/7)", "[#8 é😀](HTTPS://GITHUB.COM/a/b/pull/8)",
].map((input) => ({ input, out: prRef.draftPulls(input) }));

const out = { hosts, pairUrls, codes, joins, relays, made, priorities, pressures, bounds, chunks, yields, b64, encoded, nonces, cleaned, push, grants, hk, pulls, drafts };
writeFileSync(join(here, "golden", "pure.json"), JSON.stringify(out));
console.log("pure.json", JSON.stringify(out).length, "bytes");
