// Chat transcripts on the link ("chat-export-v1"; docs/link-contract.md, "Chat transcripts"): the
// computer lays the file out (link-host/chat-export.mjs) and a phone shares it. What these hold to:
// a member exports only a chat they are in, also one they were invited to; the link checks the
// call's shape; the phone's hold menu and its words; the demo computer serves the same file.
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { LinkHost } from "../link-host/index.mjs";
import { MockBackend } from "../link-host/mock-backend.mjs";
import { remoteArgs, REMOTE_METHODS } from "../link-host/methods.mjs";
import { authorize, TEAM_METHODS } from "../link-host/team.mjs";
import { chatExport } from "../link-host/chat-export.mjs";
import { checkJoin, type FetchLike, LinkClient, pair, startJoin } from "../src/link/client";
import type { ChatSummary } from "../src/link/types";

const real = fetch as unknown as FetchLike;
const folders: string[] = [];
const clients: LinkClient[] = [];
after(() => {
  for (const client of clients) client.stop();
  for (const folder of folders) rmSync(folder, { recursive: true, force: true });
});

test("the link lists exportChatText, needs agents.view, names a chat, and cuts its arguments", () => {
  assert.ok(REMOTE_METHODS.has("exportChatText"));
  assert.deepEqual(TEAM_METHODS.exportChatText, ["agents", "view"]);
  assert.deepEqual(remoteArgs("exportChatText", ["c1", { format: "csv", includeTools: true, fork: "Fork 2", timeZone: "America/Chicago", extra: "x" }]), ["c1", { format: "csv", fork: "Fork 2", includeTools: true, timeZone: "America/Chicago" }]);
  assert.deepEqual(remoteArgs("exportChatText", ["c1"]), ["c1", { format: "md" }]);
  assert.throws(() => remoteArgs("exportChatText", ["", {}]), /Choose a chat to export/);
  assert.throws(() => remoteArgs("exportChatText", ["c1", { format: "pdf" }]), /md, txt or csv/);
  assert.throws(() => remoteArgs("exportChatText", ["c1", { timeZone: "../etc" }]), /time zone is unknown/);
  // The person always comes from the session (device-call.mjs puts it after the arguments), never from the phone.
  assert.equal(remoteArgs("exportChatText", ["c1", { format: "md" }, "owner"]).length, 2);

  // A role that may only view still exports what it sees; one that may not view does not.
  const viewer = { id: "r", name: "R", perms: { agents: ["view"], today: [], skills: [], mcp: [], plugins: [], settings: [] }, bots: "all" };
  const blind = { ...viewer, id: "r2", perms: { ...viewer.perms, agents: [] } };
  const team = { roles: [viewer, blind], groups: [{ id: "g", name: "G", roleId: "r" }, { id: "g2", name: "G2", roleId: "r2" }], members: [{ id: "m_a", name: "Ana", groupId: "g" }, { id: "m_b", name: "Ben", groupId: "g" }, { id: "m_c", name: "Cy", groupId: "g2" }], chats: { c_ana: ["m_b"] }, views: {} };
  const lookups = { chat: (id: string) => ({ c_ana: { id: "c_ana", botId: "b", createdBy: "m_a" }, c_own: { id: "c_own", botId: "b" } } as Record<string, unknown>)[id], bot: () => ({ id: "b" }) };
  const member = (id: string, groupId = "g") => ({ kind: "member", memberId: id, name: id, groupId });
  assert.equal(authorize(member("m_a"), team, "exportChatText", ["c_ana", {}], lookups), "", "the chat's starter");
  assert.equal(authorize(member("m_b"), team, "exportChatText", ["c_ana", {}], lookups), "", "someone invited reads it, so may export it");
  assert.match(authorize(member("m_a"), team, "exportChatText", ["c_own", {}], lookups), /belongs to the owner or another member/);
  assert.match(authorize(member("m_c", "g2"), team, "exportChatText", ["c_ana", {}], lookups), /role/i);
  assert.match(authorize(member("m_a"), team, "exportChatText", ["gone", {}], lookups), /belongs to the owner or another member|no longer/);
});

/** A computer (the demo's) with an owner's phone and two members' phones. */
async function team() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "botkins-export-")));
  folders.push(dir);
  const backend = new MockBackend({ speed: 0.01 });
  const link = new LinkHost({ dir, backend, port: 0, extraHosts: ["127.0.0.1"], relay: false });
  // The demo knows the team as dev-host.mjs tells it, for its own check of who is in a chat.
  backend.teamOf = () => link.store.data.team;
  await link.setEnabled(true);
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
  const guest = structuredClone(link.store.data.team.roles.find((item: any) => item.id === "r_guest"));
  guest.bots = "all";
  await owner.call("link.team.saveRole", guest);
  const join_ = async (name: string) => {
    const invite = await owner.call<any>("link.team.createInvite", { groupId: "g_everyone", days: 7, maxUses: 1 });
    const target = { hosts: ["127.0.0.1:" + link.port], code: invite.code, serverId: link.status().serverId, serverKey: Buffer.from(link.store.data.keys.publicKey).toString("base64url"), name: link.status().name };
    const started = await startJoin(real, target, { name, platform: "ios", kind: "phone" });
    if (started.result.status !== "pending") throw new Error("not pending");
    await owner.call("link.team.approve", started.result.requestId);
    const checked = await checkJoin(real, started.attempt);
    if (checked.status !== "approved") throw new Error("not approved");
    return follow(checked.pairing);
  };
  const ana = await join_("Ana");
  const ben = await join_("Ben");
  await ana.until(() => ana.parts.meta?.you?.kind === "member", "Ana's phone is in step");
  await ben.until(() => ben.parts.meta?.you?.kind === "member", "Ben's phone is in step");
  return { link, backend, owner, ana, ben, stop: () => link.stop() };
}

test("over the link: a member exports a chat they are in, never one they can't see, and the file is the computer's", async () => {
  const { backend, owner, ana, ben, stop } = await team();
  try {
    assert.ok(owner.parts.meta.capabilities.includes("chat-export-v1"));
    const bot = ana.parts.bots[0];
    const chatId = await ana.call<string>("createChat", bot.id);
    const chat = backend.state.chats.find((item: any) => item.id === chatId);
    chat.title = "Ana's plan";
    chat.messages.push(
      { role: "user", text: "Plan, with \"care\"", time: Date.UTC(2026, 11, 4, 9), author: { memberId: ana.parts.meta.you.memberId, name: "Ana" } },
      { role: "assistant", text: "Drafting…", interim: true, time: Date.UTC(2026, 11, 4, 9, 1) },
      { role: "assistant", text: "Here is the plan.", time: Date.UTC(2026, 11, 4, 9, 2) },
    );
    await ana.until(() => ana.parts.chats?.some((item: ChatSummary) => item.id === chatId), "Ana sees her chat");

    const file = await ana.call<{ name: string; text: string }>("exportChatText", chatId, { format: "md", timeZone: "America/Chicago" });
    assert.equal(file.name, "ana-s-plan-" + new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" }).format(new Date()) + ".md");
    assert.match(file.text, /### Ana · Human · 2026-12-04 3:00 AM -06:00\n\nPlan, with "care"/);
    assert.match(file.text, new RegExp("### " + bot.name + " · Agent · 2026-12-04 3:02 AM -06:00\\n\\nHere is the plan\\."));
    assert.ok(!file.text.includes("Drafting"));

    // Ben can't see it, so he can't export it.
    await assert.rejects(ben.call("exportChatText", chatId, { format: "md" }), /belongs to the owner or another member/);
    // Invited, he can.
    await ana.call("link.team.inviteToChat", chatId, ben.parts.meta.you.memberId);
    const csv = await ben.call<{ name: string; text: string }>("exportChatText", chatId, { format: "csv", timeZone: "UTC" });
    assert.ok(csv.name.endsWith(".csv"));
    assert.ok(csv.text.startsWith("\uFEFFindex,timestamp,role,speaker,text,attachments\r\n"));
    assert.match(csv.text, /\r\n1,2026-12-04T09:00:00\+00:00,Human,Ana,"Plan, with ""care""",\r\n/);
    // A member can't widen what they get: the person is the session's.
    await assert.rejects(ben.call("exportChatText", "no-such-chat", { format: "md" }), /no longer available|belongs to the owner or another member/);

    // The owner's own chat: a member can't reach it.
    const ownerChat = await owner.call<string>("createChat", bot.id);
    backend.state.chats.find((item: any) => item.id === ownerChat).messages.push({ role: "user", text: "Private", time: 1 });
    await assert.rejects(ana.call("exportChatText", ownerChat, { format: "txt" }), /belongs to the owner or another member/);
    const mine = await owner.call<{ name: string; text: string }>("exportChatText", ownerChat, { format: "txt" });
    assert.match(mine.text, /\] Alex \(Human\):\nPrivate\n$/);
    await assert.rejects(owner.call("exportChatText", ownerChat, { format: "docx" }), /md, txt or csv/);

    // The demo's file is the same module's file.
    const same = chatExport(chat, { format: "md", timeZone: "America/Chicago", botName: (id: string) => backend.state.bots.find((b: any) => b.id === id)?.name ?? "", personName: (id: string) => (id === "owner" ? "Alex" : "Ana"), now: Date.now() });
    assert.equal(same.text.split("\n---\n").slice(1).join("\n---\n"), file.text.split("\n---\n").slice(1).join("\n---\n"));
  } finally {
    await stop();
  }
});

test("the phone's hold menu: Export, then a format, and the words a screen reader hears", async () => {
  const { canExport, exportA11yActions, exportFormatOf, exportMenuAction, EXPORT_CHOICES } = await import("../src/features/chat/exportMenu");
  const action = exportMenuAction();
  assert.equal(action.title, "Export");
  assert.deepEqual(action.subactions?.map((item) => [item.id, item.title]), [["export:md", "Markdown (.md)"], ["export:txt", "Plain text (.txt)"], ["export:csv", "CSV (.csv)"]]);
  assert.deepEqual(EXPORT_CHOICES.map((choice) => choice.format), ["md", "txt", "csv"]);
  assert.deepEqual(exportA11yActions().map((item) => item.label), ["Export as Markdown", "Export as plain text", "Export as CSV"]);
  assert.equal(exportFormatOf("export:csv"), "csv");
  assert.equal(exportFormatOf("export:pdf"), null);
  assert.equal(exportFormatOf("archive"), null);
  assert.equal(canExport({ count: 3 }, true, true), true);
  assert.equal(canExport({ count: 3 }, false, true), false, "an older computer: no Export");
  assert.equal(canExport({ count: 0 }, true, true), false, "nothing to export");
  assert.equal(canExport({ count: 3, panelId: "p" }, true, true), false, "a panel's chat");
  assert.equal(canExport({ count: 3 }, true, false), false, "a role that can't see chats");
});
