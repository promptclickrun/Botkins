import assert from "node:assert/strict";
import test from "node:test";
import {
  COMPACTION_LABELS,
  compactionKey,
  isCompactCommand,
  isPriorHostEntry,
  reconcileCompaction,
} from "../src/features/chat/compactionModel";
import {
  acknowledgeCompactionHost,
  dismissCompaction,
  triggerCompaction,
  useCompactionStore,
} from "../src/features/chat/compactionStore";
import { useApp } from "../src/state/store";
import { mergeUnifiedParts, scopePartsForHost, type PooledHostSnapshot } from "../src/state/unified";
import { baseParts } from "../link-host/parts.mjs";
import { authorize, defaultTeam, filterParts, ownerParts } from "../link-host/team.mjs";
import { MockBackend } from "../link-host/mock-backend.mjs";

test("compaction pill labels, /compact detection, and reconciliation follow exact UX rules", () => {
  assert.equal(COMPACTION_LABELS.compacting, "Compacting…");
  assert.equal(COMPACTION_LABELS.compacted, "Compacted!");
  assert.equal(COMPACTION_LABELS.failed, "Compaction could not be completed.");
  for (const label of Object.values(COMPACTION_LABELS)) {
    assert.equal(label.includes("—"), false, "zero em-dashes in copy");
  }

  assert.equal(isCompactCommand("/compact"), true);
  assert.equal(isCompactCommand("  /COMPACT @Scout "), true);
  assert.equal(isCompactCommand("/compaction"), false);
  assert.equal(isCompactCommand("hello /compact"), false);

  // Optimistic compacting -> host compacting -> host compacted -> cleared.
  const optimistic = reconcileCompaction(undefined, { status: "compacting", startedAt: 1000 }, undefined, 1050);
  assert.equal(optimistic?.status, "compacting");
  assert.equal(optimistic?.label, "Compacting…");
  assert.equal(optimistic?.dismissible, false);

  const live = reconcileCompaction({ status: "compacting", startedAt: 1010 }, { status: "compacting", startedAt: 1000 }, undefined, 1500);
  assert.equal(live?.status, "compacting");

  const done = reconcileCompaction({ status: "compacted", startedAt: 1010, finishedAt: 3000 }, undefined, undefined, 3100);
  assert.equal(done?.status, "compacted");
  assert.equal(done?.label, "Compacted!");
  assert.equal(done?.tone, "positive");
  assert.equal(done?.dismissible, false);

  const cleared = reconcileCompaction(undefined, undefined, undefined, 7000);
  assert.equal(cleared, null);

  // Failure is dismissible by key, and a fresh re-trigger overrides an older failure pill immediately.
  const failedEntry = { status: "failed" as const, startedAt: 1010, finishedAt: 3000, error: "timeout" };
  const failed = reconcileCompaction(failedEntry, undefined, undefined, 3100);
  assert.equal(failed?.status, "failed");
  assert.equal(failed?.label, "Compaction could not be completed.");
  assert.equal(failed?.tone, "danger");
  assert.equal(failed?.dismissible, true);

  const dismissed = reconcileCompaction(failedEntry, undefined, compactionKey(failedEntry), 3200);
  assert.equal(dismissed, null);

  const retrig = reconcileCompaction(
    failedEntry,
    { status: "compacting", startedAt: 4000, priorHostKey: compactionKey(failedEntry) },
    compactionKey(failedEntry),
    4010,
  );
  assert.equal(retrig?.status, "compacting");
  assert.equal(retrig?.label, "Compacting…");

  // Quick retry 500ms after failure: prior host failure is ignored even when timestamps are within 2s.
  const quickRetryLocal = { status: "compacting" as const, startedAt: 3500, priorHostKey: compactionKey(failedEntry) };
  assert.equal(isPriorHostEntry(failedEntry, quickRetryLocal), true);
  assert.equal(reconcileCompaction(failedEntry, quickRetryLocal, undefined, 3550)?.label, "Compacting…");
  // Once host publishes a fresh result (even a new failure or fast completion), it reconciles immediately.
  const fastDone = { status: "compacted" as const, startedAt: 3510, finishedAt: 3520 };
  assert.equal(isPriorHostEntry(fastDone, quickRetryLocal), false);
  assert.equal(reconcileCompaction(fastDone, quickRetryLocal, undefined, 3560)?.label, "Compacted!");

  // 30s clock skew (client clock 30s ahead of host clock): fast host completion and failure still reconcile immediately.
  const skewedLocal = { status: "compacting" as const, startedAt: 50_000 };
  const hostDoneBehind = { status: "compacted" as const, startedAt: 20_005, finishedAt: 20_020 };
  assert.equal(reconcileCompaction(hostDoneBehind, skewedLocal, undefined, 50_050)?.label, "Compacted!");
  const hostFailBehind = { status: "failed" as const, startedAt: 20_005, finishedAt: 20_020, error: "err" };
  assert.equal(reconcileCompaction(hostFailBehind, skewedLocal, undefined, 50_050)?.label, "Compaction could not be completed.");

  // Offline immediate RPC rejection over an existing host "compacted" entry surfaces local failure instead of stale "Compacted!".
  const priorDone = { status: "compacted" as const, startedAt: 1000, finishedAt: 2000 };
  const offlineFailLocal = {
    status: "failed" as const,
    startedAt: 2500,
    finishedAt: 2510,
    error: "Offline",
    priorHostKey: compactionKey(priorDone),
  };
  assert.equal(isPriorHostEntry(priorDone, offlineFailLocal), true);
  assert.equal(reconcileCompaction(priorDone, offlineFailLocal, undefined, 2600)?.label, "Compaction could not be completed.");
});

test("mobile compactionStore handles quick retry after failure, 30s clock skew, and offline rejection over compacted entry", async () => {
  const prevLive = useApp.getState().parts.live;
  const setHostCompaction = (chatId: string, entry: { status: "compacting" | "compacted" | "failed"; startedAt: number; finishedAt?: number; error?: string } | undefined) => {
    useApp.setState((s) => ({
      parts: {
        ...s.parts,
        live: {
          streams: {},
          intents: {},
          thinking: {},
          speakers: {},
          queued: {},
          requests: [],
          active: [],
          ...s.parts.live,
          compactions: entry ? { [chatId]: entry } : {},
        },
      },
    }));
  };
  try {
    // 1) Retry 500ms after failure: acknowledgeCompactionHost does not wipe optimistic "Compacting…" while old host failure remains.
    useCompactionStore.getState().clearAll();
    const oldFailure = { status: "failed" as const, startedAt: Date.now() - 1000, finishedAt: Date.now() - 500, error: "timeout" };
    setHostCompaction("c-retry", oldFailure);
    let releaseRetry!: () => void;
    const retryGate = new Promise<void>((r) => { releaseRetry = r; });
    const retryPromise = triggerCompaction("c-retry", () => retryGate);
    acknowledgeCompactionHost("c-retry", oldFailure);
    const duringRetry = useCompactionStore.getState().entries["c-retry"];
    assert.equal(duringRetry?.local?.status, "compacting", "prior host failure does not wipe optimistic state");
    assert.equal(reconcileCompaction(oldFailure, duringRetry?.local, duringRetry?.dismissedKey)?.label, "Compacting…");
    // Host transitions to fresh "compacting" -> store reconciles and clears local optimistic entry.
    const freshCompacting = { status: "compacting" as const, startedAt: Date.now() };
    acknowledgeCompactionHost("c-retry", freshCompacting);
    assert.equal(useCompactionStore.getState().entries["c-retry"], undefined);
    releaseRetry();
    await retryPromise;

    // 2) 30s clock skew: client clock 30s ahead of host -> fast host "compacted" clears local and shows "Compacted!".
    useCompactionStore.getState().clearAll();
    setHostCompaction("c-skew", undefined);
    await triggerCompaction("c-skew", async () => {});
    const hostBehind = { status: "compacted" as const, startedAt: Date.now() - 30_000, finishedAt: Date.now() - 29_950 };
    acknowledgeCompactionHost("c-skew", hostBehind);
    assert.equal(useCompactionStore.getState().entries["c-skew"], undefined);
    assert.equal(reconcileCompaction(hostBehind, undefined, undefined)?.label, "Compacted!");

    // 3) Offline rejection over existing host "compacted" entry keeps failure pill visible and dismissible.
    useCompactionStore.getState().clearAll();
    const existingDone = { status: "compacted" as const, startedAt: Date.now() - 1000, finishedAt: Date.now() - 200 };
    setHostCompaction("c-offline", existingDone);
    const ok = await triggerCompaction("c-offline", async () => { throw new Error("Offline"); });
    assert.equal(ok, false);
    acknowledgeCompactionHost("c-offline", existingDone);
    const entry = useCompactionStore.getState().entries["c-offline"];
    assert.equal(entry?.local?.status, "failed");
    const pill = reconcileCompaction(existingDone, entry?.local, entry?.dismissedKey);
    assert.equal(pill?.label, "Compaction could not be completed.");
    dismissCompaction("c-offline", pill!.key);
    const afterDismiss = useCompactionStore.getState().entries["c-offline"];
    assert.equal(reconcileCompaction(existingDone, afterDismiss?.local, afterDismiss?.dismissedKey), null, "dismissing hides failure without resurrecting old Compacted!");
  } finally {
    useCompactionStore.getState().clearAll();
    useApp.setState((s) => ({ parts: { ...s.parts, live: prevLive } }));
  }
});

test("mobile compactionStore gives instant optimistic feedback, deduplicates, handles RPC rejection, and dismisses cleanly", async () => {
  useCompactionStore.getState().clearAll();

  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let calls = 0;
  const p1 = triggerCompaction("c1", async () => {
    calls += 1;
    await gate;
  });
  assert.equal(useCompactionStore.getState().entries.c1?.local?.status, "compacting");

  // Duplicate trigger while optimistic in-flight is suppressed.
  const dup = await triggerCompaction("c1", async () => {
    calls += 1;
  });
  assert.equal(dup, false);
  assert.equal(calls, 1);
  release();
  assert.equal(await p1, true);

  // RPC rejection flips in place to failed pill and can be dismissed.
  useCompactionStore.getState().clearAll();
  const rejected = await triggerCompaction("c2", async () => {
    throw new Error("Offline");
  });
  assert.equal(rejected, false);
  const failed = useCompactionStore.getState().entries.c2?.local;
  assert.equal(failed?.status, "failed");
  const pill = reconcileCompaction(undefined, failed, undefined);
  assert.equal(pill?.label, "Compaction could not be completed.");
  dismissCompaction("c2", pill!.key);
  assert.equal(reconcileCompaction(undefined, useCompactionStore.getState().entries.c2?.local, useCompactionStore.getState().entries.c2?.dismissedKey), null);

  // When busy, triggering queues on host without fabricating an immediate "Compacting…" pill.
  useCompactionStore.getState().clearAll();
  const queuedOk = await triggerCompaction("c3", async () => {}, { busy: true });
  assert.equal(queuedOk, true);
  assert.equal(useCompactionStore.getState().entries.c3, undefined);

  useCompactionStore.getState().clearAll();
});

test("unified mobile state scopes and merges live.compactions across hosts", () => {
  const scopedA = scopePartsForHost(
    {
      live: {
        streams: {},
        intents: {},
        thinking: {},
        speakers: {},
        queued: {},
        requests: [],
        active: [],
        compactions: { c1: { status: "compacting", startedAt: 100 } },
      },
    },
    "hostA",
    "Host A",
    "hostA",
  );
  const scopedB = scopePartsForHost(
    {
      live: {
        streams: {},
        intents: {},
        thinking: {},
        speakers: {},
        queued: {},
        requests: [],
        active: [],
        compactions: { c2: { status: "compacted", startedAt: 200, finishedAt: 500 } },
      },
    },
    "hostB",
    "Host B",
    "hostA",
  );
  const hostSnap = (serverId: string, name: string, parts: Record<string, unknown>): PooledHostSnapshot => ({
    pairing: { serverId, name, urls: [], serverKey: "", secret: "" },
    parts: parts as PooledHostSnapshot["parts"],
    synced: true,
    cached: false,
    link: { state: "online" },
  });
  const merged = mergeUnifiedParts(
    [hostSnap("hostA", "Host A", scopedA), hostSnap("hostB", "Host B", scopedB)],
    "hostA",
    "hostA",
  );
  const compactions = merged.live?.compactions ?? {};
  assert.equal(compactions.c1?.status, "compacting");
  const keyB = Object.keys(compactions).find((k) => k.includes("c2") && k !== "c2");
  assert.ok(keyB, "secondary host compaction key is host-scoped");
  assert.equal(compactions[keyB].status, "compacted");
});

test("Link host filters live.compactions by chat access, blocks invited member /compact, and MockBackend compacts without bubbles", async () => {
  const backend = new MockBackend();
  const chat = backend.state.chats.find((c: { main?: boolean; messages: unknown[] }) => !c.main && c.messages.length > 0);
  assert.ok(chat);
  const msgsBefore = chat.messages.length;

  // Trigger compaction via /compact in MockBackend: zero /compact bubble appended and live compaction transitions.
  backend.handlers.send.call(backend, chat.id, "/compact");
  assert.equal(chat.messages.length, msgsBefore, "no /compact message added in MockBackend");
  const duringParts = baseParts(backend.state, { name: "Demo", version: "1.0.0", capabilities: [] });
  assert.equal(duringParts.live.compactions?.[chat.id]?.status, "compacting");

  // Team filtering hides compactions from uninvited members and blocks invited members from compact or /compact.
  const team = {
    ...defaultTeam(),
    roles: [{ id: "r", name: "R", perms: { agents: ["view", "chat"], today: [], skills: [], mcp: [], plugins: [], settings: [] }, bots: "all" }],
    groups: [{ id: "g", name: "G", roleId: "r" }],
    members: [
      { id: "m_in", name: "Invited", groupId: "g" },
      { id: "m_out", name: "Outside", groupId: "g" },
    ],
    chats: { [chat.id]: ["m_in"] },
    views: {},
  };
  const invited = { kind: "member", memberId: "m_in", name: "Invited", groupId: "g" };
  const outside = { kind: "member", memberId: "m_out", name: "Outside", groupId: "g" };

  const inView = filterParts(duringParts, invited, team);
  const outView = filterParts(duringParts, outside, team);
  assert.equal(inView.live.compactions?.[chat.id]?.status, "compacting");
  assert.equal(outView.live.compactions?.[chat.id], undefined);

  const lookups = { chat: backend.state.chats, bot: backend.state.bots };
  assert.match(authorize(invited, team, "compact", [chat.id], lookups), /started this chat/i);
  assert.match(authorize(invited, team, "send", [chat.id, "/compact"], lookups), /started this chat/i);

  // Wait for MockBackend compaction to finish (~250ms).
  await new Promise((r) => setTimeout(r, 320));
  const doneParts = baseParts(backend.state, { name: "Demo", version: "1.0.0", capabilities: [] });
  assert.equal(doneParts.live.compactions?.[chat.id]?.status, "compacted");
  assert.equal(chat.messages.length, msgsBefore);

  // OwnerParts preserves owner's own chat compaction.
  const ownerView = ownerParts(doneParts, team);
  assert.equal(ownerView.live.compactions?.[chat.id]?.status, "compacted");
});
