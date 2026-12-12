import assert from "node:assert/strict";
import { test } from "node:test";
import { routeMobileCall, scopeId } from "../src/state/unified";

test("a private Inbox write requires callHost, even if a title looks like a scoped ID", () => {
  const args = [{ op: "save", title: scopeId("other", "text") }];
  for (const poolIds of [["primary", "other"], ["primary", "selected", "other"]]) {
    const route = routeMobileCall("inboxTodos", args, { primaryId: "primary", settingsHostId: "selected", poolIds });
    assert.equal(route.kind, "unavailable");
  }
});
