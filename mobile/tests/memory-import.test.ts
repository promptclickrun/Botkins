import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { LinkHost } from "../link-host/index.mjs";
import { MockBackend } from "../link-host/mock-backend.mjs";
import { type FetchLike, LinkClient, pair } from "../src/link/client";
import { serializeBootCache } from "../src/state/bootCacheLogic";
import { routeMobileCall, scopeId } from "../src/state/unified";
import {
  MEMORY_IMPORT_CAPABILITY,
  MEMORY_IMPORT_MAX_ZIP_BYTES,
  countSelectedCandidates,
  defaultImportSelection,
  formatImportCandidateSource,
  formatImportFilterSummary,
  groupImportCandidates,
  keptCandidateIds,
  setImportGroupSelection,
  toggleImportCandidate,
  validateImportSummaryText,
  validateImportZipChoice,
  type MemoryImportCandidate,
} from "../src/features/bots/memoryImportHelpers";

const real = fetch as unknown as FetchLike;

test("shared memoryImport pure helpers group, select, validate, and format consistently", () => {
  const candidates: MemoryImportCandidate[] = [
    {
      id: "c1",
      group: "projects",
      kind: "world",
      text: "Building offline sync engine.",
      confidence: 0.6,
      sensitivity: "normal",
      source: { type: "import", importId: "imp_1", provider: "claude", file: "projects.json", line: 2 },
    },
    {
      id: "c2",
      group: "facts",
      kind: "world",
      text: "Lives in Seattle.",
      confidence: 0.6,
      sensitivity: "normal",
      source: { type: "import", importId: "imp_1", provider: "chatgpt", file: "conversations.json", line: 12 },
    },
    {
      id: "c3",
      group: "people",
      kind: "person",
      text: "Alex Chen is the product designer.",
      confidence: 0.6,
      sensitivity: "normal",
      person: { name: "Alex Chen", slug: "alex-chen", relation: "product designer" },
      source: { type: "import", importId: "imp_1", provider: "summary", file: "summary.md", line: 4 },
    },
  ];

  // Stable display order: Facts, People, Preferences (omitted when empty), Projects.
  const sections = groupImportCandidates(candidates);
  assert.deepEqual(
    sections.map((s) => s.group),
    ["facts", "people", "projects"],
  );

  let selected = defaultImportSelection(candidates);
  assert.equal(countSelectedCandidates(selected, candidates), 3);

  selected = toggleImportCandidate(selected, "c2");
  assert.equal(countSelectedCandidates(selected, candidates), 2);
  assert.deepEqual(keptCandidateIds(selected, candidates), ["c1", "c3"]);

  selected = setImportGroupSelection(selected, sections[0]!.items, true);
  assert.equal(countSelectedCandidates(selected, candidates), 3);
  selected = setImportGroupSelection(selected, sections[0]!.items, false);
  assert.equal(selected.has("c2"), false);

  assert.equal(formatImportCandidateSource(candidates[1]!.source), "ChatGPT · conversations.json:12");
  assert.equal(
    formatImportFilterSummary({ filteredSensitive: 2, filteredGuard: 1, filteredDuplicate: 3 }),
    "Filtered out: 2 sensitive, 1 unsafe, 3 already remembered.",
  );

  assert.equal(validateImportZipChoice("export.zip", 1024), null);
  assert.match(validateImportZipChoice("notes.txt", 1024) ?? "", /\.zip/i);
  assert.match(validateImportZipChoice("huge.zip", MEMORY_IMPORT_MAX_ZIP_BYTES + 1) ?? "", /100 MiB/i);
  assert.match(validateImportSummaryText("   ") ?? "", /Paste a summary/i);
  assert.equal(validateImportSummaryText("- Lives in Seattle."), null);
});

test("mobile Link end-to-end: owner imports summary and chunked ZIP with review, remote path refused, boot cache stays clean", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "botkins-mobile-c8-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const backend = new MockBackend({ speed: 0.01 });
  const link = new LinkHost({ dir, backend, port: 0, extraHosts: ["127.0.0.1"], relay: false });
  await link.setEnabled(true);
  t.after(() => link.setEnabled(false));

  const pairing = await pair(
    real,
    { hosts: ["127.0.0.1:" + link.port], code: link.startPairing().code },
    { name: "Test iPhone", platform: "ios" },
  );

  const parts: Record<string, any> = {};
  const client = new LinkClient(pairing, {
    fetch: real,
    onState() {},
    onParts: (next) => void Object.assign(parts, next),
  });
  client.start();
  t.after(() => client.stop());

  for (let i = 0; i < 200 && !parts.bots?.length; i++) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.ok(parts.bots?.length > 0, "synced demo bots");
  assert.ok(parts.meta?.capabilities?.includes(MEMORY_IMPORT_CAPABILITY), "advertises memory-import-v1");

  const botId = parts.bots[0]!.id as string;

  // 1. Remote path in mode=zip must be refused over Link!
  await assert.rejects(
    client.call("botMemoryImportParse", botId, { mode: "zip", path: "/etc/passwd" }),
    /Upload a ZIP archive first/i,
  );

  // 2. Chunked ZIP upload + parse + selective confirm works over Link.
  const uploadId = randomUUID();
  const fakeZip = Buffer.from("PK\x03\x04demo-export-bytes");
  const chunkRes = await client.call<{ uploadId: string; done: boolean }>(
    "botMemoryImportUploadChunk",
    botId,
    { uploadId, name: "export.zip", offset: 0, data: fakeZip.toString("base64"), last: true },
  );
  assert.equal(chunkRes.done, true);

  const parsed = await client.call<{ importId: string; candidates: MemoryImportCandidate[] }>(
    "botMemoryImportParse",
    botId,
    { mode: "zip", uploadId, provider: "chatgpt" },
  );
  assert.ok(parsed.candidates.length >= 2);

  // Confirm only the first candidate (drop the rest).
  const confirmed = await client.call<{ ok: true; savedBank: number; savedPeople: number }>(
    "botMemoryImportConfirm",
    botId,
    parsed.importId,
    [parsed.candidates[0]!.id],
  );
  assert.equal(confirmed.ok, true);
  assert.equal(confirmed.savedBank, 1);

  // Confirming the same importId again must fail because session was cleaned up.
  await assert.rejects(
    client.call("botMemoryImportConfirm", botId, parsed.importId, [parsed.candidates[0]!.id]),
    /expired/i,
  );

  // 3. Boot cache never persists import summaries, ZIPs, or candidate lists.
  const cacheText = serializeBootCache({
    savedAt: Date.now(),
    parts: { bots: parts.bots, chats: [], tasks: [], spaces: [], settings: {} },
    chatPages: {},
    homeBotId: botId,
  });
  assert.ok(!cacheText.includes("importSessions"));
  assert.ok(!cacheText.includes("cand_1"));
});

test("Round 2 Blocker #1: mobile unified routing routes botMemoryImport* strictly by args[0] (botId) without scanning or rewriting payloads", () => {
  const ctx = {
    primaryId: "host-primary",
    settingsHostId: "host-secondary",
    poolIds: ["host-primary", "host-secondary"],
  };
  const foreignToken = scopeId("host-secondary", "bot-leak");

  // 1. Primary-host unscoped botId with summary text & filename containing a scoped secondary-host prefix
  //    MUST still route to primaryId and MUST NOT rewrite summary text or filename!
  const summaryPayload = {
    mode: "summary",
    text: `My other note mentions ${foreignToken} verbatim.`,
    filename: `${foreignToken}.md`,
  };
  const routePrimary = routeMobileCall("botMemoryImportParse", ["bot-local", summaryPayload], ctx);
  assert.deepEqual(routePrimary, {
    kind: "single",
    hostId: "host-primary",
    args: ["bot-local", summaryPayload],
  });
  assert.equal((routePrimary.args[1] as typeof summaryPayload).text, summaryPayload.text);
  assert.equal((routePrimary.args[1] as typeof summaryPayload).filename, summaryPayload.filename);

  // 2. Scoped secondary-host botId routes strictly to host-secondary, unscopes ONLY args[0], and leaves payload intact.
  const scopedBot = scopeId("host-secondary", "bot-remote");
  const chunkPayload = {
    uploadId: "11111111-2222-4333-8444-555555555555",
    name: `${scopeId("host-primary", "export")}.zip`,
    offset: 0,
    data: "UEsDBA==",
    last: true,
  };
  const routeRemote = routeMobileCall("botMemoryImportUploadChunk", [scopedBot, chunkPayload], ctx);
  assert.deepEqual(routeRemote, {
    kind: "single",
    hostId: "host-secondary",
    args: ["bot-remote", chunkPayload],
  });
  assert.equal((routeRemote.args[1] as typeof chunkPayload).name, chunkPayload.name);

  // 3. Connectors, status, confirm, and cancel also route strictly by args[0] (never settingsHostId).
  assert.equal(routeMobileCall("botMemoryImportConnectors", ["bot-local"], ctx).hostId, "host-primary");
  assert.equal(routeMobileCall("botMemoryImportStatus", [scopedBot, "11111111-2222-4333-8444-555555555555"], ctx).hostId, "host-secondary");
  assert.equal(routeMobileCall("botMemoryImportConfirm", [scopedBot, "imp_12345678", ["cand_1"]], ctx).hostId, "host-secondary");
  assert.equal(routeMobileCall("botMemoryImportCancel", [scopedBot, "imp_12345678"], ctx).hostId, "host-secondary");
});
