// Projects in Work: the chats "Add existing chat" offers, moving a started chat, and the artifacts a
// project keeps ("project-artifacts-v1": the link's shapes and policy, and the demo end to end).
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { LinkHost } from "../link-host/index.mjs";
import { remoteArgs, REMOTE_METHODS } from "../link-host/methods.mjs";
import { MockBackend } from "../link-host/mock-backend.mjs";
import { TEAM_METHODS, authorize } from "../link-host/team.mjs";
import { addableChats, artifactCount } from "../src/features/projects/logic";
import { type FetchLike, LinkClient, pair } from "../src/link/client";
import type { Artifact, ArtifactPage, ChatSummary, Project, ProjectChanges } from "../src/link/types";

const real = fetch as unknown as FetchLike;
const folders: string[] = [];
after(() => {
  for (const folder of folders) rmSync(folder, { recursive: true, force: true });
});
const chat = (id: string, more: Partial<ChatSummary> = {}): ChatSummary => ({ id, botId: "mira", title: id, time: 1, count: 2, ...more });

test("Add a chat offers ordinary chats that are not in the project, newest first", () => {
  const projects = [{ id: "p1", name: "Launch" }, { id: "p2", name: "Garden" }];
  const chats = [
    chat("here", { projectId: "p1", time: 50 }),
    chat("free", { time: 10 }),
    chat("Seed order", { projectId: "p2", time: 30 }),
    chat("group", { botIds: ["mira", "patch"], time: 20 }),
    chat("topic", { topicChannel: { purpose: "Plan our trips" }, time: 99 }),
    chat("garden", { projectChat: true, projectId: "p2", time: 99 }),
    chat("archived", { archived: true, time: 99 }),
    chat("panel", { panelId: "x", time: 98 }),
    chat("routine", { schedules: [{ id: "s", routine: true } as never], time: 97 }),
  ];
  const offered = addableChats(chats, { id: "p1" }, projects);
  assert.deepEqual(offered.map((row) => row.chat.id), ["Seed order", "group", "free"]);
  // A chat in another project says where it is; adding moves it.
  assert.equal(offered[0].inProject, "Garden");
  assert.equal(offered[2].inProject, undefined);
  // A project with a folder takes no group chat.
  assert.deepEqual(addableChats(chats, { id: "p1", folder: "/Users/demo/launch" }, projects).map((row) => row.chat.id), ["Seed order", "free"]);
  // Search reads the title and the bot's name.
  assert.deepEqual(addableChats(chats, { id: "p1" }, projects, "seed").map((row) => row.chat.id), ["Seed order"]);
  assert.deepEqual(addableChats(chats, { id: "p1" }, projects, "MIRA", () => "Mira").length, 3);
  assert.deepEqual(addableChats(chats, { id: "p1" }, projects, "nothing like it"), []);
  assert.equal(artifactCount(0), "Nothing attached yet.");
  assert.equal(artifactCount(1), "1 artifact");
  assert.equal(artifactCount(12), "12 artifacts");
});

test("the link takes a project's artifact calls by id and reserves adding and removing for the owner", () => {
  for (const method of ["addProjectArtifact", "removeProjectArtifact", "projectArtifacts"]) {
    assert.ok(REMOTE_METHODS.has(method), method);
    assert.deepEqual(TEAM_METHODS[method], method === "projectArtifacts" ? ["projects", "files"] : "owner", method);
  }
  assert.deepEqual(remoteArgs("addProjectArtifact", ["p1", "a1", { extra: true }]), ["p1", "a1"]);
  assert.deepEqual(remoteArgs("removeProjectArtifact", ["p1", "a1"]), ["p1", "a1"]);
  assert.deepEqual(remoteArgs("projectArtifacts", ["p1", "a1"]), ["p1"]);
  assert.throws(() => remoteArgs("projectArtifacts", [{ id: "p1" }]), /Unknown project/);
  assert.throws(() => remoteArgs("addProjectArtifact", ["p1"]), /no longer exists/);
  assert.throws(() => remoteArgs("addProjectArtifact", ["p1", "x".repeat(5000)]), /no longer exists/);
  assert.throws(() => remoteArgs("addProjectArtifact", ["p".repeat(300), "a1"]), /Unknown project/);
});

async function demo() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "botkins-projects-")));
  folders.push(dir);
  const backend = new MockBackend({ speed: 0.01 });
  const link = new LinkHost({ dir, backend, port: 0, extraHosts: ["127.0.0.1"], relay: false });
  await link.setEnabled(true);
  const paired = await pair(real, { hosts: ["127.0.0.1:" + link.port], code: link.startPairing().code }, { name: "Owner phone", platform: "ios" });
  const client = new LinkClient(paired, { fetch: real, onParts() {}, onState() {} });
  return { backend, call: <T,>(method: string, ...args: unknown[]) => client.call<T>(method, ...args), stop: async () => (client.stop(), await link.stop()) };
}

test("a menu requests project totals over the link without downloading the changed files", async () => {
  const { backend, call, stop } = await demo();
  try {
    const { id, folder } = backend.state.projects[0] as Project;
    const totals = await call<ProjectChanges>("projectChanges", id, folder, "counts");
    const full = await call<ProjectChanges>("projectChanges", id, folder);
    assert.ok(full.repo && full.files.length > 0);
    assert.deepEqual(totals, { ...full, files: [] });
  } finally {
    await stop();
  }
});

test("the demo keeps a project's artifacts: attach, list, move to the front, remove", async () => {
  const { backend, call, stop } = await demo();
  try {
    assert.ok(backend.capabilities.includes("project-artifacts-v1"));
    const project = backend.state.projects[0] as Project;
    const bot = backend.artifacts[0].item.botId;
    const page = await call<ArtifactPage>("artifacts.list", { botId: bot });
    const [first, second] = page.items as Artifact[];
    assert.deepEqual(await call("addProjectArtifact", project.id, first.id), [first.id]);
    assert.deepEqual(await call("addProjectArtifact", project.id, second.id), [second.id, first.id]);
    // One that is there moves to the front.
    assert.deepEqual(await call("addProjectArtifact", project.id, first.id), [first.id, second.id]);
    const listed = await call<{ items: Artifact[] }>("projectArtifacts", project.id);
    assert.deepEqual(listed.items.map((item) => item.id), [first.id, second.id]);
    assert.equal(listed.items[0].name, first.name);
    await assert.rejects(call("addProjectArtifact", project.id, "not-an-artifact"), /no longer exists/);
    await assert.rejects(call("projectArtifacts", "no-such-project"), /Unknown project/);
    assert.deepEqual(await call("removeProjectArtifact", project.id, first.id), [second.id]);
    // Removing one that isn't attached is no error; the last one leaves no list behind.
    assert.deepEqual(await call("removeProjectArtifact", project.id, first.id), [second.id]);
    assert.deepEqual(await call("removeProjectArtifact", project.id, second.id), []);
    assert.equal(project.artifacts, undefined);
  } finally {
    await stop();
  }
});

test("the demo moves a started chat into a project even when its folder changes", async () => {
  const { backend, call, stop } = await demo();
  try {
    const started = backend.state.chats.find((item: any) => item.messages.length > 0 && !item.projectId);
    const plain = backend.state.projects.find((item: any) => !item.folder) ?? backend.state.projects[backend.state.projects.push({ id: "p-plain", name: "Plain", todos: [], lastUsed: 1, createdAt: 1 }) - 1];
    await call("setChatProject", started.id, plain.id, "default");
    assert.equal(started.projectId, plain.id);
    await call("setChatProject", started.id, null);
    assert.equal(started.projectId, undefined);
    const withFolder = backend.state.projects.find((item: any) => item.folder);
    if (withFolder) await call("setChatProject", started.id, withFolder.id, "default");
  } finally {
    await stop();
  }
});

test("folder edits, chat folder, clone and mode changes are owner-only", async () => {
  for (const method of ["editProjectFolder", "setChatFolder", "chatProjectFolder", "cloneProjectRepository", "updateProject", "setChatProject", "startProjectChat"]) {
    assert.ok(REMOTE_METHODS.has(method));
    assert.equal(TEAM_METHODS[method], "owner");
    const team = { groups: [{ id: "g", roleId: "r" }], roles: [{ id: "r" }] };
    assert.equal(authorize({ kind: "member", groupId: "g" }, team, method), "Only the owner can do that.");
    assert.equal(authorize({ kind: "owner" }, team, method), "");
  }
  const { call, backend, stop } = await demo();
  try {
    const id = await call<string>("cloneProjectRepository", "owner/website");
    const project = backend.state.projects.find((p: Project) => p.id === id);
    const path = "/Users/demo/Code/mobile";
    await call("editProjectFolder", id, "add", path);
    await call("updateProject", id, { mode: "plan" });
    const chat = backend.chat(await call<string>("startProjectChat", ["bot-mira"], id));
    assert.equal(chat.mode, "plan");
    await call("setChatFolder", chat.id, path);
    assert.equal(chat.folder, path);
    await call("editProjectFolder", id, "default", path);
    assert.equal(project.folder, path);
    assert.equal(chat.folder, undefined);
  } finally {
    await stop();
  }
});

test("a project's notebook is the owner's alone, and the link cuts each call to its shape", async () => {
  const team = { groups: [{ id: "g", roleId: "r" }], roles: [{ id: "r" }] };
  for (const method of ["projectNotebook", "saveProjectNote", "resolveProjectNote"]) {
    assert.ok(REMOTE_METHODS.has(method), method);
    assert.equal(TEAM_METHODS[method], "owner", method);
    assert.equal(authorize({ kind: "member", groupId: "g" }, team, method), "Only the owner can do that.");
  }
  assert.deepEqual(remoteArgs("projectNotebook", ["p1"]), ["p1"]);
  assert.deepEqual(remoteArgs("projectNotebook", ["p1", { view: "journal", kind: "decision", cursor: "3", limit: 10, history: "n_1", extra: 1 }]), ["p1", { view: "journal", kind: "decision", history: "n_1", cursor: "3", limit: 10 }]);
  assert.throws(() => remoteArgs("projectNotebook", ["p1", { view: "everything" }]), /overview, journal or wiki/);
  assert.throws(() => remoteArgs("projectNotebook", ["p1", { limit: 500 }]), /1 to 100/);
  // The author is never the caller's to say: anything but the note's own facts is dropped.
  assert.deepEqual(remoteArgs("saveProjectNote", ["p1", { kind: "finding", text: "Found it", topic: "Parser", author: "bot", by: "Mira", botId: "b1", suggestWiki: true }]), ["p1", { kind: "finding", text: "Found it", topic: "Parser", suggestWiki: true }]);
  assert.throws(() => remoteArgs("saveProjectNote", ["p1", { kind: "rumor", text: "x" }]), /kind is one of/);
  assert.throws(() => remoteArgs("saveProjectNote", ["p1", { kind: "finding", text: "x".repeat(601) }]), /under 600/);
  assert.throws(() => remoteArgs("saveProjectNote", ["p1", { kind: "finding", text: "x", topic: "t".repeat(121) }]), /120 characters/);
  assert.deepEqual(remoteArgs("resolveProjectNote", ["p1", "n_1", "Fixed", "extra"]), ["p1", "n_1", "Fixed"]);
  assert.deepEqual(remoteArgs("resolveProjectNote", ["p1", "n_1"]), ["p1", "n_1"]);
  assert.throws(() => remoteArgs("resolveProjectNote", [{ id: "p1" }, "n_1"]), /Unknown project/);

  const { backend, call, stop } = await demo();
  try {
    assert.ok(backend.capabilities.includes("project-notebook-v1"));
    const project = backend.state.projects[0] as Project;
    type Page = { notes: { id: string; kind: string; author: string; by: string; resolved?: object; replaces?: string }[]; next?: string; pages?: unknown[] };
    const overview = await call<Page>("projectNotebook", project.id);
    assert.equal(overview.notes[0].kind, "blocker");
    assert.ok(overview.notes.every((note) => !note.resolved));
    const written = await call<Page["notes"][number]>("saveProjectNote", project.id, { kind: "decision", text: "Ship on Monday.", author: "bot" });
    assert.deepEqual([written.author, written.by], ["person", "You"]);
    const journal = await call<Page>("projectNotebook", project.id, { view: "journal", limit: 2 });
    assert.equal(journal.notes[0].id, written.id);
    assert.equal(journal.next, "2");
    const resolved = await call<Page["notes"][number]>("resolveProjectNote", project.id, written.id, "Moved to Tuesday.");
    assert.ok(resolved.resolved);
    assert.ok(!(await call<Page>("projectNotebook", project.id)).notes.some((note) => note.id === written.id));
    assert.ok(Array.isArray((await call<Page>("projectNotebook", project.id, { view: "wiki" })).pages));
    await assert.rejects(call("resolveProjectNote", project.id, "n_nothing"), /no note with that id/);
  } finally {
    await stop();
  }
});
