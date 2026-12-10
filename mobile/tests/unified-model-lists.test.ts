// The unified view on the phone: a model picker for a bot, chat, routine or task lists the models of the
// computer it runs on, not those of the computer Settings applies to (src/state/hostModels.ts, the
// shared src/state/hostLists.ts, useModelsFor in src/state/hooks.ts).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { ModelInfo } from "../src/link/types";
import { createHostLists, hostListsWatch } from "../src/state/hostLists";
import { buildUnifiedHostsStatus, itemListHost, scopePartsForHost } from "../src/state/unified";

const source = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

test("a bot on computer B lists B's models while Settings applies to computer A", () => {
  const scoped = scopePartsForHost({ bots: [{ id: "b1", name: "Pip" }], chats: [{ id: "c1", botId: "b1" }] }, "host-b", "Studio", "host-a");
  const bot = (scoped.bots as Array<{ hostId?: string }>)[0];
  const chat = (scoped.chats as Array<{ hostId?: string }>)[0];
  const view = { unified: true, settingsHost: "host-a", primaryHostId: "host-a" };
  assert.equal(itemListHost(view, bot.hostId), "host-b");
  assert.equal(itemListHost(view, chat.hostId), "host-b");
  // A bot of the Settings computer reads the Settings list, as before.
  assert.equal(itemListHost(view, "host-a"), null);
  // With Settings on B, B's bots read the Settings list and A's read A's.
  assert.equal(itemListHost({ ...view, settingsHost: "host-b" }, "host-b"), null);
  assert.equal(itemListHost({ ...view, settingsHost: "host-b" }, "host-a"), "host-a");
  // No Settings choice: the primary computer is the Settings one.
  assert.equal(itemListHost({ ...view, settingsHost: null }, "host-a"), null);
  // One computer: one list.
  assert.equal(itemListHost({ unified: false, settingsHost: null, primaryHostId: "host-a" }, "host-b"), null);
});

test("each computer's models are kept apart, and a list loading shows none rather than another's", async () => {
  const lists: Record<string, ModelInfo[]> = {
    "host-a": [{ id: "a-model", name: "A model", provider: "copilot" } as ModelInfo],
    "host-b": [{ id: "b-model", name: "B model", provider: "claude" } as ModelInfo],
  };
  const asked: string[] = [];
  let release: (() => void) | undefined;
  const store = createHostLists<ModelInfo[]>((hostId) => {
    asked.push(hostId ?? "");
    const answer = structuredClone(lists[hostId ?? ""]);
    if (hostId === "host-b" && !release) return new Promise((resolve) => (release = () => resolve(answer)));
    return Promise.resolve(answer);
  });
  store.subscribe("host-a")(() => {});
  store.subscribe("host-b")(() => {});
  await store.reload("host-a");
  // B is still loading: the picker has no list for it (its loading grid), never A's.
  assert.equal(store.get("host-b").value, undefined);
  assert.equal(store.get("host-b").loading, true);
  release!();
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(store.get("host-a").value?.map((m) => m.id), ["a-model"]);
  assert.deepEqual(store.get("host-b").value?.map((m) => m.id), ["b-model"]);
  assert.ok(asked.includes("host-b"));
  // Forgetting all (another computer paired) leaves nothing to show.
  store.resetAll();
  assert.equal(store.get("host-a").value, undefined);
});

test("a computer's models are asked again when its providers change or it reconnects", () => {
  const pairing = (serverId: string) => ({ serverId, name: serverId }) as never;
  const status = (b: number, link = "online") =>
    buildUnifiedHostsStatus(
      [pairing("host-a"), pairing("host-b")],
      "host-a",
      [],
      new Map([
        ["host-a", { link: "online" as const, parts: { revs: { wiki: 0, providers: 1 } } }],
        ["host-b", { link: link as "online", parts: { revs: { wiki: 0, providers: b } } }],
      ]),
    );
  assert.equal(status(3)[1].providersRevision, 3);
  const watch = hostListsWatch();
  const look = (rows: ReturnType<typeof status>) => watch({ remote: { unified: true, settingsHost: "host-a", unifiedHosts: rows } });
  look(status(3));
  assert.deepEqual(look(status(3)), []);
  assert.deepEqual(look(status(4)), [{ kind: "reload", key: "host-b" }]);
  look(status(4, "offline"));
  assert.deepEqual(look(status(4)), [{ kind: "reload", key: "host-b" }]);
});

test("every picker for a bot, chat, routine or task reads its own computer's models", () => {
  const picker = source("../src/features/models/ModelPicker.tsx");
  assert.match(picker, /useModelsFor\(itemHost\)/);
  assert.match(picker, /useProvidersFor\(itemHost\)/);
  assert.match(picker, /useProviderUsage\(listHost \?\? undefined\)/);
  assert.match(picker, /ITEM_SCOPES[^\n]*\["chat", "bot", "botBackup", "routine", "message"\]/);
  assert.match(source("../src/features/chat/ChatScreen.tsx"), /useModelsFor\(chat\?\.hostId\)/);
  assert.match(source("../src/features/work/RoutineEditor.tsx"), /useModelsFor\(bot\?\.hostId\)/);
  assert.match(source("../src/features/bots/BotPage.tsx"), /useModelsFor\(bot\.hostId\)/);
  assert.match(source("../src/features/chat/ContextSheet.tsx"), /useModelsFor\(chat\?\.hostId\)/);
});

test("a bot's own backup model is saved on the bot's computer, like its model", async () => {
  const { routeMobileCall } = await import("../src/state/unified");
  const ctx = { primaryId: "host-a", settingsHostId: "host-a", poolIds: ["host-a", "host-b"] };
  const value = { provider: "copilot", model: "gpt-6-sol" };
  for (const scope of ["bot", "botBackup", "chat"]) {
    const route = routeMobileCall("setModel", [scope, "rh~host-b~b1", value], ctx) as { hostId?: string };
    assert.equal(route.hostId, "host-b", scope);
  }
  // A host-wide backup model is still the Settings computer's.
  assert.equal((routeMobileCall("setModel", ["backup", null, value], ctx) as { hostId?: string }).hostId, "host-a");
});
