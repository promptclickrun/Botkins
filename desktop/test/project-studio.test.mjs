// Focused unit & contract tests for Desktop Studio project workspace.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  STUDIO_TABS,
  gateReasonLabel,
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

test("projectAttention matches the Tasks Inbox: only what waits on this person, never bot-reviewed tasks", () => {
  const owner = { kind: "person", id: "owner" };
  const state = {
    bots: [bot("pip", "Pip"), bot("glory", "Glory")],
    chats: [chat("own", NOW - 3000, { projectChat: true }), chat("other", NOW - 1000, { projectId: "p2" })],
    requests: [{ id: "r1", chatId: "own", botId: "pip", title: "Approve deploy", time: NOW - 100 }, { id: "r2", chatId: "other", botId: "pip", title: "Other project" }],
    tasks: [
      task("t-gate", "review", { title: "Ship it", gate: { stageId: "ship", kind: "merged", waitingOn: [owner], since: NOW - 500, reason: "bring_in" } }),
      task("t-bot-review", "review", { title: "Bot reviews this", reviewerBotId: "pip" }),
      task("t-bot-gate", "review", { title: "Waits on a bot", reviewers: [{ kind: "bot", id: "pip" }], gate: { stageId: "review", kind: "reviewers_all", waitingOn: [{ kind: "bot", id: "pip" }], since: NOW - 500 } }),
      task("t-blocked", "blocked", { title: "Fix build", problem: "Missing token" }),
      task("t-mine", "ready", { title: "Write copy", botId: null, assignee: owner }),
      task("t-done", "done", { title: "Shipped" }),
      task("t-other", "blocked", { projectId: "p2" }),
    ],
  };
  const items = projectAttention(state, "p1");
  assert.deepEqual(items.map((i) => [i.id, i.badge, i.tone]), [
    ["req:r1", "Needs you", "warning"],
    ["review:t-gate", "Review", "warning"],
    ["blocked:t-blocked", "Blocked", "negative"],
    ["assigned:t-mine", "Assigned to you", "warning"],
  ]);
  assert.match(items[1].subtitle, /Ready to bring in/);
  assert.doesNotMatch(items.map((i) => i.subtitle).join(" "), /bring_in|setup/);
  // A team member sees only what waits on them.
  const member = { ...state, team: { me: { memberId: "m1" } } };
  assert.deepEqual(projectAttention(member, "p1").map((i) => i.id), []);
});

test("gateReasonLabel turns gate codes into words", () => {
  assert.equal(gateReasonLabel({ reason: "bring_in", kind: "merged" }), "Ready to bring in");
  assert.equal(gateReasonLabel({ reason: "setup", kind: "person_approval" }), "Worktree setup needs approval");
  assert.equal(gateReasonLabel({ kind: "person_approval" }), "Waiting for approval");
  assert.equal(gateReasonLabel(undefined), "");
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
    runs: [
      { id: "r1", chatId: "th1", title: "Audit CSS", summary: "Checked sheets", status: "Done", time: NOW - 4500, finished: NOW - 4000, speakers: ["glory"] },
      { id: "r2", chatId: "th1", title: "Crashed", status: "Needs you", ending: "failed", time: NOW - 6000, finished: NOW - 6000 },
    ],
    tasks: [task("t1", "review", { title: "Build Studio", history: [{ at: NOW - 500, by: "glory", byName: "Glory", from: "working", to: "review" }] })],
  };
  const feed = projectActivity(state, project, 30, NOW);
  assert.deepEqual(feed.items.map((i) => i.kind), ["task", "brief", "todo", "card", "run", "run"]);
  assert.equal(feed.items.find((i) => i.id === "run:r2").badge.label, "Failed", "a failed ending outranks a Needs you status");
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
  assert.doesNotMatch(tsx, /<header\b/, "style.css sizes every bare <header> as the app's 52px top bar");
  assert.doesNotMatch(tsx, /<main\b/, "app.tsx already renders the page's <main>");
  assert.doesNotMatch(tsx, /^const api = window\.botkins/m, "read window.botkins inside handlers");
  assert.doesNotMatch(css, /@media \(max-width: 980px\)/, "container-measured narrow is the only split/drawer switch");
  assert.doesNotMatch(tsx, /Coast weekend|Gull Inn|Packing list/i);
  assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)/);
  assert.doesNotMatch(css, /#[0-9a-fA-F]{3,8}\b/);
});
