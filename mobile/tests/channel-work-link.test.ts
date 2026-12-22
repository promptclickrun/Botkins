// A channel's shared work end to end against the demo computer ("channel-work-v1"), through a paired phone's link.
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { type ChannelChange, type ChannelDetails, type ChannelGoal, type ChannelRepo, findChannel, isConflict } from "../../desktop/src/shared/channel";
import { LinkHost } from "../link-host/index.mjs";
import { MockBackend } from "../link-host/mock-backend.mjs";
import { baseParts } from "../link-host/parts.mjs";
import { type FetchLike, LinkClient, pair } from "../src/link/client";
import type { Bot, ChatSummary, Project } from "../src/link/types";
import { rescopeMobileResult, scopeId } from "../src/state/unified";

test("a topic channel grows once, keeps its goals through a conflict, follows a repository and outlives its project", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "botkins-channel-")));
  const backend = new MockBackend({ speed: 0.01 });
  const host = new LinkHost({ dir, backend, port: 0, extraHosts: ["127.0.0.1"], relay: false });
  t.after(async () => {
    await host.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  await host.setEnabled(true);
  const real = fetch as unknown as FetchLike;
  const paired = await pair(real, { hosts: ["127.0.0.1:" + host.port], code: host.startPairing().code }, { name: "Phone", platform: "ios" });
  const client = new LinkClient(paired, { fetch: real, onParts() {}, onState() {} });
  t.after(() => client.stop());
  assert.ok(backend.capabilities.includes("channel-work-v1"));
  const parts = () => baseParts(backend.state, {}) as unknown as { bots: Bot[]; chats: ChatSummary[]; projects: Project[] };
  const shown = (id: string) => findChannel(id, parts().projects, parts().chats, parts().bots);
  const [a, b] = (backend.state.bots as Bot[]).filter((bot) => !bot.hidden);

  const chat = await client.call<string>("createTopicChannel", [a.id], "Trip", "Lisbon");
  const goal = await client.call<ChannelGoal>("channelWork.saveGoal", chat, { text: " Book the flights " });
  assert.equal(goal.text, "Book the flights");
  const id = await client.call<string>("channelWork.grow", chat);
  assert.equal(shown(chat)?.projectId, id);
  assert.equal(shown(id)?.chatId, chat);
  assert.deepEqual(shown(id)?.botIds, [a.id]);

  const changed = await client.call<ChannelGoal>("channelWork.saveGoal", id, { id: goal.id, done: true, base: goal.updatedAt });
  const late = await client.call("channelWork.saveGoal", id, { id: goal.id, text: "Book trains", base: goal.updatedAt });
  assert.ok(isConflict<ChannelGoal>(late) && late.conflict.current?.updatedAt === changed.updatedAt);

  await client.call("channelWork.update", id, { botIds: [a.id, b.id], leadId: a.id });
  await assert.rejects(client.call("channelWork.update", id, { botIds: [b.id] }), /Choose a new Lead/);
  assert.deepEqual(await client.call<ChannelDetails>("channelWork.update", chat, { botIds: [b.id], leadId: b.id }), { title: "Trip", purpose: "Lisbon", botIds: [b.id], leadId: b.id });
  const [last] = await client.call<ChannelChange[]>("channelWork.history", id);
  assert.equal(last.what, "details");
  await client.call("channelWork.restore", id, last.id);
  assert.equal(shown(id)?.leadId, a.id);

  assert.deepEqual(await client.call("channelWork.attachRepo", id, { repository: "acme/legacy" }), { needsBase: true, branches: ["develop", "master"] });
  assert.equal(parts().projects.find((project) => project.id === id)?.repo, undefined);
  assert.equal((await client.call<ChannelRepo>("channelWork.attachRepo", id, { repository: "https://github.com/acme/site" })).state, "syncing");
  const state = () => parts().projects.find((project) => project.id === id)?.repo?.state;
  for (let i = 0; i < 200 && state() === "syncing"; i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(state(), "synced");

  await client.call("removeProject", id);
  assert.equal(shown(id), undefined);
  assert.equal(shown(chat)?.title, "Trip");
  assert.equal(shown(chat)?.projectId, undefined);
});

test("a channel's answers from another computer keep a repository's name and scope its bots", () => {
  assert.deepEqual(rescopeMobileResult("channelWork.repositories", ["acme/site"], "far", "near"), ["acme/site"]);
  assert.deepEqual(rescopeMobileResult("channelWork.update", { title: "T", purpose: "", botIds: ["a"], leadId: "a" }, "far", "near"),
    { title: "T", purpose: "", botIds: [scopeId("far", "a")], leadId: scopeId("far", "a") });
});
