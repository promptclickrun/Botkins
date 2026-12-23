// Settings › Team › a role: each permission is one row that says what it gives and opens in place, and
// a smaller role says what it stops before it is saved (src/features/settings/team/RoleEditor.tsx).
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { act } from "react-test-renderer";
import * as teamState from "../src/state/team";
import { mount, phoneModule } from "./render-phone";

test("a role's permissions open in place, and a change to a role in use says what it stops", async (t) => {
  const saved: { perms: Record<string, string[]> }[] = [];
  const role = { id: "r_1", name: "Friends", perms: { agents: ["view", "chat"], chats: ["view"] }, bots: "all", pages: [], workflows: [] };
  const team = { roles: [role], groups: [{ id: "g_1", name: "Friends", roleId: "r_1" }], members: [{ id: "m_1", groupId: "g_1" }] };
  const { default: RoleEditor } = phoneModule("../src/features/settings/team/RoleEditor", {
    "expo-crypto": {}, "expo-router": { router: { back() {} }, useLocalSearchParams: () => ({ id: "r_1" }) }, "lucide-react-native": { ChevronDown: "ChevronDown" },
    "react-native": { Alert: { alert() {} }, View: "View" },
    "@/state/hooks": { useBots: () => [], useOnline: () => true, useCapability: () => true, usePart: (key: string) => (key === "team" ? team : []) },
    "@/state/link": { attempt: (work: unknown) => work, api: { "link.team.saveRole": async (next: { perms: Record<string, string[]> }) => { saved.push(next); return true; }, wikiTree: async () => ({ pages: [] }) } },
    "@/state/team": teamState,
    "@/ui": { BotAvatar: "BotAvatar", Button: "Button", EmptyState: "EmptyState", Field: "Field", Group: "Group", Label: "Label", Row: "Row", Segmented: "Segmented", Sheet: "Sheet", space: {}, T: "T", useTheme: () => ({ colors: {} }) },
  });
  const screen = await mount(createElement(RoleEditor));
  t.after(screen.unmount);
  const root = screen.root.root;
  const rows = () => root.findAll((node) => String(node.type) === "Row");
  const row = (title: string) => rows().find((node) => node.props.title === title)!;
  const says = (words: string) => root.findAll((node) => String(node.type) === "T" && node.props.children === words).length > 0;
  const scope = teamState.roleScopes(true, true).find((item) => item.id === "chats")!;
  const read = teamState.actionLabel("chats", "view");

  // Closed, every permission is there with what it gives, and no switch is.
  for (const item of teamState.roleScopes(true, true)) assert.ok(row(item.label), item.label);
  assert.equal(row(scope.label).props.subtitle, read);
  assert.ok(rows().some((node) => node.props.subtitle === "None"));
  assert.equal(says(teamState.reductionHelp), false);

  await act(async () => { row(scope.label).props.onPress(); });
  assert.equal(row(scope.label).props.subtitle, teamState.scopeHelp.chats);
  const shown = rows().filter((node) => node.props.onToggle).map((node) => node.props.title);
  for (const action of scope.actions) assert.ok(shown.includes(teamState.actionLabel("chats", action)), action);
  await act(async () => { row(read).props.onToggle(false); });
  assert.ok(says(teamState.reductionHelp), "one member uses the role");
  await act(async () => { root.find((node) => String(node.type) === "Sheet").props.onAction(); });
  assert.deepEqual(saved[0].perms.chats, []);
  assert.deepEqual(saved[0].perms.agents, ["view", "chat"]);
});
