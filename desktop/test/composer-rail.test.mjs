// The composer rail: picks from "@" and "#" stay out of the message box and join the text only when sent.
import assert from "node:assert/strict";
import test from "node:test";
import { addRef, MAX_RAIL_REFS, pullLink, withRail } from "../src/shared/composerRail.ts";
import { draftPulls } from "../desktop/remote/client/pr-reference.ts";
import { findHumanMentions } from "../desktop/human-mentions.mjs";
import { responders } from "../desktop/groups.mjs";

const pr = { kind: "pr", number: 42, title: "Fix [chat] rail", url: "https://github.com/o/r/pull/42" };

test("people and bots lead the sent text, after a slash command; pull requests follow as links", () => {
  const refs = [{ kind: "bot", id: "b1", name: "Alfie" }, pr, { kind: "everyone" }];
  assert.equal(withRail("can you look?", refs), "@Alfie @everyone can you look?\n\n" + pullLink(pr));
  assert.equal(withRail("/review this one", [{ kind: "bot", id: "b1", name: "Alfie" }]), "/review @Alfie this one");
  assert.equal(withRail("  hi  ", []), "hi");
  assert.equal(withRail("", [pr]), pullLink(pr));
  // The phone and desktop still find the link in the sent text, brackets and all.
  assert.deepEqual(draftPulls(withRail("see", [pr])), [{ url: pr.url, label: "#42 Fix [chat] rail" }]);
});

test("the sent text still routes a group chat and notifies a person", () => {
  const text = withRail("thoughts?", [{ kind: "bot", id: "b2", name: "Big Bob" }, { kind: "person", id: "p1", name: "Sam Lee" }]);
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
