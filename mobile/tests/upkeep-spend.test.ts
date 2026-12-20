import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement } from "react";
import { learningHost, SELF_IMPROVEMENT, UPKEEP, upkeepSpendToday } from "../src/features/bots/upkeep";
import { scopeId } from "../src/state/unified";
import { mount, phoneModule } from "./render-phone";

test("today's upkeep spend is reported, and missing or broken values show nothing", () => {
  assert.equal(upkeepSpendToday({ upkeepSpendToday: 0.8 }), "$0.80");
  assert.equal(upkeepSpendToday({ upkeepSpendToday: 0.0042 }), "$0.0042");
  assert.equal(upkeepSpendToday({ upkeepSpendToday: 0 }), "$0.00");
  for (const upkeepSpendToday_ of [undefined, -1, Number.NaN, "0.5"]) assert.equal(upkeepSpendToday({ upkeepSpendToday: upkeepSpendToday_ }), undefined);
});

test("legacy budget holds and limit fields never offer a limit, while the owner still sees spend and Stop", async () => {
  const bot = { id: scopeId("secondary", "b"), name: "Pip", learning: { upkeepLimit: 0.75 } };
  const account = learningHost(bot, "primary");
  assert.equal(account, "secondary");
  // What an older computer can still send.
  const line = { outcome: "held", reason: "verifier_unavailable", budgetReached: true, detailCode: "budget_reached", at: 1, runId: "r" };
  const entry = { enabled: true, setUp: true, chatId: "c", people: { owner: { on: true } }, log: [line] };
  const proactive = { enabled: true, bots: { [bot.id]: entry } };
  const learning = {
    on: true, hostOn: true, upkeep: true, upkeepRunning: true, upkeepActivePass: { passId: "tidy", botId: "b", startedAt: "2024-01-01T00:00:00Z", trigger: "idle" },
    upkeepSpendToday: 0.125, upkeepLimit: 0.75, upkeepDailyCap: 0.75, upkeepBudgetReached: true, pending: [], open: [], recent: [],
  };
  for (const role of ["owner", "member"]) {
    const meta = { you: { kind: role }, capabilities: [SELF_IMPROVEMENT, UPKEEP] };
    const state = { pairing: { serverId: "primary" }, synced: true, unified: true, parts: { meta, proactive } };
    const calls: unknown[][] = [];
    const pushed: unknown[] = [];
    const mocks = {
      "expo-router": { router: { push: (href: unknown) => pushed.push(href) }, useLocalSearchParams: () => ({ id: bot.id }) },
      "react-native": { Alert: {}, View: "View" },
      "@react-native-community/datetimepicker": {},
      "@/state/store": { useApp: (fn: Function) => fn(state) },
      "@/state/learning": { useLearning: () => undefined, learningReady: () => false },
      "@/state/hooks": {
        useBot: () => bot, useBots: () => [bot], useSettings: () => ({}), useCan: () => true, useCapability: () => true,
        useChats: () => [{ id: "c" }], usePart: (key: "meta" | "proactive") => state.parts[key],
        useHostCapability: (cap: string, id: string) => id === account && meta.capabilities.includes(cap),
        useHostMember: (id: string) => id !== account || role === "member",
      },
      "@/state/link": {
        attempt: (p: Promise<unknown>) => p.catch(() => undefined),
        callHost: async (...args: unknown[]) => {
          calls.push(args);
          return learning;
        },
      },
      "@/ui": new Proxy({ space: { xs: 4 }, useTheme: () => ({ colors: {} }) }, { get: (o, k) => Reflect.get(o, k) ?? String(k) }),
      "@/features/settings/Chat": { ChoiceMenu: "ChoiceMenu" }, "./ProfileFiles": { ProfileFileField: "ProfileFileField" },
      "@/features/chat/people": { myself: () => "owner" },
      "@/features/chat/navigate": { openChat: (...args: unknown[]) => pushed.push(args) },
    };
    const screen = (name: string) => mount(createElement(phoneModule("../src/features/" + name, mocks).default));
    const titles = (r: Awaited<ReturnType<typeof screen>>) => r.root.root.findAll((n) => typeof n.props.title === "string").map((n) => n.props.title as string);
    const limitWords = /limit|budget/i;

    const recent = await screen("bots/BotProactive");
    const held = recent.root.root.findAllByProps({ title: "Alert held" });
    assert.equal(held.length, 1);
    assert.equal(held[0]!.props.onPress, undefined);
    assert.equal(held[0]!.props.chevron, undefined);
    assert.doesNotMatch(held[0]!.props.subtitle, limitWords);
    await recent.unmount();

    const experimental = await screen("settings/Experimental");
    assert.deepEqual(titles(experimental).filter((t) => limitWords.test(t)), []);
    await experimental.unmount();

    const page = await screen("bots/BotLearning");
    if (role === "owner") {
      assert.deepEqual(calls[0], ["secondary", "botLearning", "b"]);
      assert.equal(page.root.root.findAllByType("ChoiceMenu" as never).length, 0, "no limit picker");
      const spend = page.root.root.findByProps({ title: "Spent today" });
      assert.equal(spend.props.value, "$0.125");
      assert.ok(page.root.root.findByProps({ title: "Stop upkeep" }));
      assert.deepEqual(titles(page).filter((t) => limitWords.test(t)), []);
      await act(async () => page.root.root.findByProps({ title: "Learn from chats" }).props.onToggle(false));
      assert.deepEqual(calls[1], ["secondary", "setBotLearning", "b", { on: false }]);
    } else {
      assert.deepEqual(calls, [], "a member never reads the bot's learning");
      assert.deepEqual(titles(page).filter((t) => t === "Spent today"), []);
    }
    assert.deepEqual(pushed, []);
    await page.unmount();
  }
});
