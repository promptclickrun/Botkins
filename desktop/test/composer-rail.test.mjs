// Inline references keep their position and their original routing, context and links.
import assert from "node:assert/strict";
import test from "node:test";
import { addRef, MAX_RAIL_REFS, pullLink, withRail, withRailSource } from "../src/shared/composerRail.ts";
import { draftPulls } from "../desktop/remote/client/pr-reference.ts";
import { findHumanMentions } from "../desktop/human-mentions.mjs";
import { responders } from "../desktop/groups.mjs";

const pr = { kind: "pr", number: 42, title: "Fix [chat] rail", url: "https://github.com/o/r/pull/42" };

test("Markdown drafts retain indentation and hard breaks when expanding a pull reference", () => {
  assert.equal(withRailSource("    ./docs/a_b.md  \n#42 Fix [chat] rail  \n", [pr]), `    ./docs/a_b.md  \n${pullLink(pr)}  \n`);
});

test("references stay in place and a deleted reference never comes back on send", () => {
  const refs = [{ kind: "bot", id: "b1", name: "Alfie" }, pr, { kind: "everyone" }];
  assert.equal(withRail("/review #42 Fix [chat] rail with @Alfie, please", refs), `/review ${pullLink(pr)} with @Alfie, please`);
  assert.equal(withRail("/review this one", refs), "/review this one");
  assert.equal(withRail("  hi  ", []), "hi");
  assert.equal(withRail("", [pr]), "");
  // The phone and desktop still find the link in the sent text, brackets and all.
  assert.deepEqual(draftPulls(withRail("see #42 Fix [chat] rail", [pr])), [{ url: pr.url, label: "#42 Fix [chat] rail" }]);
});

test("the sent text still routes a group chat and notifies a person", () => {
  const text = withRail("Thoughts, @Big Bob and @Sam Lee?", [{ kind: "bot", id: "b2", name: "Big Bob" }, { kind: "person", id: "p1", name: "Sam Lee" }]);
  assert.deepEqual(findHumanMentions(text, [{ id: "p1", name: "Sam Lee" }]).map((p) => p.id), ["p1"]);
  const members = [{ id: "b1", name: "Alfie" }, { id: "b2", name: "Big Bob" }];
  assert.deepEqual(responders({ botIds: ["b1", "b2"] }, members, text).map((b) => b.id), ["b2"]);
});

test("a ref is added once, and the rail stops at its limit", () => {
  const one = addRef([], pr);
  assert.equal(addRef(one, { ...pr }).length, 1);
  const full = Array.from({ length: MAX_RAIL_REFS }, (_, i) => ({ kind: "bot", id: "b" + i, name: "B" + i }));
  assert.equal(addRef(full, pr), null);
});
