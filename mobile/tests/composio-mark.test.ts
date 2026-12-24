// A Composio call in the typing bubble (src/features/chat/LiveBubble.tsx): the logo of the app it works in.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement as el } from "react";
import { liveBubble, NO_BOTS } from "./live-bubble";
import { mount } from "./render-phone";

test("a Composio call wears its app's logo and says its name", async () => {
  const kits = new Map([["gmail", { slug: "gmail", name: "Gmail", logo: "https://logos.composio.dev/api/gmail" }]]);
  const step = { id: "1", name: "composio__COMPOSIO_MULTI_EXECUTE_TOOL", label: "composio__COMPOSIO_MULTI_EXECUTE_TOOL", status: "Running", started: 1, input: '{"tools":[{"tool_slug":"GMAIL_FETCH_EMAILS"}]}' };
  const { marks, words } = liveBubble.liveTools([step], undefined, NO_BOTS, kits);
  assert.equal(words, "Using Gmail");
  const screen = await mount(el(liveBubble.LiveBubble, { marks, bots: NO_BOTS, words, open: false }, null));
  const logo = screen.root.root.findByType("AppLogo" as never);
  assert.deepEqual([logo.props.name, logo.props.uri], ["Gmail", "https://logos.composio.dev/api/gmail"]);
  await screen.unmount();

  assert.equal(liveBubble.liveTools([step], undefined, NO_BOTS, undefined).marks.length, 1, "a plain mark until the apps are loaded");
});
