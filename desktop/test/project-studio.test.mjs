// Focused unit & contract tests for Desktop Studio project workspace.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  STUDIO_TABS,
  projectActivity,
  projectAttention,
  projectDockLabel,
  projectMembers,
  projectTasksSummary,
} from "../src/projectWorkspaceLogic.ts";

const here = dirname(fileURLToPath(import.meta.url));
const NOW = 1_765_000_000_000;
const bot = (id, name, extra = {}) => ({ id, name, role: "Helper", instructions: "", ...extra });
const chat = (id, time, extra = {}) => ({ id, botId: "pip", title: id, time, messages: [], projectId: "p1", ...extra });
const task = (id, status, extra = {}) => ({ id, title: id, body: "", botId: "glory", priority: "normal", status, createdBy: "person", projectId: "p1", createdAt: NOW - 10_000, updatedAt: NOW - 5_000, ...extra });

test("STUDIO_TABS exposes Plan, Threads, Tasks, Files, Activity in order", () => {
  assert.deepEqual(STUDIO_TABS.map((t) => t.id), ["plan", "threads", "tasks", "files", "activity"]);
});

test("projectMembers respects global/project access, excludes hidden bots, puts coordinator first", () => {
  const bots = [
    bot("glory", "Glory", { access: { all: false, projects: ["p1"] } }),
    bot("alfie", "Alfie", { access: { all: false, projects: ["p1"] } }),
    bot("scout", "Scout", { access: { all: false, projects: ["p2"] } }),
    bot("hidden", "Hidden", { hidden: true, access: { all: true, projects: [] } }),
  ];
  assert.deepEqual(projectMembers({ bots, settings: { access: { allBots: false } } }, { id: "p1", coordinator: { botId: "glory" } }).map((b) => b.id), ["glory", "alfie"]);
  assert.deepEqual(projectMembers({ bots, settings: { access: { allBots: true } } }, { id: "p1", coordinator: { botId: "scout" } }).map((b) => b.id), ["scout", "alfie", "glory"]);
});

test("projectAttention ranks pending chat requests, blocked tasks, and review/approval tasks", () => {
  const state = {
    bots: [bot("pip", "Pip"), bot("glory", "Glory")],
    chats: [chat("own", NOW - 3000, { projectChat: true }), chat("other", NOW - 1000, { projectId: "p2" })],
    requests: [{ chatId: "own", botId: "pip", title: "Approve deploy" }, { chatId: "other", botId: "pip", title: "Ignore" }],
    tasks: [
      task("t-review", "review", { title: "Review pricing", gate: { stageId: "spec", kind: "person_approval", waitingOn: [], since: NOW - 500 } }),
      task("t-blocked", "blocked", { title: "Fix build", problem: "Missing token" }),
      task("t-done", "done", { title: "Shipped" }),
      task("e1", "review", { kind: "epic", title: "Epic ignored" }),
    ],
  };
  assert.deepEqual(projectAttention(state, "p1").map((i) => [i.id, i.badge, i.tone]), [
    ["req:own", "Needs you", "warning"],
    ["task:t-blocked", "Blocked", "negative"],
    ["task:t-review", "Needs approval", "warning"],
  ]);
});

test("projectTasksSummary separates epics with progress, sorts by priority, and filters statuses", () => {
  const tasks = [
    task("e1", "working", { kind: "epic", title: "Desktop rebuild" }),
    task("t1", "working", { parentId: "e1", priority: "low", updatedAt: NOW }),
    task("t2", "working", { parentId: "e1", priority: "urgent", updatedAt: NOW - 5000 }),
    task("t3", "done", { parentId: "e1" }),
    task("t4", "archived"),
    task("other", "ready", { projectId: "p2" }),
  ];
  const all = projectTasksSummary(tasks, "p1", "all");
  assert.equal(all.openCount, 2);
  assert.deepEqual(all.epics.map((e) => [e.epic.id, e.done, e.total]), [["e1", 1, 3]]);
  assert.deepEqual(all.visible.map((t) => t.id), ["t2", "t1", "t3"]);
  assert.deepEqual(projectTasksSummary(tasks, "p1", "done").visible.map((t) => t.id), ["t3"]);
});

test("projectActivity merges real cards, runs, tasks, todos, and brief updates chronologically", () => {
  const project = {
    id: "p1",
    todos: [{ id: "td1", text: "Wire tabs", done: true, createdAt: NOW - 9000, doneAt: NOW - 2000 }],
    brief: { text: "# Goals\nShip Studio", updatedAt: NOW - 1000, updatedBy: "pip" },
  };
  const state = {
    bots: [bot("pip", "Pip"), bot("glory", "Glory")],
    chats: [
      chat("own", NOW - 3000, { projectChat: true, messages: [{ role: "assistant", text: "Card", time: NOW - 3000, projectCard: { kind: "thread", state: "finished", title: "Audit CSS", chatId: "th1", botId: "glory", key: "thread:th1", at: NOW - 3000 } }] }),
      chat("th1", NOW - 4000, { title: "Audit CSS", botId: "glory" }),
    ],
    runs: [{ id: "r1", chatId: "th1", title: "Audit CSS", summary: "Checked sheets", status: "Done", time: NOW - 4500, finished: NOW - 4000, speakers: ["glory"] }],
    tasks: [task("t1", "review", { title: "Build Studio", history: [{ at: NOW - 500, by: "glory", byName: "Glory", from: "working", to: "review" }] })],
  };
  const feed = projectActivity(state, project, 30, NOW);
  assert.deepEqual(feed.items.map((i) => i.kind), ["task", "brief", "todo", "card", "run"]);
  assert.deepEqual(projectActivity({ bots: [], chats: [], runs: [], tasks: [] }, { id: "empty", todos: [] }, 30, NOW).items, []);
});

test("projectDockLabel formats project chat and thread headings", () => {
  const bots = [bot("pip", "Pip"), bot("glory", "Glory")];
  assert.deepEqual(projectDockLabel({ projectChat: true, title: "Site", botId: "pip", botIds: ["pip", "glory"] }, bots, "pip"), { heading: "Project chat", subtitle: "Pip coordinates", isProjectChat: true });
  assert.deepEqual(projectDockLabel({ title: "Fix header", botId: "glory", job: { where: "worktree", state: "open", branch: "feat/header", createdAt: NOW } }, bots, "pip"), { heading: "Fix header", subtitle: "Glory · feat/header", isProjectChat: false });
});

test("ProjectWorkspace keeps ChatView mounted, preserves exports, and honors stock tokens + reduced motion", () => {
  const tsx = readFileSync(join(here, "../src/ProjectWorkspace.tsx"), "utf8");
  const css = readFileSync(join(here, "../src/project-workspace.css"), "utf8");
  assert.match(tsx, /export default function ProjectWorkspace\b/);
  assert.match(tsx, /export function AgentPicker\b/);
  assert.match(tsx, /export type ProjectDetailsSection\b/);
  assert.match(tsx, /<div className="studio-chat-body">\{children\}<\/div>/);
  assert.doesNotMatch(tsx, /Coast weekend|Gull Inn|Packing list/i);
  assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)/);
  assert.doesNotMatch(css, /#[0-9a-fA-F]{3,8}\b/);
});
