// Host selection and Notebook rules shared with the phone.
import test from "node:test";
import assert from "node:assert/strict";
import { notebookAccess } from "../src/notebookAccess.ts";
import { journalDays, noteInput, notebookQuery, overviewGroups, emptyDraft } from "../src/shared/notebookView.ts";

const CAP = "project-notebook-v1";
const note = (id, extra = {}) => ({ id, kind: "finding", text: id, by: "Scout", author: "bot", at: "2025-12-19T15:00:00Z", ...extra });

test("notebookAccess: owners only, and the owning computer must have project-notebook-v1", () => {
  const project = { id: "p1" };
  assert.deepEqual(notebookAccess({}, project), { visible: true, supported: true, host: undefined, wikiHere: true, wikiCreate: true });
  const using = (extra) => ({ remote: { using: { id: "h1", name: "Studio", capabilities: [], ...extra } } });
  const old = notebookAccess(using({}), project);
  assert.equal(old.visible, true);
  assert.equal(old.supported, false);
  assert.deepEqual(old.host, { id: "h1", name: "Studio" });
  assert.equal(notebookAccess(using({ capabilities: [CAP] }), project).supported, true);
  assert.equal(notebookAccess(using({ capabilities: [CAP], member: true }), project).visible, false);
  assert.equal(notebookAccess({ team: { me: { id: "m1" } } }, project).visible, false);
});

test("notebookAccess in unified mode follows the project's computer and only reads the wiki where wiki calls go", () => {
  const remote = { using: null, unified: true, settingsHost: "local", unifiedHosts: [{ id: "h2", name: "Laptop", state: "online", capabilities: [CAP] }, { id: "h3", name: "Old", state: "online", capabilities: [], member: true }] };
  const local = notebookAccess({ remote }, { id: "p1" });
  assert.equal(local.supported, true);
  assert.equal(local.wikiHere, true);
  const away = notebookAccess({ remote }, { id: "rh~h2~p9", hostId: "h2" });
  assert.equal(away.supported, true);
  assert.equal(away.wikiHere, false);
  assert.equal(away.wikiCreate, false);
  const there = notebookAccess({ remote: { ...remote, settingsHost: "h2" } }, { id: "rh~h2~p9", hostId: "h2" });
  assert.equal(there.wikiHere, true);
  assert.equal(there.wikiCreate, false, "a scoped project ID can't name the project on its own computer");
  const member = notebookAccess({ remote }, { id: "rh~h3~p1", hostId: "h3" });
  assert.equal(member.visible, false);
  assert.equal(member.supported, false);
});

test("Overview keeps only open notes by kind; Journal groups by day then topic with its PRs and branches", () => {
  const notes = [
    note("a", { kind: "blocker", topic: "Route map", pr: "https://github.com/o/r/pull/42", branch: "map/east-start" }),
    note("b", { kind: "decision", topic: "route map", at: "2025-12-19T10:00:00Z", resolved: { at: "2025-12-19T11:00:00Z", by: "You" } }),
    note("c", { kind: "handoff", at: "2025-12-18T09:00:00Z", branch: "guide" }),
  ];
  const groups = overviewGroups(notes);
  assert.deepEqual(groups.map((g) => [g.title, g.notes.map((n) => n.id)]), [["Needs attention", ["a"]], ["Decisions", []], ["Next steps", ["c"]], ["Findings", []]]);
  const days = journalDays(notes);
  assert.equal(days.length, 2);
  assert.deepEqual(days[0].topics.map((t) => [t.topic, t.notes.map((n) => n.id), t.prs, t.branches]), [["Route map", ["a", "b"], ["https://github.com/o/r/pull/42"], ["map/east-start"]]]);
  assert.deepEqual(days[1].topics.map((t) => [t.topic, t.branches]), [[undefined, ["guide"]]]);
});

test("an edit trims text, preserves references and rejects overlong input", () => {
  assert.deepEqual(noteInput({ ...emptyDraft("decision"), text: "  Use the east trailhead ", topic: "Route map", pr: " 42 ", suggestWiki: true }, "v2").input, { kind: "decision", text: "Use the east trailhead", topic: "Route map", pr: "42", suggestWiki: true, replaces: "v2" });
  assert.match(noteInput({ ...emptyDraft(), text: "x".repeat(601) }).error, /600/);
  assert.match(noteInput({ ...emptyDraft(), text: "ok", topic: "t".repeat(121) }).error, /120/);
});

test("the query asks for the view, filters and cursor; search text covers metadata on the computer", () => {
  const now = new Date(2025, 11, 19, 15).getTime();
  const q = notebookQuery("journal", { query: " map/east-start ", author: "Scout", task: "t1", topic: "Route map", kind: "blocker", range: "week" }, "c2", now);
  assert.equal(q.since, new Date(2025, 11, 13).toISOString());
  assert.deepEqual({ ...q, since: undefined }, { view: "journal", query: "map/east-start", kind: "blocker", author: "Scout", topic: "Route map", task: "t1", since: undefined, cursor: "c2" });
  assert.deepEqual(notebookQuery("overview", { query: "", range: "any" }), { view: "overview" });
});
