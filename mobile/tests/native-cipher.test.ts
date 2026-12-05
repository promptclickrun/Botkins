// The phone seals and opens link messages in native code when its build has modules/botkins-cipher
// (CryptoKit on iPhone, javax.crypto on Android), and with @noble in JavaScript otherwise. Both must
// make the same bytes and refuse the same bad ones, or a phone can't talk to its computer.
//
// The native files the module wraps (LinkCipher.swift, LinkCipher.java) have no Expo types, so this
// test compiles them with the JDK and, on a Mac, swiftc, and runs them against @noble's output. A
// machine without a compiler skips that platform and says so.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { type Cipher, cipherName, jsCipher, open, openText, seal, setCipher, unbox, box } from "../src/link/crypto";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const MODULE = here("../modules/botkins-cipher/");
const FIXTURES = here("./fixtures/native-cipher/");
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");

type Case = { key: Buffer; nonce: Buffer; plain: Buffer; aad: string; sealed: Uint8Array };
// Every length around the cipher's 64-byte blocks and the tag's 16-byte ones, some large ones, and
// aad with multi-byte characters (the aad is UTF-8 on both sides).
function cases(): Case[] {
  const sizes = [...Array(131).keys(), 255, 256, 257, 1023, 4096, 65_537, 300_000];
  return sizes.map((size, index) => {
    const [key, nonce, plain] = [randomBytes(32), randomBytes(12), randomBytes(size)];
    const aad = ["", "pair:abc", "rpc:" + "s".repeat(index % 40), "ok:é✓", "push:s1:7:first"][index % 5];
    return { key, nonce, plain, aad, sealed: jsCipher.seal(key, nonce, plain, aad) };
  });
}

function hasTool(command: string, args: string[]) {
  return spawnSync(command, args, { stdio: "ignore" }).status === 0;
}

/** Runs a compiled harness over the cases and checks each line against @noble. */
function agree(name: string, run: (input: string) => string) {
  const all = cases();
  const input = all.map((c) => [hex(c.key), hex(c.nonce), hex(c.plain), hex(c.sealed), Buffer.from(c.aad).toString("hex")].join(" ")).join("\n") + "\n";
  const lines = run(input).trim().split("\n");
  assert.equal(lines.length, all.length, name + " answered every case");
  all.forEach((c, index) => {
    const [sealed, opened, wrongTag, wrongAad] = lines[index].split(" ");
    const at = name + " at " + c.plain.length + " bytes";
    assert.equal(sealed, hex(c.sealed), at + ": sealed the same bytes");
    assert.equal(opened, c.plain.length ? hex(c.plain) : "-", at + ": opened @noble's box");
    assert.equal(wrongTag, "refused", at + ": a flipped tag bit is refused");
    assert.equal(wrongAad, "refused", at + ": another aad is refused");
    // And @noble opens what the native side sealed.
    assert.equal(hex(jsCipher.open(c.key, c.nonce, Buffer.from(sealed, "hex"), c.aad)), hex(c.plain), at + ": @noble opens it");
  });
}

const javaReady = hasTool("javac", ["-version"]) && hasTool("java", ["-version"]);
test("Android's LinkCipher.java seals and opens byte for byte as @noble does", { skip: !javaReady && "no JDK on this machine" }, () => {
  const out = mkdtempSync(join(tmpdir(), "botkins-cipher-java-"));
  try {
    execFileSync("javac", ["-d", out, join(MODULE, "android/src/main/java/app/botkins/cipher/LinkCipher.java"), join(FIXTURES, "Harness.java")]);
    agree("LinkCipher.java", (input) => execFileSync("java", ["-cp", out, "Harness"], { input, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }));
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

const swiftReady = process.platform === "darwin" && hasTool("swiftc", ["--version"]);
test("iPhone's LinkCipher.swift (CryptoKit) seals and opens byte for byte as @noble does", { skip: !swiftReady && "needs swiftc on a Mac" }, () => {
  const out = mkdtempSync(join(tmpdir(), "botkins-cipher-swift-"));
  try {
    const binary = join(out, "harness");
    execFileSync("swiftc", ["-O", "-o", binary, join(MODULE, "ios/LinkCipher.swift"), join(FIXTURES, "main.swift")]);
    agree("LinkCipher.swift", (input) => execFileSync(binary, { input, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }));
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

// A stand-in for the native module, built on Node's own ChaCha20-Poly1305: it shares no code with
// @noble, the way CryptoKit and javax.crypto don't.
const nodeCipher: Cipher = {
  seal(key, nonce, plaintext, aad) {
    const cipher = createCipheriv("chacha20-poly1305", key, nonce, { authTagLength: 16 });
    cipher.setAAD(Buffer.from(aad));
    return new Uint8Array(Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]));
  },
  open(key, nonce, sealed, aad) {
    if (sealed.length < 16) throw new Error("Too short");
    const decipher = createDecipheriv("chacha20-poly1305", key, nonce, { authTagLength: 16 });
    decipher.setAAD(Buffer.from(aad));
    decipher.setAuthTag(sealed.subarray(sealed.length - 16));
    return new Uint8Array(Buffer.concat([decipher.update(sealed.subarray(0, sealed.length - 16)), decipher.final()]));
  },
  openText(key, nonce, sealed, aad) {
    return Buffer.from(this.open(key, nonce, sealed, aad)).toString("utf8");
  },
};

test("the cipher is chosen once: seal, open, openText and unbox go through it, and @noble is the fallback", () => {
  assert.equal(cipherName(), "js", "@noble when nothing was handed in (tests, the desktop's copy, an older build)");
  const used: string[] = [];
  const counted: Cipher = {
    seal: (...args) => (used.push("seal"), nodeCipher.seal(...args)),
    open: (...args) => (used.push("open"), nodeCipher.open(...args)),
    openText: (...args) => (used.push("openText"), nodeCipher.openText(...args)),
  };
  setCipher(counted);
  try {
    assert.equal(cipherName(), "native");
    const [key, nonce] = [randomBytes(32), randomBytes(12)];
    const text = JSON.stringify({ r: "héllo ✓ 🐟", n: [1, 2, 3] });
    const sealed = seal(key, nonce, Buffer.from(text), "ok:s1");
    assert.equal(hex(sealed), hex(jsCipher.seal(key, nonce, Buffer.from(text), "ok:s1")));
    assert.equal(openText(key, nonce, sealed, "ok:s1"), text);
    assert.equal(Buffer.from(open(key, nonce, sealed, "ok:s1")).toString("utf8"), text);
    assert.deepEqual(unbox(key, box(key, { a: "é" }, "pair:x"), "pair:x"), { a: "é" });
    assert.deepEqual(used, ["seal", "openText", "open", "seal", "openText"]);
    // A bad tag throws through the native path too, the way @noble's does.
    const bad = Uint8Array.from(sealed);
    bad[bad.length - 1] ^= 1;
    assert.throws(() => openText(key, nonce, bad, "ok:s1"));
    assert.throws(() => jsCipher.openText(key, nonce, bad, "ok:s1"));
  } finally {
    setCipher(null);
  }
  assert.equal(cipherName(), "js");
});

test("jsCipher.openText decodes UTF-8 the way Node does, multi-byte and astral characters included", () => {
  const [key, nonce] = [randomBytes(32), randomBytes(12)];
  const text = "plain ascii, é, ✓, 中文, 🐟🧪, \u2028 and a \"quote\"".repeat(50);
  assert.equal(jsCipher.openText(key, nonce, jsCipher.seal(key, nonce, Buffer.from(text), ""), ""), text);
});

test("with a native cipher in place, the phone and the computer's end still open each other's messages", async () => {
  const host = await import("../link-host/crypto.mjs");
  setCipher(nodeCipher);
  try {
    for (const { key, nonce, plain, aad } of cases().filter((_, index) => index % 7 === 0)) {
      const fromHost = host.seal(key, nonce, plain, aad);
      assert.equal(hex(open(key, nonce, fromHost, aad)), hex(plain));
      assert.equal(hex(host.open(key, nonce, seal(key, nonce, plain, aad), aad)), hex(plain));
    }
  } finally {
    setCipher(null);
  }
});
