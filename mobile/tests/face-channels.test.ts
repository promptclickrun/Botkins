// The Channels page of the Face menu, with the real board, rows and navigation under it: topic
// channels only, New channel for whoever may create one, and a channel that opens over the page.
import assert from "node:assert/strict";
import { test } from "node:test";
import { act } from "react";
import { makeChat, threadsScreen, type ThreadsOptions } from "./threads-screen";

const topic = (id: string, extra = {}) => makeChat({ id, title: id, topicChannel: { name: id, topic: "", botIds: ["b1"] } as never, ...extra });
const page = (options: Partial<ThreadsOptions> = {}) => threadsScreen({ capabilities: ["topic-channel-v1"], channels: true, chats: [], ...options });
type Shown = Awaited<ReturnType<ReturnType<typeof page>["show"]>>;
const button = (view: Shown, label: string) => view.root().findAll((node) => node.type === ("IconButton" as never) && node.props.label === label)[0];

test("Channels lists topic channels only, and a tap opens one over the page", async (t) => {
  const ctx = page({ chats: [topic("release"), topic("design", { pinned: true }), topic("old", { archived: true }), makeChat({ id: "thread", title: "A thread" }), makeChat({ id: "project", title: "In a project", projectId: "p" } as never)] });
  const view = await ctx.show();
  t.after(view.unmount);
  assert.equal(view.root().findByType("FaceHeader" as never).props.title, "Channels");
  assert.equal(view.rows().length, 2, view.titles().join(" | "));
  const text = view.rows().map((row) => String(row.props.accessibilityLabel)).join(" | ");
  assert.match(text, /release/);
  assert.match(text, /design/);
  assert.doesNotMatch(text, /A thread|In a project|old/);
  assert.equal(view.root().findAllByType("EmptyState" as never).length, 0);

  await act(async () => view.rows().find((row) => /release/.test(row.props.accessibilityLabel))!.props.onPress());
  assert.deepEqual(ctx.pushed, ["release"], "a page over Channels, so Back returns to the list");
  assert.equal(ctx.useChatSplit.getState().id, null, "Threads' own pane is left alone");

  await act(async () => button(view, "New channel").props.onPress());
  assert.equal(ctx.routes.at(-1), "/topic-channel");
});

test("without a channel the page says so, and offers New channel only to whoever may create one", async (t) => {
  const mine = await page({ chats: [makeChat({ id: "thread" })] }).show();
  t.after(mine.unmount);
  assert.equal(mine.rows().length, 0);
  const empty = mine.root().findByType("EmptyState" as never);
  assert.equal(empty.props.title, "No channels yet");
  assert.equal(empty.props.action, "New channel");

  const theirs = await page({ canChat: false }).show();
  t.after(theirs.unmount);
  assert.equal(theirs.root().findByType("EmptyState" as never).props.action, undefined);
  assert.equal(button(theirs, "New channel"), undefined);
});
