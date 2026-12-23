import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement as el } from "react";
import { MODE_LABELS, projectBlock, sortedProjects } from "../src/features/bots/projectAccess";
import type { Bot, ChatSummary, Preferences, Project } from "../src/link/types";
import { scopeId } from "../src/state/unified";
import { mount, phoneModule } from "./render-phone";

const stub = (name: string) => ({ children, ...props }: Record<string, unknown>) =>
  el(name, props, children as never);

function loadChatProject({ api = {}, isCurrent = () => true, alert = (..._args: unknown[]) => {} } = {}) {
  const mod = phoneModule("../src/features/chat/ChatProject.tsx", {
    "@react-native-menu/menu": { MenuView: stub("MenuView") },
    "lucide-react-native": {
      ChevronDown: stub("ChevronDown"),
      FolderKanban: stub("FolderKanban"),
      X: stub("X"),
    },
    "react-native": {
      ActivityIndicator: stub("ActivityIndicator"),
      Alert: { alert },
      ScrollView: stub("ScrollView"),
      StyleSheet: { hairlineWidth: 0.5 },
      View: stub("View"),
    },
    "@/features/bots/projectAccess": { MODE_LABELS, projectBlock, sortedProjects },
    "@/state/hooks": { useCapability: () => true },
    "@/state/link": { api, boundApi: () => ({ api, isCurrent }), attempt: (p: Promise<unknown>) => p },
    "@/ui": {
      Markdown: stub("Markdown"),
      radius: { pill: 999, lg: 12 },
      space: { xs: 4, sm: 8, md: 12 },
      T: stub("T"),
      Tap: stub("Tap"),
      useTheme: () => ({
        colors: { line: "#ddd", surface: "#fff", muted: "#666", faint: "#999", danger: "#f00" },
      }),
    },
  });
  return mod as {
    runProjectChoice: typeof import("../src/features/chat/ChatProject").runProjectChoice;
    ProjectPill: (props: {
      chat: ChatSummary;
      projects: Project[] | undefined;
      settings: Preferences | undefined;
      bots: Map<string, Bot>;
    }) => ReturnType<typeof el>;
  };
}

const bot: Bot = { id: "alfie", name: "Alfie", role: "Head of Orchestration", instructions: "", face: "" };
const project: Project = {
  id: "p1",
  name: "Botkins",
  folder: "/srv/hermes/workspace/Botkins",
  folders: ["/srv/hermes/workspace/Botkins", "/srv/hermes/workspace/botkins-website"],
  todos: [],
  lastUsed: 1,
  createdAt: 1,
};

test("ProjectPill shows only the selected project name and keeps mode/folder in the menu", async () => {
  const { ProjectPill } = loadChatProject();
  const chat: ChatSummary = {
    id: "c1",
    botId: "alfie",
    title: "New chat",
    time: 1,
    count: 0,
    projectId: "p1",
    folder: "/srv/hermes/workspace/Botkins",
    mode: "yolo",
  };
  const { root, unmount } = await mount(
    el(ProjectPill, {
      chat,
      projects: [project, { ...project, id: scopeId("other", project.id) }],
      settings: undefined,
      bots: new Map([[bot.id, bot]]),
    }),
  );
  try {
    const text = root.root.findByType("T" as never);
    assert.equal(text.props.children, "Botkins");
    const button = root.root.findByProps({ accessibilityRole: "button" });
    assert.equal(button.props.accessibilityLabel, "Project, Botkins");
    assert.equal(button.props.style.maxWidth, "100%");
    const menu = root.root.findByType("MenuView" as never);
    assert.deepEqual(menu.props.actions[0].subactions.map((a: { id: string }) => a.id), ["project:", "project:p1"]);
    assert.deepEqual(
      menu.props.actions.map((a: { id: string }) => a.id),
      ["project", "mode", "folder"],
    );
    const mode = menu.props.actions[1];
    assert.equal(mode.subtitle, "Auto-approve");
    assert.equal(mode.subactions.find(item => item.state === "on").subtitle, "Runs commands without asking.");
    const folders = menu.props.actions[2].subactions;
    assert.equal(folders.find(item => item.state === "on").subtitle, "Channel default");
  } finally {
    await unmount();
  }
});

test("a topic channel cannot be moved into a project", async () => {
  const { ProjectPill, runProjectChoice } = loadChatProject();
  const chat: ChatSummary = { id: "c2", botId: "alfie", title: "Trips", time: 1, count: 0, topicChannel: { purpose: "Plan travel" } };
  const { root, unmount } = await mount(el(ProjectPill, { chat, projects: [project], settings: undefined, bots: new Map([[bot.id, bot]]) }));
  try {
    assert.equal(root.toJSON(), null);
    assert.equal(runProjectChoice(chat, "project:p1"), false);
  } finally {
    await unmount();
  }
});

test("changing approval in a project waits for confirmation and never applies to a replacement computer", async () => {
  const calls: unknown[][] = [];
  const api = {
    updateProject: async (...args: unknown[]) => { calls.push(["project", ...args]); },
    setChatProject: async (...args: unknown[]) => { calls.push(["thread", ...args]); },
  };
  let current = true;
  let accept: () => void;
  const { runProjectChoice } = loadChatProject({ api, isCurrent: () => current,
    alert: (_title, message, buttons) => {
      assert.match(String(message), /default for new threads/);
      accept = (buttons as { onPress: () => void }[])[1].onPress;
    },
  });
  const chat = { id: "thread", botId: bot.id, title: "Notes", time: 1, count: 0, projectId: project.id };
  assert.equal(runProjectChoice(chat, "mode:yolo", true), true);
  assert.deepEqual(calls, []);
  current = false;
  accept!();
  assert.deepEqual(calls, []);
  current = true;
  runProjectChoice(chat, "mode:yolo", true);
  accept!();
  await Promise.resolve();
  assert.deepEqual(calls, [["project", project.id, { mode: "yolo" }], ["thread", chat.id, project.id, "yolo"]]);
});

test("ProjectPill shows prompt label when no project is selected", async () => {
  const { ProjectPill } = loadChatProject();
  const chat: ChatSummary = {
    id: "c2",
    botId: "alfie",
    title: "New chat",
    time: 1,
    count: 0,
  };
  const { root, unmount } = await mount(
    el(ProjectPill, {
      chat,
      projects: [project],
      settings: undefined,
      bots: new Map([[bot.id, bot]]),
    }),
  );
  try {
    const text = root.root.findByType("T" as never);
    assert.equal(text.props.children, "Work in a project…");
    const button = root.root.findByProps({ accessibilityRole: "button" });
    assert.equal(button.props.accessibilityLabel, "Work in a project…");
  } finally {
    await unmount();
  }
});
