// Botkins runs on its own harness: the phone offers no other, even for an older computer that still runs one.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import type { HarnessStatus } from "../src/link/types";
import { CONTROLS } from "../src/features/settings/controls";
import { directory } from "../src/features/settings/directory";
import { mount, phoneModule } from "./render-phone";

const OTHERS = /what runs your bots|other harnesses|harness engine|botkins legacy|provider default|copilot|\bpi\b|switch back/i;
const owner = { owner: true, agents: true, manage: true, chat: true, tools: true, skills: true, ios: true, quiet: true, access: true, capabilities: ["claude-artifacts-v1"] };

test("Tools and context offers no harness choice, and a change never touches the saved one", async (t) => {
  const saved = { codeMode: true, cacheWarming: false, toolLoading: "auto", modelMeter: "auto", longPromptCache: true, toolCallTimeoutMinutes: 15 };
  const names = ["Keep chats warm", "Tool loading", "Code Mode", "Keep prompt cache longer", "Model meter", "Stop a tool that runs longer than"];
  const draw = async (settings: object) => {
    const sent: object[] = [];
    // Only setPreferences exists: asking the computer for its harnesses would throw.
    const { default: ToolsAndContext } = phoneModule("../src/features/settings/ToolsAndContext", {
      "@/state/hooks": { useSettings: () => settings },
      "@/state/link": { api: { setPreferences: async (patch: object) => { sent.push(patch); } }, attempt: (work: Promise<unknown>) => work },
      "@/ui": { Group: "Group", Loading: "Loading", More: "More", Page: "Page", Row: "Row" },
      "./Chat": { ChoiceMenu: "ChoiceMenu" }, "./Settings": { DirectoryRows: "DirectoryRows" }, "./directory": { directory: () => [], destinations: () => [] },
      "./SettingsGate": { useSettingsAccess: () => owner }, "./shared": { useHeld: (value: unknown) => [value, (_: object, save: () => void) => save()] },
    });
    const screen = await mount(createElement(ToolsAndContext));
    t.after(screen.unmount);
    const rows = screen.root.root.findAll((node) => (node.type as unknown) === "Row" || (node.type as unknown) === "ChoiceMenu");
    return { sent, rows, page: screen.root.root.findByType("Page" as never) };
  };
  for (const running of [{}, { harness: "botkins", harnessEngine: "botkins" }, { harness: "botkins", harnessEngine: "standard" }, { harness: "pi" }, { harness: "copilot" }, { harness: "provider" }]) {
    const { rows, sent, page } = await draw({ ...saved, ...running });
    assert.equal(page.props.title, "Tools and context");
    assert.deepEqual(rows.map((row) => row.props.title), names, JSON.stringify(running));
    assert.doesNotMatch(JSON.stringify(rows.map((row) => row.props)), /harness/i);
    assert.doesNotMatch(JSON.stringify(rows.map((row) => row.props)), OTHERS);
    let up = rows[0].parent;
    while (up && (up.type as unknown) !== "More") up = up.parent;
    assert.equal(up, null, "the cost of Keep chats warm is outside More");
    assert.match(rows[0].props.subtitle, /may cost extra/);
    for (const row of rows) (row.props.onToggle ?? row.props.onChange)(row.props.onToggle ? true : row.props.value);
    assert.deepEqual(sent.flatMap(Object.keys).sort(), Object.keys(saved).sort());
  }
  assert.deepEqual((await draw({ harness: "pi" })).rows, [], "an older computer is offered nothing it doesn't have");
  const row = directory(owner).flatMap((group) => group.rows).find((item) => item.key === "harness")!;
  assert.equal(row.title, "Tools and context");
  assert.equal(row.href, "/settings/harness");
  assert.doesNotMatch(JSON.stringify(row) + CONTROLS.harness.join(" "), OTHERS);
});

test("mock backend omits omp from harnesses and maps incoming omp preferences to botkins", async () => {
  const { MockBackend } = await import("../link-host/mock-backend.mjs");
  const backend = new MockBackend();
  const harnesses = (await backend.call("harnesses", [])) as HarnessStatus[];
  assert.deepEqual(harnesses.map((program) => program.id), ["pi"]);
  await backend.call("setPreferences", [{ harness: "omp" }]);
  assert.equal(backend.state.settings.harness, "botkins");
  assert.equal(backend.state.settings.harnessPicked, false);
  assert.equal(backend.state.settings.codeMode, false);
  await backend.call("setPreferences", [{ codeMode: true }]);
  assert.equal(backend.state.settings.codeMode, true);
  await assert.rejects(backend.call("setPreferences", [{ codeMode: "yes" }]));
  assert.equal(backend.state.settings.cacheWarming, false);
  await backend.call("setPreferences", [{ cacheWarming: true }]);
  assert.equal(backend.state.settings.cacheWarming, true);
  await backend.call("setPreferences", [{ cacheWarming: false }]);
  assert.equal(backend.state.settings.cacheWarming, false);
  await assert.rejects(backend.call("setPreferences", [{ cacheWarming: "yes" }]));
  assert.equal(backend.state.settings.harnessEngine, "botkins");
  assert.notEqual(backend.state.settings.harnessEnginePicked, true);
  assert.equal(backend.state.settings.ompMigrated, true);
  // An older phone still sends the old names; the demo takes them as the computer does.
  await backend.call("setPreferences", [{ harnessEngine: "standard" }]);
  assert.equal(backend.state.settings.harnessEngine, "legacy");
  assert.equal(backend.state.settings.harnessEnginePicked, true);
  await backend.call("setPreferences", [{ harnessEngine: "next" }]);
  assert.equal(backend.state.settings.harnessEngine, "botkins");
  await backend.call("setPreferences", [{ harnessEngine: "legacy" }]);
  assert.equal(backend.state.settings.harnessEngine, "legacy");
  await assert.rejects(backend.call("setPreferences", [{ harnessEngine: "toString" }]), /botkins or legacy/);
  assert.equal(backend.state.settings.harnessEngine, "legacy");
  assert.equal(backend.state.settings.ompMigrated, undefined);
  await backend.call("setPreferences", [{ harness: "omp" }]);
  assert.equal(backend.state.settings.ompMigrated, true);
  await backend.call("setPreferences", [{ ompMigrated: null }]);
  assert.equal(backend.state.settings.ompMigrated, undefined);
  await assert.rejects(backend.call("setPreferences", [{ harness: "unknown" }]), /Choose a harness/);
});
