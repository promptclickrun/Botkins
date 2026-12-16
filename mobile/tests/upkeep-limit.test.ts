import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement } from "react";
import { learningHost, SELF_IMPROVEMENT, UPKEEP, upkeepLimitHref, upkeepLimitMenu } from "../src/features/bots/upkeepLimit";
import { scopeId } from "../src/state/unified";
import { mount, phoneModule } from "./render-phone";

test("desktop and phone distinguish inherited, zero, custom, paused and exhausted limits", () => {
  const inherited = upkeepLimitMenu({ upkeepLimit: null, upkeepDailyCap: 1.5, upkeepSpendToday: .8, upkeepLearningPaused: true });
  assert.equal(inherited.value, "default");
  assert.equal(inherited.options[0]?.label, "Default");
  assert.match(inherited.subtitle, /\$0.80 \/ \$1.50 today.*reserved for alerts/);
  assert.ok(inherited.options.some((o) => o.value === "0"));
  assert.match(upkeepLimitMenu({ upkeepDailyCap: 0, upkeepBudgetReached: true }).subtitle, /zero limit/);
  const custom = upkeepLimitMenu({ upkeepLimit: .125, upkeepBudgetReached: true });
  assert.ok(custom.options.some((o) => o.value === custom.value && o.label === "$0.125"));
  assert.match(custom.subtitle, /Paused until midnight/);
});

test("budget links use the owning host and never open the picker for a member or older computer", async () => {
  const bot = { id: scopeId("secondary", "b"), name: "Pip" };
  const account = learningHost(bot, "primary");
  assert.equal(account, "secondary");
  const line = { outcome: "held", reason: "verifier_unavailable", budgetReached: true, at: 1, runId: "r" };
  const entry = { enabled: true, setUp: true, chatId: "c", people: { owner: { on: true } }, log: [line, { ...line, runId: "s", budgetReached: false }] };
  const proactive = { enabled: true, bots: { [bot.id]: entry } };
  for (const role of ["owner", "member", "legacy"]) {
    const caps = role === "legacy" ? [SELF_IMPROVEMENT] : [SELF_IMPROVEMENT, UPKEEP];
    const meta = { you: { kind: role === "member" ? "member" : "owner" }, capabilities: caps };
    const state = { pairing: { serverId: "primary" }, synced: true, unified: true, parts: { meta, proactive } };
    const calls: unknown[][] = [];
    const pushed: unknown[] = [];
    const mocks = {
      "@react-native-community/datetimepicker": {},
      "expo-router": { router: { push: (href: unknown) => pushed.push(href) }, useLocalSearchParams: () => upkeepLimitHref(bot.id).params },
      "react-native": { Alert: {}, View: "View" },
      "@/state/store": { useApp: (fn: Function) => fn(state) },
      "@/state/hooks": {
        useBot: () => bot, useBots: () => [bot], useSettings: () => ({}), useCan: () => true, useCapability: () => true,
        useChats: () => [{ id: "c" }], usePart: (key: "meta" | "proactive") => state.parts[key],
        useHostCapability: (cap: string, id: string) => id === account && caps.includes(cap),
        useHostMember: (id: string) => id !== account || role === "member",
      },
      "@/state/link": {
        hostView: (id: string) => id === account ? state : { parts: {} },
        attempt: (p: Promise<unknown>) => p.catch(() => undefined),
        callHost: async (...args: unknown[]) => {
          calls.push(args);
          if (args[1] === "setBotLearning") throw new Error("offline");
          return { on: true, hostOn: true, upkeep: true, upkeepLimit: .75, upkeepDailyCap: .75 };
        },
      },
      "@/ui": new Proxy({ space: { xs: 4 }, useTheme: () => ({ dark: false, colors: {} }) }, { get: (o, k) => Reflect.get(o, k) ?? String(k) }),
      "@/features/settings/Chat": { ChoiceMenu: "ChoiceMenu" }, "./ProfileFiles": { ProfileFileField: "ProfileFileField" },
      "@/features/chat/people": { myself: () => "owner" },
    };
    const screen = (name: string) => mount(createElement(phoneModule("../src/features/" + name, mocks).default));
    const recent = await screen("bots/BotProactive");
    const held = recent.root.root.findAllByProps({ title: "Alert held" });
    assert.equal(held.length, 2);
    assert.equal(held[1]!.props.onPress, undefined);
    held[0]!.props.onPress?.();
    await recent.unmount();
    const experimental = await screen("settings/Experimental");
    experimental.root.root.findAllByProps({ title: "Daily upkeep limit" })[0]?.props.onPress();
    await experimental.unmount();
    const picker = await screen("bots/BotLearning");
    if (role === "owner") {
      assert.deepEqual(pushed, [upkeepLimitHref(bot.id), upkeepLimitHref(bot.id)]);
      assert.deepEqual(calls[0], ["secondary", "botLearning", "b"]);
      const menu = () => picker.root.root.findByType("ChoiceMenu");
      await act(async () => menu().props.onChange("1"));
      assert.deepEqual(calls[1], ["secondary", "setBotLearning", "b", { upkeepLimit: 1 }]);
      assert.equal(menu().props.value, "0.75", "failed save restores the confirmed limit");
    } else {
      assert.deepEqual(pushed, []);
      assert.deepEqual(calls, []);
    }
    await picker.unmount();
  }
});
