// A chat's workspace files on the link ("workspace-files-v1"; docs/link-contract.md, "A chat's
// workspace files"): a read-only browser that starts at the chat's working folder and can go up to the
// top of the disk. Held here: the calls a phone makes, cut to their shape (link-host/methods.mjs); the
// demo computer's made-up disk (it opens at the workspace, lists the folder above and the top, refuses
// a guarded folder in plain words, finds under a folder, and its files open as artifacts); a round
// trip over a real link, where a member is refused as for every owner call; and the explorer's plain
// logic, which is the desktop app's (src/shared/fileTree.ts).
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { LinkHost } from "../link-host/index.mjs";
import { MockBackend } from "../link-host/mock-backend.mjs";
import { REMOTE_METHODS, remoteArgs } from "../link-host/methods.mjs";
import { TEAM_METHODS } from "../link-host/team.mjs";
import { WORKSPACE_FILE_METHODS } from "../link-host/workspace-paths.mjs";
import { checkJoin, type FetchLike, LinkClient, pair, startJoin } from "../src/link/client";
import type { FileFind, FileListing, FilePlaces } from "../src/link/types";
import { crumbs, findRows, flattenTree, parentOf, scopedFileId, toggleExpanded } from "../src/features/files/tree";

const real = fetch as unknown as FetchLike;
const folders: string[] = [];
const clients: LinkClient[] = [];
after(() => {
  for (const client of clients) client.stop();
  for (const folder of folders) rmSync(folder, { recursive: true, force: true });
});

test("the link lets the three calls through for the owner alone, cut to their shape", () => {
  assert.deepEqual(WORKSPACE_FILE_METHODS, ["files.places", "files.list", "files.find"]);
  for (const name of WORKSPACE_FILE_METHODS) {
    assert.ok(REMOTE_METHODS.has(name), name);
    assert.equal(TEAM_METHODS[name], "owner", name);
  }
  assert.deepEqual(remoteArgs("files.list", [{ chatId: "c", path: "/" }]), [{ chatId: "c", path: "/" }]);
  assert.deepEqual(remoteArgs("files.list", [{ chatId: "c" }]), [{ chatId: "c" }]);
  assert.throws(() => remoteArgs("files.list", [{ chatId: "c", path: "/Users/demo/../../etc" }]), /can't be shown/);
  assert.throws(() => remoteArgs("files.list", [{ chatId: "c", path: "Code" }]), /can't be shown/);
  assert.throws(() => remoteArgs("files.find", [{ chatId: "c", query: "" }]), /Type something/);
});

test("the demo computer opens at the workspace, goes up to the top of the disk, and refuses a guarded folder", async () => {
  const backend = new MockBackend({ speed: 0.01 });
  assert.ok(backend.capabilities.includes("workspace-files-v1"));
  const call = <T,>(method: string, args: unknown[]) => backend.call(method, remoteArgs(method, args)) as Promise<T>;
  const chat = backend.state.chats.find((item: { projectId?: string; botIds?: string[] }) => item.projectId === "p1" && !item.botIds);
  const { start, places } = await call<FilePlaces>("files.places", [chat.id]);
  assert.equal(places[0]!.kind, "working");
  assert.equal(places[0]!.path, start);
  assert.ok(places.some((place) => place.kind === "home"), "home is a place to jump to");
  const here = await call<FileListing>("files.list", [{ chatId: chat.id }]);
  assert.equal(here.path, start);
  assert.equal(here.repo, true);
  const kinds = here.entries.map((entry) => entry.kind);
  assert.deepEqual(kinds, [...kinds].sort((a, b) => (a === b ? 0 : a === "folder" ? -1 : 1)), "folders first");
  assert.ok(here.entries.some((entry) => entry.ignored), "something is ignored, to see it dimmed");
  assert.ok(here.entries.some((entry) => entry.hidden), "something is hidden, to see it dimmed");
  // Up, a level at a time, to the top of the disk.
  let at = here;
  for (let steps = 0; at.parent && steps < 40; steps++) at = await call<FileListing>("files.list", [{ chatId: chat.id, path: at.parent }]);
  assert.equal(at.path, "/");
  assert.equal(at.parent, null);
  assert.ok(at.entries.some((entry) => entry.name === "Users"));
  const home = await call<FileListing>("files.list", [{ chatId: chat.id, path: "/Users/demo" }]);
  assert.ok(home.entries.some((entry) => entry.name === "Code" && entry.kind === "folder"));
  await assert.rejects(call("files.list", [{ chatId: chat.id, path: "/Users/demo/Documents" }]), (error: Error) => /^Botkins can't open “Documents”: the computer doesn't allow it\./.test(error.message));
  await assert.rejects(call("files.list", [{ chatId: chat.id, path: "/Users/demo/nowhere" }]), /doesn't exist any more/);
  await assert.rejects(call("files.places", ["nope"]), /isn't on this computer/);
  // A file opens through artifacts.read by its whole path; find looks under the folder given.
  const src = here.entries.find((entry) => entry.kind === "folder" && !entry.ignored && !entry.hidden)!;
  const inner = await call<FileListing>("files.list", [{ chatId: chat.id, path: src.path }]);
  const code = inner.entries.find((entry) => entry.kind === "file")!;
  const chunk = await call<{ artifact: { name: string }; data: string }>("artifacts.read", [code.path, { length: 64 }]);
  assert.equal(chunk.artifact.name, code.name);
  assert.ok(Buffer.from(chunk.data, "base64").length > 0);
  const found = await call<FileFind>("files.find", [{ chatId: chat.id, path: start, query: code.name.slice(0, 4) }]);
  assert.ok(found.items.some((item) => item.path === code.path));
  assert.ok(found.items.every((item) => item.path.startsWith(start + "/")), "only under the folder searched");
});

test("over the link: the owner's phone browses a chat's files; a member's phone is refused", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "botkins-files-")));
  folders.push(dir);
  const backend = new MockBackend({ speed: 0.01 });
  const link = new LinkHost({ dir, backend, port: 0, extraHosts: ["127.0.0.1"], relay: false });
  backend.teamOf = () => link.store.data.team;
  await link.setEnabled(true);
  try {
    const follow = (pairing: any) => {
      const parts: Record<string, any> = {};
      const client = new LinkClient(pairing, { fetch: real, onState() {}, onParts: (next) => void Object.assign(parts, next) });
      clients.push(client);
      client.start();
      const until = async (check: () => unknown, what: string) => {
        for (let i = 0; i < 400 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
        assert.ok(check(), what);
      };
      return { parts, until, call: <T,>(method: string, ...args: unknown[]) => client.call<T>(method, ...args) };
    };
    const owner = follow(await pair(real, { hosts: ["127.0.0.1:" + link.port], code: link.startPairing().code }, { name: "Owner phone", platform: "ios" }));
    await owner.until(() => owner.parts.meta?.capabilities?.includes("workspace-files-v1"), "the owner's phone sees the capability");
    const chat = backend.state.chats.find((item: { projectId?: string; botIds?: string[] }) => item.projectId === "p1" && !item.botIds);
    const { start } = await owner.call<FilePlaces>("files.places", chat.id);
    assert.ok((await owner.call<FileListing>("files.list", { chatId: chat.id, path: start })).entries.length > 0);
    assert.ok((await owner.call<FileListing>("files.list", { chatId: chat.id, path: "/" })).entries.length > 0, "the top of the disk");
    await assert.rejects(owner.call("files.list", { chatId: chat.id, path: start + "/../x" }), /can't be shown/, "the link refuses a path that climbs before the computer sees it");
    // A big folder a page at a time over the link: the pages join up to the whole folder, in order.
    const whole = await owner.call<FileListing>("files.list", { chatId: chat.id, path: start });
    const paged: string[] = [];
    let page: FileListing | undefined;
    for (let offset = 0; !page || page.omitted > 0; offset += 2) {
      page = await owner.call<FileListing>("files.list", { chatId: chat.id, path: start, offset, limit: 2 });
      assert.ok(page.entries.length <= 2);
      assert.equal(page.omitted, Math.max(0, whole.entries.length - offset - page.entries.length));
      paged.push(...page.entries.map((entry) => entry.name));
    }
    assert.deepEqual(paged, whole.entries.map((entry) => entry.name));
    // The apps page from the last entry shown: the same pages, joined.
    const after: string[] = [];
    let last: FileListing["entries"][number] | undefined;
    for (page = undefined; !page || page.omitted > 0; ) {
      page = await owner.call<FileListing>("files.list", { chatId: chat.id, path: start, ...(last && { after: { kind: last.kind, name: last.name } }), limit: 2 });
      after.push(...page.entries.map((entry) => entry.name));
      last = page.entries.at(-1);
    }
    assert.deepEqual(after, paged);
    await assert.rejects(owner.call("files.list", { chatId: chat.id, path: start, after: { kind: "file", name: "../x" } }), /can't be shown/, "the link refuses a name with a slash");
    await assert.rejects(owner.call("files.list", { chatId: chat.id, path: start, limit: 5000 }), /can't be shown/, "the link refuses a page past the cap");

    const guest = structuredClone(link.store.data.team.roles.find((item: any) => item.id === "r_guest"));
    guest.bots = "all";
    await owner.call("link.team.saveRole", guest);
    const invite = await owner.call<any>("link.team.createInvite", { groupId: "g_everyone", days: 7, maxUses: 1 });
    const target = { hosts: ["127.0.0.1:" + link.port], code: invite.code, serverId: link.status().serverId, serverKey: Buffer.from(link.store.data.keys.publicKey).toString("base64url"), name: link.status().name };
    const started = await startJoin(real, target, { name: "Ana", platform: "ios", kind: "phone" });
    if (started.result.status !== "pending") throw new Error("not pending");
    await owner.call("link.team.approve", started.result.requestId);
    const checked = await checkJoin(real, started.attempt);
    if (checked.status !== "approved") throw new Error("not approved");
    const ana = follow(checked.pairing);
    await ana.until(() => ana.parts.meta?.you?.kind === "member", "Ana's phone is in step");
    let ownerWords = "";
    await ana.call("listFolders").catch((error: Error) => (ownerWords = error.message));
    assert.ok(ownerWords, "a member is refused an owner call");
    for (const [name, args] of [["files.places", [chat.id]], ["files.list", [{ chatId: chat.id, path: "/" }]], ["files.find", [{ chatId: chat.id, query: "a" }]]] as const)
      await assert.rejects(ana.call(name, ...args), (error: Error) => error.message === ownerWords, name);
  } finally {
    await link.stop();
  }
});

test("the phone builds its rows and path bar with the desktop app's logic", () => {
  const top = "/Users/demo/Code";
  const open = toggleExpanded(new Set(), top + "/website");
  const rows = flattenTree({
    top,
    folders: {
      [top]: { status: "ready", entries: [{ name: "website", path: top + "/website", kind: "folder", size: null, mtime: 1 }], omitted: 0 },
      [top + "/website"]: { status: "ready", entries: [{ name: "a.ts", path: top + "/website/a.ts", kind: "file", size: 3, mtime: 1 }], omitted: 0 },
    },
    expanded: open,
  });
  assert.deepEqual(rows.map((row) => (row.type === "note" ? row.text : row.name + "@" + row.depth)), ["website@0", "a.ts@1"]);
  assert.deepEqual(crumbs(top).map((crumb) => crumb.name), ["/", "Users", "demo", "Code"]);
  assert.equal(parentOf("/"), null);
  assert.equal(scopedFileId("rh~b~c1", top + "/website/a.ts"), "rh~b~/Users/demo/Code/website/a.ts");
  assert.deepEqual(findRows({ path: top, items: [{ name: "a.ts", path: top + "/website/a.ts", kind: "file" }] }).map((row) => row.folder), ["website"]);
});
