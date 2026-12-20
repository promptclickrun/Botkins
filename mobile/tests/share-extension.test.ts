// Plain logic for the native iOS Share Extension direct send & handoff (src/features/open/share.ts).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  formatSharedMessage,
  parseSharedPayload,
  serializeSharePairings,
  shouldAutoSendSharedPayload,
} from "../src/features/open/share";

test("parseSharedPayload parses links, text, context note, and attachments safely", () => {
  assert.equal(parseSharedPayload(null), null);
  assert.equal(parseSharedPayload("not json"), null);
  assert.equal(parseSharedPayload("{}"), null);

  const parsed = parseSharedPayload(
    JSON.stringify({
      id: "share-1",
      createdAt: 1700000000,
      hostId: "host-a",
      botId: "bot-alfie",
      note: "  Summarize this for me  ",
      text: "Selected quote",
      urls: ["https://example.com/article", "  "],
      attachments: [
        { id: "a1", name: "photo.jpg", uri: "file:///group/shares/share-1/files/1-photo.jpg", size: 4200, kind: "image" },
        { id: "a2", name: "clip.mov", uri: "file:///group/shares/share-1/files/2-clip.mov", size: 99000, kind: "video" },
        { id: "a3", name: "doc.pdf", uri: "file:///group/shares/share-1/files/3-doc.pdf", size: 1200, kind: "pdf" },
        { name: "missing-uri.txt" },
      ],
    }),
  );
  assert.ok(parsed);
  assert.equal(parsed.id, "share-1");
  assert.equal(parsed.hostId, "host-a");
  assert.equal(parsed.botId, "bot-alfie");
  assert.equal(parsed.note, "  Summarize this for me  ");
  assert.equal(parsed.text, "Selected quote");
  assert.deepEqual(parsed.urls, ["https://example.com/article"]);
  assert.equal(parsed.attachments.length, 3);
  assert.deepEqual(
    parsed.attachments.map((a) => [a.name, a.kind]),
    [
      ["photo.jpg", "image"],
      ["clip.mov", "video"],
      ["doc.pdf", "file"],
    ],
  );
});

test("formatSharedMessage combines context note, deduplicated URLs, text, and file fallbacks", () => {
  assert.equal(
    formatSharedMessage({ note: "Check this out", text: "Hello", urls: ["https://botkins.app", "https://botkins.app"], attachments: [] }, 0),
    "Check this out\n\nhttps://botkins.app\n\nHello",
  );
  // Avoid duplicating a URL when iOS shares it as both URL and plain text.
  assert.equal(
    formatSharedMessage({ note: "", text: "https://botkins.app", urls: ["https://botkins.app"], attachments: [] }, 0),
    "https://botkins.app",
  );
  // Files shared alone get a clean fallback line.
  assert.equal(formatSharedMessage({ note: "", text: null, urls: [], attachments: [] }, 1), "See the shared file.");
  assert.equal(formatSharedMessage({ note: "", text: null, urls: [], attachments: [] }, 3), "See the shared files.");
});

test("serializeSharePairings projects minimal fields, prefers active pairing, and drops invalid entries", () => {
  const manualA = {
    serverId: "srv-a",
    serverKey: "pub-a",
    deviceId: "dev-manual-a",
    secretKey: "sec-manual-a",
    hosts: ["192.168.1.10:3999", " 192.168.1.10:3999 ", "relay!aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa@relay.botkins.app"],
    name: "Studio Mac",
    presenceTag: "should-not-leak",
    member: true as const,
  };
  const manualB = {
    serverId: "srv-b",
    serverKey: "pub-b",
    deviceId: "dev-b",
    secretKey: "sec-b",
    hosts: ["100.64.0.2:3999"],
    name: "Linux Box",
  };
  const profileA = {
    serverId: "srv-a",
    serverKey: "pub-a",
    deviceId: "dev-profile-a",
    secretKey: "sec-profile-a",
    hosts: ["relay!bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb@relay.botkins.app"],
    name: "Studio Mac (Profile)",
  };
  const brokenNoHosts = {
    serverId: "srv-c",
    serverKey: "pub-c",
    deviceId: "dev-c",
    secretKey: "sec-c",
    hosts: ["  "],
    name: "Empty Hosts",
  };

  const parsed = JSON.parse(serializeSharePairings([manualA, manualB, brokenNoHosts], profileA));
  assert.deepEqual(parsed, [
    {
      serverId: "srv-a",
      serverKey: "pub-a",
      deviceId: "dev-profile-a",
      secretKey: "sec-profile-a",
      hosts: ["relay!bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb@relay.botkins.app"],
      name: "Studio Mac (Profile)",
    },
    {
      serverId: "srv-b",
      serverKey: "pub-b",
      deviceId: "dev-b",
      secretKey: "sec-b",
      hosts: ["100.64.0.2:3999"],
      name: "Linux Box",
    },
  ]);

  // Verify deduplicated hosts and stripped extra properties without active override.
  const withoutOverride = JSON.parse(serializeSharePairings([manualA], null));
  assert.equal(withoutOverride.length, 1);
  assert.deepEqual(Object.keys(withoutOverride[0]).sort(), ["deviceId", "hosts", "name", "secretKey", "serverId", "serverKey"]);
  assert.deepEqual(withoutOverride[0].hosts, [
    "192.168.1.10:3999",
    "relay!aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa@relay.botkins.app",
  ]);
});

test("shouldAutoSendSharedPayload only auto-sends when bot is matched, online, permitted, and non-empty", () => {
  const base = { botId: "bot-1", note: "", text: null, urls: ["https://botkins.app"], attachments: [] };
  assert.equal(shouldAutoSendSharedPayload(base, "bot-1", true, true), true);
  assert.equal(shouldAutoSendSharedPayload(base, "bot-1", false, true), false);
  assert.equal(shouldAutoSendSharedPayload(base, "bot-1", true, false), false);
  assert.equal(shouldAutoSendSharedPayload(base, "", true, true), false);
  assert.equal(shouldAutoSendSharedPayload({ ...base, botId: null }, "bot-1", true, true), false);
  assert.equal(shouldAutoSendSharedPayload({ botId: "bot-1", note: "  ", text: null, urls: [], attachments: [] }, "bot-1", true, true), false);
  assert.equal(shouldAutoSendSharedPayload(null, "bot-1", true, true), false);
});

test("Share Extension Keychain group stays isolated from notify/widgets and Swift Link constants match Link v1", () => {
  const root = join(import.meta.dirname, "..");
  const shareTarget = readFileSync(join(root, "targets/share/expo-target.config.js"), "utf8");
  const sharePlist = readFileSync(join(root, "targets/share/Info.plist"), "utf8");
  const notifyTarget = readFileSync(join(root, "targets/notify/expo-target.config.js"), "utf8");
  const widgetsTarget = readFileSync(join(root, "targets/widgets/expo-target.config.js"), "utf8");
  const swiftClient = readFileSync(join(root, "targets/share/ShareLinkClient.swift"), "utf8");

  assert.match(shareTarget, /app\.botkins\.mobile\.share/);
  assert.doesNotMatch(shareTarget, /app\.botkins\.mobile\.shared/);
  assert.match(sharePlist, /BotkinsShareKeychainGroup/);
  assert.match(sharePlist, /NSAllowsLocalNetworking/);
  assert.doesNotMatch(notifyTarget, /app\.botkins\.mobile\.share["']/);
  assert.doesNotMatch(widgetsTarget, /app\.botkins\.mobile\.share["']/);

  for (const token of [
    "botkins/device/v1",
    "botkins/session/v1",
    "botkins/c2s/v1",
    "botkins/s2c/v1",
    "botkins.phone.v1",
    "session:\\(pairing.serverId)",
    "session-ok:\\(pairing.serverId)",
    "rpc:\\(current.id)",
    "ok:\\(current.id)",
  ]) {
    assert.ok(swiftClient.includes(token), `ShareLinkClient.swift missing Link v1 constant: ${token}`);
  }
});

test("shared Markdown survives the handoff without losing code indentation or hard breaks", () => {
  const text = "    code\n**line**  \n";
  const payload = parseSharedPayload(JSON.stringify({ id: "markdown", text }));
  assert.ok(payload);
  assert.equal(formatSharedMessage(payload, 0), text);
});
