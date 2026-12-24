// The pages Edit bot opens and a bot's hold menu: what stays in sight, what is said when there is nothing, and that
// revoking and deleting ask first.
import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement as el } from "react";
import { mount, phoneModule } from "./render-phone";

type Any = Record<string, any>;
const names = (own: Any = {}) => new Proxy(own, { get: (kept, key) => Reflect.get(kept, key) ?? (key === "__esModule" ? undefined : String(key)) });
const settle = () => act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); });
const ui = names({ space: {}, brand: {}, useTheme: () => ({ colors: {} }), useTextPrompt: () => ({ ask() {}, node: null }) });

async function show(t: { after(run: () => unknown): void }, element: any) {
  const screen = await mount(element);
  t.after(screen.unmount);
  await settle();
  const all = (type: string) => screen.root.root.findAll((node) => node.type === (type as never));
  const titles = () => all("Row").map((row) => row.props.title);
  return { all, titles, row: (title: string) => all("Row").find((row) => row.props.title === title)!, texts: () => all("T").map((node) => [node.props.children].flat().join("")) };
}

test("Capabilities shows a few skills, never folds one that is off, and says which are off for every bot", async (t) => {
  const calls: unknown[][] = [];
  const skill = (name: string, origin: string) => ({ name, description: "Does " + name, enabled: true, origin });
  const skills = [...Array.from({ length: 8 }, (_, i) => skill("built" + i, "built-in")), skill("mine", "botkins")];
  const bot = { id: "b", name: "Pip", skillsOff: ["built7"], mcpOff: [] as string[] };
  const { default: Capabilities } = phoneModule("../src/features/bots/Capabilities", {
    "expo-router": { router: {}, useLocalSearchParams: () => ({ id: "b" }) }, "lucide-react-native": names(), "react-native": { View: "View" }, "@/ui": ui,
    "@/features/skills/shared": { botSkills: (all: Any[], own: Any, off: string[] = []) => all.map((one) => ({ ...one, enabled: !off.includes(one.name), shared: one })), isBuiltIn: (one: Any) => one.origin === "built-in" },
    "@/state/hooks": { useBot: () => bot, useSkills: () => skills, usePart: (key: string) => (key === "skills" ? { disabled: ["built0"] } : [{ id: "m", name: "Mail", command: "mail", enabled: true }]) },
    "@/state/link": { api: { setBotIntegrations: async (...args: unknown[]) => { calls.push(args); } }, attempt: (work: unknown) => work },
  });
  const page = await show(t, el(Capabilities));
  assert.deepEqual(page.titles(), ["built7", "mine", "built1", "built2", "built3", "built4", "Show all 8", "Mail"]);
  assert.equal(page.row("built7").props.toggled, false);
  assert.ok(page.texts().includes("1 more is switched off in Settings for every bot."));
  await act(async () => page.row("built7").props.onToggle(true));
  assert.deepEqual(calls, [["b", { skillsOff: [] }]]);
  await act(async () => page.row("Show all 8").props.onPress());
  assert.equal(page.titles().filter((title) => title !== "Mail").length, 8);
  await act(async () => page.all("Field")[0]!.props.onChangeText("mail"));
  assert.deepEqual(page.titles(), ["Mail"]);
});

test("a bot's Credential Vault says it asks, lists only grants it has, and asks before it revokes one", async (t) => {
  const calls: unknown[][] = [], alerts: any[][] = [];
  const grant = { id: "g", botId: "b", destination: "shop.example", credentialName: "Shop", policy: "always" };
  const open = (grants: unknown[] | undefined) => {
    const { default: BotCredentials } = phoneModule("../src/features/bots/BotCredentials", {
      "expo-router": { router: { push() {} }, useLocalSearchParams: () => ({ id: "b" }) }, "lucide-react-native": names(), "@/ui": ui, "@/state/time": { ago: () => "now" },
      "react-native": { View: "View", Alert: { alert: (...args: any[]) => alerts.push(args) } }, "@/features/credentials/shared": { useGate: () => "open", GateView: "Gate" },
      "@/state/hooks": { useBot: () => ({ id: "b", name: "Pip" }), usePart: () => undefined },
      "@/state/link": { attempt: (work: Promise<unknown>) => work, api: new Proxy({}, { get: (_, name) => async (...args: unknown[]) => { calls.push([name, ...args]); return name === "link.credentials.grants" ? grants : name === "link.credentials.audit" ? [] : true; } }) },
    });
    return show(t, el(BotCredentials));
  };
  const labels = (page: Awaited<ReturnType<typeof open>>) => page.all("Label").map((node) => node.props.children);
  const none = await open([]);
  assert.ok(!labels(none).includes("Remembered approvals"));
  assert.ok(none.texts().some((text) => text.startsWith("Pip asks before it uses a saved credential.")));
  assert.ok(labels(await open(undefined)).includes("Remembered approvals"), "a list that didn't load is never read as none");
  const held = await open([grant]);
  assert.ok(labels(held).includes("Remembered approvals"));
  assert.ok(held.texts().some((text) => text.includes("except as you chose below")));
  calls.length = 0;
  const revoke = held.row("Shop").props.trailing.props.children[1];
  assert.equal(revoke.props.accessibilityLabel, "Revoke grant for Shop");
  await act(async () => revoke.props.onPress());
  assert.deepEqual(calls, []);
  assert.equal(alerts[0]![0], "Revoke access?");
  await act(async () => alerts[0]![2][1].onPress());
  assert.deepEqual(calls, [["link.credentials.revokeGrant", "g"]]);
});
