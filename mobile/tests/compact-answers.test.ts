import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { mount, phoneModule } from "./render-phone";

const requests = [
  { id: "plain", chatId: "thread", kind: "permission" },
  { id: "group", chatId: "thread", kind: "permission", group: { version: 999 } },
];
const useApp = { getState: () => ({ synced: true, parts: { live: { requests } } }) };

test("a risky tap opens the exact grouped request without approving its permission envelope", async () => {
  const events: string[] = [];
  const params = { request: "group", chat: "thread" };
  const OpenAnswer = phoneModule("../src/features/open/OpenAnswer", {
    "expo-router": { useLocalSearchParams: () => params },
    "@/features/credentials/shared": { verifyOwner: async () => { events.push("verify"); return true; } },
    "@/state/link": { attempt: async () => {}, api: { respond: (id: string) => events.push(`sent:${id}`) } },
    "@/state/store": { useApp },
    "@/ui": { Loading: () => null },
    "./opening": { switchToHost: async () => {}, whenSynced: async () => true, showChat() {},
      showRequest: (chat: string, id: string) => events.push(`${chat}:${id}`) },
  }).default;
  for (const [request, chat] of [["group", "thread"], ["plain", "other"], ["plain", "thread"]]) {
    Object.assign(params, { request, chat });
    const view = await mount(createElement(OpenAnswer));
    await view.unmount();
  }
  assert.deepEqual(events, ["thread:group", "verify", "sent:plain"]);
});

test("queued compact decisions reject groups and mismatched chats while sending ordinary approvals", async () => {
  const sent: string[] = [];
  const results = new Map<string, boolean>();
  const answers = phoneModule("../src/state/answers", {
    "../../modules/botkins-activity": { Activities: {
      takeAnswers: async () => [
        { id: "a", request: "group", chat: "thread", action: "approve" },
        { id: "b", request: "plain", chat: "other", action: "approve" },
        { id: "c", request: "plain", chat: "thread", action: "approve" },
      ],
      answered: async (id: string, accepted: boolean) => results.set(id, accepted),
    } },
    "./store": { useApp },
    "./link": { holdBackgroundLink: () => () => {}, restIfAway() {}, freshSync: async () => true,
      api: { respond: async (id: string) => sent.push(id) } },
  });
  await answers.sendAnswers();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(sent, ["plain"]);
  assert.deepEqual(Object.fromEntries(results), { a: false, b: false, c: true });
});
