// The phone's real-time computer use and Default computer-use model ("computer-use-model-v1"):
// the computer's own page shows what runs and changes only that computer; Settings search and the
// defaults picker offer the model only to the owner of a computer that supports it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement as el } from "react";
import { directory, settingsResults } from "../src/features/settings/directory";
import { mount, phoneModule } from "./render-phone";

const CAP = "computer-use-model-v1";
const decision = { provider: "openrouter", model: "example/decision" };
const vision = { id: "vision-1", name: "Vision One", provider: "copilot", available: true, efforts: [], vision: true };
const views: Record<string, any> = {};
const view = (settings: object, capabilities = [CAP], extra: object = {}) =>
  ({ link: "online", parts: { settings, meta: { capabilities, you: { kind: "owner" } } }, ...extra });

function load(calls: unknown[][], models: unknown[] = [vision]) {
  const ui = new Proxy({}, { get: (_t, name: string) => (name === "useTheme" ? () => ({ colors: {} }) : name === "space" ? { xs: 1, sm: 2, md: 3 } : name) });
  return phoneModule("../src/features/settings/HostComputerUse", {
    "lucide-react-native": new Proxy({}, { get: () => "Icon" }),
    "react-native": { View: "View" },
    "@/ui": ui,
    "@/state/hooks": { useModelsFor: () => ({ value: models }), useProvidersFor: () => ({ value: [{ id: "copilot", default: true }] }) },
    "@/features/models/shared": {
      defaultProviderOf: () => "copilot",
      describeChoice: (choice: { model: string; provider?: string } | undefined, list: typeof vision[]) => {
        const model = list.find((m) => m.id === choice?.model && m.provider === choice?.provider);
        return { model, label: model?.name ?? choice?.model ?? "Default" };
      },
    },
    "@/state/link": {
      callHost: async (...args: unknown[]) => void calls.push(args),
      attempt: async (work: Promise<unknown>) => work,
    },
    "./useFleet": { useHostView: (id: string) => views[id] },
  });
}

async function page(serverId: string, calls: unknown[][], opened: string[] = [], models?: unknown[]) {
  const { HostComputerUse } = load(calls, models);
  const mounted = await mount(el(HostComputerUse, { serverId, name: "Studio", open: (to: string) => opened.push(to) }));
  const rows = () => mounted.root.root.findAll((node) => node.type === "Row");
  const row = (title: string) => rows().find((node) => node.props.title === title);
  const text = () => mounted.root.root.findAll((node) => node.type === "T").map((node) => String(node.props.children)).join("\n");
  return { ...mounted, row, rows, text };
}

test("off, members and computers without Computer use show nothing; an older computer says to update", async (t) => {
  views.off = view({ computerUse: false, realtimeComputerUse: true });
  views.member = view({ computerUse: true }, [], {}); views.member.parts.meta.you = { kind: "member", memberId: "m" };
  views.old = view({ computerUse: true }, []);
  for (const id of ["off", "member"]) {
    const shown = await page(id, []);
    t.after(shown.unmount);
    assert.equal(shown.root.toJSON(), null, id);
  }
  const old = await page("old", []);
  t.after(old.unmount);
  assert.equal(old.row("Real-time computer use"), undefined);
  assert.match(old.text(), /Update Studio to use real-time computer use\./);
});

test("without a Decision model real-time can't turn on, says why and links to it", async (t) => {
  views.a = view({ computerUse: true });
  const calls: unknown[][] = [];
  const opened: string[] = [];
  const shown = await page("a", calls, opened);
  t.after(shown.unmount);
  assert.equal(shown.row("Mode")!.props.value, "Standard");
  const live = shown.row("Real-time computer use")!;
  assert.equal(live.props.toggled, false);
  assert.equal(live.props.disabled, true);
  assert.equal(live.props.subtitle, "Choose a Decision model first.");
  assert.equal(shown.row("Default computer-use model")!.props.subtitle, "Current chat's model", "no default: it says it inherits");
  assert.match(shown.text(), /current chat's model when none is set/);
  await act(async () => shown.row("Choose a Decision model")!.props.onPress());
  await act(async () => shown.row("Default computer-use model")!.props.onPress());
  assert.deepEqual(opened, ["decision", "model"]);
  assert.deepEqual(calls, []);
});

test("with a Decision model it turns on over that computer's link, then names the live mode and model", async (t) => {
  views.b = view({ computerUse: true, decisionModel: decision, computerUseModel: { model: "vision-1", provider: "copilot" } });
  const calls: unknown[][] = [];
  const shown = await page("b", calls);
  t.after(shown.unmount);
  assert.match(shown.row("Default computer-use model")!.props.subtitle, /^Vision One/);
  await act(async () => shown.row("Real-time computer use")!.props.onToggle(true));
  assert.deepEqual(calls, [["b", "setPreferences", { realtimeComputerUse: true }]]);
  views.c = view({ computerUse: true, realtimeComputerUse: true, decisionModel: decision });
  const live = await page("c", []);
  t.after(live.unmount);
  assert.equal(live.row("Mode")!.props.value, "Real-time");
  assert.match(live.row("Mode")!.props.subtitle, /Standard control is paused/);
  assert.equal(live.row("Real-time computer use")!.props.disabled, false, "turning off is always allowed");
});

test("an unavailable saved model stays saved and says computer use stops rather than switching", async (t) => {
  views.d = view({ computerUse: true, decisionModel: decision, computerUseModel: { model: "retired", provider: "copilot" } });
  const shown = await page("d", [], [], [vision]);
  t.after(shown.unmount);
  assert.match(shown.row("Default computer-use model")!.props.subtitle, /^retired · Unavailable\. Computer use stops instead of switching models\./);
  assert.equal(shown.row("Real-time computer use")!.props.disabled, true);
});

test("Settings search and defaults offer the computer-use model only to the owner of a supporting computer", () => {
  const owner = { owner: true, agents: true, manage: true, chat: true, tools: true, skills: true, ios: true, quiet: true, access: true, capabilities: [CAP] };
  const find = (pages: ReturnType<typeof directory>) => settingsResults(pages, "computer use model")[0]?.rows.find((row) => row.key.includes("computerUse"))?.href;
  assert.deepEqual(find(directory(owner)), { pathname: "/chat/model", params: { scope: "computerUse" } });
  assert.equal(find(directory({ ...owner, owner: false })), undefined, "a member with manage rights");
  assert.equal(find(directory({ ...owner, capabilities: [] })), undefined, "an older computer");
});
