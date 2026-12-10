// Spaces on the phone: the words and the order of its screens (src/features/spaces/logic.ts). The
// words are the contract's "Words on screen" (docs/spaces.md), final for both apps.
import assert from "node:assert/strict";
import { test } from "node:test";
import { mergeUnifiedSpaces, routeMobileCall, scopeId } from "../src/state/unified";
import { spaceView } from "../link-host/team.mjs";
import type { SpaceSummary } from "../src/link/types";
import { snapshotConfirmBody } from "../src/features/spaces/logic";
import {
  applyArrangement,
  asksOf,
  changedLine,
  changedSince,
  hasPanelPin,
  holds,
  initials,
  isApp,
  lastLine,
  linkNote,
  MAX_PANEL_PINS,
  moreLine,
  names,
  panelPinsHere,
  panelProject,
  panelRows,
  pickRows,
  pinnedLine,
  rowLine,
  shareChoices,
  since,
  spaceDropPlan,
  spaceItems,
  spaceRoute,
  spaceSections,
  spaceTitle,
  whoCanOpen,
  withMove,
  withPanelPin,
  withPick,
  withPin,
} from "../src/features/spaces/logic";
import type { SpaceSummary } from "../src/link/types";

const space = (more: Partial<SpaceSummary> = {}): SpaceSummary => ({ id: "s", name: "Launch", by: { id: "owner", name: "Alex Kim" }, mine: true, access: "private", can: "own", count: 5, changed: 0, pinned: false, notify: "daily", here: [], rev: 1, updatedAt: 1, ...more });
const maya = { id: "m1", name: "Maya Chen" };
const dev = { id: "m2", name: "Dev Patel" };

test("a space's name, who can open it and what it holds", () => {
  assert.equal(spaceTitle(space()), "Launch");
  assert.equal(spaceTitle(space({ name: "Today", builtin: "today" })), "Today");
  assert.equal(spaceTitle(space({ name: "Today", builtin: "today", mine: false, by: maya })), "Maya's Today");
  assert.equal(spaceTitle(space({ name: "Trip", mine: false, by: maya })), "Trip", "only a built-in one says whose it is");

  assert.equal(whoCanOpen(space()), "Only you");
  assert.equal(whoCanOpen(space({ mine: false, by: maya })), "Only Maya");
  assert.equal(whoCanOpen(space({ access: "members", people: [{ ...maya, can: "edit" }, { ...dev, can: "view" }] })), "Maya and Dev");
  assert.equal(names(["Maya Chen", "Dev Patel", "Sam Ortiz", "Ana Ruiz"]), "Maya, Dev and 2 more");
  assert.equal(names(["Maya Chen"]), "Maya");
  assert.equal(whoCanOpen(space({ access: "members", people: [] })), "Only you", "nobody picked yet");
  assert.equal(whoCanOpen(space({ access: "team" })), "All members");
  assert.equal(whoCanOpen(space({ access: "link" })), "Anyone with the link");

  assert.equal(holds(space({ count: 4 })), "4 panels");
  assert.equal(holds(space({ count: 1 })), "1 panel");
  assert.equal(holds(space({ builtin: "feed", count: 7, changed: 3 })), "3 new");
  assert.equal(holds(space({ builtin: "feed", count: 1, changed: 0 })), "1 item");
  assert.equal(holds(space({ builtin: "ideas", count: 2 })), "2 ideas");
  assert.equal(holds(space({ builtin: "goals", count: 1 })), "1 goal");
  assert.equal(rowLine(space({ access: "link", count: 9 })), "9 panels · Anyone with the link");
});

test("what changed since the person last looked", () => {
  const now = new Date(2026, 10, 20, 15, 0).getTime();
  const at = (day: number, hour: number) => new Date(2026, 10, day, hour, 0).getTime();
  assert.equal(since(at(20, 9), now), "this morning");
  assert.equal(since(at(20, 13), now), "earlier today");
  assert.equal(since(at(19, 22), now), "yesterday");
  assert.equal(since(at(17, 10), now), new Intl.DateTimeFormat(undefined, { weekday: "long" }).format(at(17, 10)));
  assert.equal(since(at(2, 10), now), new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format(at(2, 10)));
  const panels = [{ id: "a", updatedAt: at(20, 10), hidden: false }, { id: "b", updatedAt: at(20, 11), hidden: false }, { id: "c", updatedAt: at(18, 1), hidden: false }, { id: "d", updatedAt: at(20, 12), hidden: true }];
  assert.equal(changedLine(panels, at(20, 9), now), "2 panels changed since this morning");
  assert.equal(changedLine(panels.slice(0, 1), at(19, 9), now), "1 panel changed since yesterday");
  assert.equal(changedLine(panels, at(20, 14), now), undefined, "nothing changed");
  assert.equal(changedLine(panels, 0, now), undefined, "a space never opened has no line");
  assert.deepEqual([...changedSince(panels, at(20, 9))], ["a", "b", "d"]);
  assert.equal(changedSince(panels, 0).size, 0);
  // A person's own tick or note is not news to them; someone else's is.
  const ticked = [{ id: "a", updatedAt: at(20, 10), hidden: false, last: { by: "owner", name: "Alex", at: at(20, 10) } }, { id: "b", updatedAt: at(20, 11), hidden: false, last: { by: "m1", name: "Maya", at: at(20, 11) } }];
  assert.deepEqual([...changedSince(ticked, at(20, 9), "owner")], ["b"]);
  assert.equal(changedLine(ticked, at(20, 9), now, "owner"), "1 panel changed since this morning");
  assert.deepEqual([...changedSince(ticked, at(20, 9), "m1")], ["a"]);
  // A bot's refresh after the person's own tick is news again.
  assert.deepEqual([...changedSince([{ ...ticked[0]!, updatedAt: at(20, 12) }], at(20, 9), "owner")], ["a"]);
  // A panel opened on its own loses its dot and leaves the line, until it changes again.
  const opened = { a: at(20, 10) };
  assert.deepEqual([...changedSince(panels, at(20, 9), undefined, opened)], ["b", "d"]);
  assert.equal(changedLine(panels, at(20, 9), now, undefined, opened), "1 panel changed since this morning");
  assert.equal(changedLine(panels, at(20, 9), now, undefined, { a: at(20, 10), b: at(20, 11) }), undefined, "every changed panel opened: no line");
  assert.deepEqual([...changedSince([{ ...panels[0]!, updatedAt: at(20, 13) }], at(20, 9), undefined, opened)], ["a"], "a newer change brings the dot back");
});

test("all spaces: pinned, more, and for the owner with Admin mode on what members made", () => {
  const list = [space({ id: "today", pinned: true }), space({ id: "launch", pinned: true }), space({ id: "money" }), space({ id: "hers", mine: false, by: maya }), space({ id: "shared", mine: false, by: maya, access: "team" })];
  const keys = (sections: ReturnType<typeof spaceSections>) => sections.map((section) => [section.title, section.spaces.map((one) => one.id)]);
  assert.deepEqual(keys(spaceSections(list, { owner: true, admin: true })), [["Pinned", ["today", "launch"]], ["More", ["money", "shared"]], ["From members", ["hers"]]]);
  // With Admin mode off the owner is sent only what they are part of: no third section.
  assert.deepEqual(keys(spaceSections(list.filter((one) => one.id !== "hers"), { owner: true, admin: false })), [["Pinned", ["today", "launch"]], ["More", ["money", "shared"]]]);
  // A member never has it.
  assert.deepEqual(keys(spaceSections(list, { owner: false, admin: false })).map(([title]) => title), ["Pinned", "More"]);
  assert.deepEqual(spaceSections([], { owner: true, admin: true }), []);

  // Pinning keeps the pins' order and puts a new one last; unpinning takes it out.
  assert.deepEqual(withPin(list, "money", true), { order: ["today", "launch", "money", "hers", "shared"], pinned: ["today", "launch", "money"] });
  assert.deepEqual(withPin(list, "today", false).pinned, ["launch"]);
  // Move up and down stay within the pinned or the others.
  assert.deepEqual(withMove(list, "launch", -1), { order: ["launch", "today", "money", "hers", "shared"], pinned: ["launch", "today"] });
  assert.equal(withMove(list, "today", -1), null);
  assert.equal(withMove(list, "launch", 1), null, "the last pin does not cross into the others");
  assert.deepEqual(withMove(list, "money", 1)!.order, ["today", "launch", "hers", "money", "shared"]);
  assert.equal(withMove(list, "nope", 1), null);
});

test("the Share sheet: four choices with their lines, who can be picked, and what a pick sends", () => {
  const team = { people: [{ id: "owner", name: "Alex Kim" }, maya, dev], computer: "Studio Mac", linkSharing: false, relay: true };
  const picked = space({ access: "members", people: [{ ...maya, can: "edit" }, { ...dev, can: "view" }] });
  assert.deepEqual(shareChoices(picked, team, { member: false, manage: true }), [
    { access: "private", title: "Only you", line: "Private" },
    { access: "members", title: "Members you pick", line: "Maya Chen, Dev Patel" },
    { access: "team", title: "All members", line: "3 people on Studio Mac" },
    { access: "link", title: "Anyone with the link", line: "They can look, not change" },
  ]);
  // A member's private space is open to the owner too, and a link needs the owner's switch and the member's role.
  const asMember = shareChoices(space(), team, { member: true, manage: true });
  assert.equal(asMember[0]!.line, "The owner can open it too");
  assert.equal(asMember[1]!.line, "Pick who can open it");
  assert.equal(asMember[3]!.disabled, "The owner hasn't turned on sharing by link for members.");
  assert.equal(shareChoices(space(), { ...team, linkSharing: true }, { member: true, manage: false })[3]!.disabled, "Your team role can't share by link.");
  assert.equal(shareChoices(space(), { ...team, linkSharing: true }, { member: true, manage: true })[3]!.disabled, undefined);
  assert.equal(shareChoices(space(), { ...team, relay: false }, { member: false, manage: true })[3]!.disabled, "Turn on the relay on your computer to share by link.");
  const many = space({ access: "members", people: [maya, dev, { id: "m3", name: "Sam Ortiz" }, { id: "m4", name: "Ana Ruiz" }].map((person) => ({ ...person, can: "view" as const })) });
  assert.equal(shareChoices(many, team, { member: false, manage: true })[1]!.line, "4 picked");

  // The people to pick from: everyone but the maker (and this phone's own person).
  assert.deepEqual(pickRows(team.people, picked, "owner"), [{ id: "m1", name: "Maya Chen", initials: "MC", can: "edit" }, { id: "m2", name: "Dev Patel", initials: "DP", can: "view" }]);
  assert.deepEqual(pickRows(team.people, space({ by: maya, mine: true }), "m1").map((row) => row.id), ["owner", "m2"], "a member may pick the owner");
  assert.equal(initials("sam"), "S");
  assert.equal(initials("  "), "?");
  // A pick sends the whole list of picked people.
  assert.deepEqual(withPick(picked, "m2", "edit"), { access: "members", grants: [{ id: "m1", can: "edit" }, { id: "m2", can: "edit" }] });
  assert.deepEqual(withPick(picked, "m1", null), { access: "members", grants: [{ id: "m2", can: "view" }] });
  assert.deepEqual(withPick(space(), "m1", "view"), { access: "members", grants: [{ id: "m1", can: "view" }] });

  assert.equal(linkNote(space({ linkState: "leaving" })), "Taking the link back…");
  assert.equal(linkNote(space({ linkState: "off" })), "Links are off while the relay is off.");
  assert.equal(linkNote(space()), undefined);
});

test("a panel's asks are its bot's own words, and a new panel's project starts on its space's", () => {
  // At most three, each on one line and at most 60 characters; anything that is not text is dropped.
  assert.deepEqual(asksOf({ asks: ["  Add a team   discount ", "", 7, "Compare with\nlast quarter", "x".repeat(80), "a fourth"] }), ["Add a team discount", "Compare with last quarter", "x".repeat(60)]);
  // Never made up: a panel without asks has no chips.
  assert.deepEqual(asksOf({}), []);
  assert.deepEqual(asksOf({ asks: [] }), []);
  assert.deepEqual(asksOf({ asks: "Add a column" }), []);
  assert.deepEqual(asksOf(undefined), []);

  const projects = [{ id: "p1" }, { id: "p2" }];
  // Until the person picks, the row follows the space's own project; "None" (null) stays None.
  assert.equal(panelProject(undefined, { projectId: "p1" }, projects), "p1");
  assert.equal(panelProject(undefined, {}, projects), undefined);
  assert.equal(panelProject("p2", { projectId: "p1" }, projects), "p2");
  assert.equal(panelProject(null, { projectId: "p1" }, projects), undefined);
  // A project that is gone is none.
  assert.equal(panelProject(undefined, { projectId: "gone" }, projects), undefined);
  assert.equal(panelProject("p1", {}, undefined), undefined);
});

test("a panel's last line, and panels laid out for a phone", () => {
  const ago = () => "2m";
  assert.equal(lastLine({ by: "m1", name: "Maya Chen", label: "Ticked Press kit", at: 1 }, ago), "Maya ticked Press kit · 2m");
  assert.equal(lastLine({ by: "m1", name: "Maya Chen", at: 1 }, ago), "Maya changed this · 2m");
  assert.equal(lastLine(undefined, ago), undefined);
  // Small panels sit two up; a wide or tall one has a row of its own.
  const sizes = (list: ("small" | "wide" | "tall")[]) => panelRows(list.map((size) => ({ size }))).map((row) => row.map((panel) => panel.size));
  assert.deepEqual(sizes(["small", "small", "tall", "small", "wide", "small", "small", "small"]), [["small", "small"], ["tall"], ["small"], ["wide"], ["small", "small"], ["small"]]);
  assert.deepEqual(sizes([]), []);
});

test("dragging a space: the list, where a drop lands, and the list shown at once", () => {
  const owner = { owner: true, admin: true };
  const list = [
    space({ id: "today", pinned: true }),
    space({ id: "feed", pinned: true }),
    space({ id: "launch" }),
    space({ id: "theirs", mine: false, by: { id: "m1", name: "Maya" } }),
    space({ id: "money" }),
  ];
  const keys = (items: { key: string }[]) => items.map((item) => item.key);
  // Pinned, More, then what members made: fixed, so nothing is dropped among those.
  const items = spaceItems(list, owner, false);
  assert.deepEqual(keys(items), ["head:pinned", "space:today", "space:feed", "head:more", "space:launch", "space:money", "head:theirs", "space:theirs"]);
  assert.deepEqual(items.filter((item) => item.kind === "fixed").map((item) => item.key), ["head:theirs", "space:theirs"]);
  // With nothing pinned the heading shows only while a space is dragged, as a place to drop one.
  const none = list.map((one) => ({ ...one, pinned: false }));
  assert.deepEqual(keys(spaceItems(none, owner, false)).slice(0, 2), ["head:more", "space:today"]);
  assert.deepEqual(keys(spaceItems(none, owner, true)).slice(0, 2), ["head:pinned", "head:more"]);

  // Within Pinned: the row on Home takes that order.
  assert.deepEqual(spaceDropPlan(list, owner, "feed", "pinned", 0), { order: ["feed", "today", "launch", "theirs", "money"], pinned: ["feed", "today"] });
  assert.equal(spaceDropPlan(list, owner, "feed", "pinned", 1), undefined, "dropped where it was");
  // Into Pinned from More: pinned, at that place.
  assert.deepEqual(spaceDropPlan(list, owner, "money", "pinned", 1), { order: ["today", "money", "feed", "launch", "theirs"], pinned: ["today", "money", "feed"] });
  // Out of Pinned: unpinned, among More at that place. What members made keeps its place.
  assert.deepEqual(spaceDropPlan(list, owner, "today", "more", 1), { order: ["feed", "launch", "theirs", "today", "money"], pinned: ["feed"] });
  assert.deepEqual(spaceDropPlan(list, owner, "today", "more", 2), { order: ["feed", "launch", "theirs", "money", "today"], pinned: ["feed"] });
  // Within More.
  assert.deepEqual(spaceDropPlan(list, owner, "money", "more", 0), { order: ["today", "feed", "money", "launch", "theirs"], pinned: ["today", "feed"] });
  assert.equal(spaceDropPlan(list, owner, "launch", "more", 0), undefined);
  assert.equal(spaceDropPlan(list, owner, "gone", "more", 0), undefined);
  // An index past the end is the end.
  assert.deepEqual(spaceDropPlan(list, owner, "launch", "pinned", 9)?.pinned, ["today", "feed", "launch"]);

  // Shown at once: the order and the pins of the plan; a space the plan does not name stays, last.
  const plan = spaceDropPlan(list, owner, "money", "pinned", 1)!;
  const now = applyArrangement([...list, space({ id: "new" })], plan);
  assert.deepEqual(now.map((one) => one.id + (one.pinned ? "*" : "")), ["today*", "money*", "feed*", "launch", "theirs", "new"]);
});

test("panels pinned to Home: a pin goes last, comes off, and shows only on its own computer", () => {
  const a = { spaceId: "s1", panelId: "p1" };
  const b = { spaceId: "s2", panelId: "p1" };
  assert.deepEqual(withPanelPin([a], b, true), [a, b]);
  // Pinned again, it is there once, at the end.
  assert.deepEqual(withPanelPin([a, b], a, true), [b, a]);
  assert.deepEqual(withPanelPin([a, b], a, false), [b]);
  assert.equal(hasPanelPin([a], a), true);
  assert.equal(hasPanelPin([a], b), false);
  // The oldest gives way past the most a phone keeps.
  const many = Array.from({ length: MAX_PANEL_PINS }, (_, n) => ({ spaceId: "s", panelId: "p" + n }));
  const full = withPanelPin(many, a, true);
  assert.equal(full.length, MAX_PANEL_PINS);
  assert.deepEqual([full[0], full.at(-1)], [many[1], a]);
  // A pin whose space this computer does not have is left out, not dropped.
  assert.deepEqual(panelPinsHere([a, b], [{ id: "s2" }]), [b]);
});

test("a pinned space's lines on Home, and what counts as an app", () => {
  assert.equal(pinnedLine(space({ count: 4, changed: 2 })), "4 panels · 2 changed");
  assert.equal(pinnedLine(space({ count: 4 })), "4 panels");
  assert.equal(pinnedLine(space({ builtin: "feed", count: 5, changed: 2 })), "2 new");
  assert.equal(moreLine(4, 3), "1 more");
  assert.equal(moreLine(3, 3), undefined);
  assert.equal(isApp({ blocks: [{ type: "html", html: "<p>x</p>" }] }), true);
  assert.equal(isApp({ blocks: [{ type: "markdown", text: "x" }] }), false);
});

test("spaceRoute encodes space id and optional panel highlight key", () => {
  assert.equal(spaceRoute(), "/spaces");
  assert.equal(spaceRoute("s_mf5nguxqz5"), "/space/s_mf5nguxqz5");
  assert.equal(spaceRoute("s_mf5nguxqz5", undefined, "morning-brief"), "/space/s_mf5nguxqz5?panel=morning-brief");
  assert.equal(spaceRoute("s_mf5nguxqz5", "p_1"), "/space/panel?spaceId=s_mf5nguxqz5&id=p_1");
});

test("unified sidebar pin order sync puts pinned spaces first and matches desktop multi-host pinRank order", () => {
  // Single-host pin places newly pinned space at the end of pinned, before unpinned spaces.
  const single = [
    space({ id: "today", pinned: true }),
    space({ id: "launch", pinned: false }),
    space({ id: "money", pinned: false }),
  ];
  assert.deepEqual(withPin(single, "money", true), {
    order: ["today", "money", "launch"],
    pinned: ["today", "money"],
  });

  // Multi-host unified pin order synced through team.views[person].spaces.pinOrder -> pinRank.
  const pinOrder = ["host:srv-b:custom-b", "builtin:today", "host:srv-a:custom-a"];
  const viewA = spaceView(
    { views: { owner: { spaces: { order: ["s-today-a", "custom-a"], pinned: ["s-today-a", "custom-a"], pinOrder } } } },
    [
      { id: "s-today-a", name: "Today", builtin: "today", createdBy: "owner", rev: 1, updatedAt: 100, items: [] },
      { id: "custom-a", name: "Alpha", createdBy: "owner", rev: 1, updatedAt: 100, items: [] },
    ],
    "owner",
    { serverId: "srv-a" },
  );
  const viewB = spaceView(
    { views: { owner: { spaces: { order: ["custom-b", "s-today-b"], pinned: ["custom-b", "s-today-b"], pinOrder } } } },
    [
      { id: "s-today-b", name: "Today", builtin: "today", createdBy: "owner", rev: 1, updatedAt: 100, items: [] },
      { id: "custom-b", name: "Beta", createdBy: "owner", rev: 1, updatedAt: 100, items: [] },
    ],
    "owner",
    { serverId: "srv-b" },
  );

  const merged = mergeUnifiedSpaces(
    [
      {
        pairing: { serverId: "srv-a", name: "Mac" } as never,
        link: "online",
        synced: true,
        parts: { spaces: viewA as unknown as SpaceSummary[] },
      } as never,
      {
        pairing: { serverId: "srv-b", name: "Linux" } as never,
        link: "online",
        synced: true,
        parts: {
          spaces: (viewB as unknown as SpaceSummary[]).map((s) => ({
            ...s,
            id: "srv-b~" + s.id,
            hostId: "srv-b",
            hostName: "Linux",
          })),
        },
      } as never,
    ],
    "srv-a",
  );
  assert.deepEqual(
    merged.filter((s) => s.pinned).map((s) => s.id),
    ["srv-b~custom-b", "unified~builtin~today", "custom-a"],
  );
});

test("mobile panelState capability-gates dbQuery and dbExec behind panel-sqlite-v1", async () => {
  // Check pure contract: panel-sqlite-v1 is exported by mock-backend unless BOTKINS_DEV_PANEL_SQLITE=off.
  const { MockBackend } = await import("../link-host/mock-backend.mjs");
  const full = new MockBackend();
  assert.ok(full.capabilities.includes("panel-sqlite-v1"));
  const prev = process.env.BOTKINS_DEV_PANEL_SQLITE;
  process.env.BOTKINS_DEV_PANEL_SQLITE = "off";
  try {
    const older = new MockBackend();
    assert.equal(older.capabilities.includes("panel-sqlite-v1"), false);
  } finally {
    if (prev === undefined) delete process.env.BOTKINS_DEV_PANEL_SQLITE;
    else process.env.BOTKINS_DEV_PANEL_SQLITE = prev;
  }
});

test("P0 #3 & P1 #6: mobile unified panel DB calls route strictly by panel ID, fail closed offline, and snapshot confirmation discloses SQLite tables", () => {
  const ctx = { primaryId: "srv-a", settingsHostId: "srv-a", poolIds: ["srv-a", "srv-b"] };

  // Primary panel with hostile SQL/params containing another host's scoped ID stays on primaryId untouched.
  const spoofedB = scopeId("srv-b", "leak");
  const spoofedParam = scopeId("srv-b", "secret");
  const localSql = `SELECT '${spoofedB}' AS x WHERE tag = ?`;
  const localParams = [spoofedParam];
  for (const method of ["spaces.dbQuery", "spaces.dbExec"]) {
    const routed = routeMobileCall(method, ["p_primary", localSql, localParams], ctx);
    assert.deepEqual(routed, { kind: "single", hostId: "srv-a", args: ["p_primary", localSql, localParams] });
  }

  // Secondary host panel unscopes ONLY args[0] and preserves SQL & params verbatim.
  const remotePanelScoped = scopeId("srv-b", "p_remote");
  const remoteSql = `SELECT '${scopeId("srv-b", "keep")}' AS a, '${scopeId("srv-a", "keep")}' AS b WHERE x = ?`;
  const remoteParams = [scopeId("srv-b", "keep-param")];
  assert.deepEqual(routeMobileCall("spaces.dbQuery", [remotePanelScoped, remoteSql, remoteParams], ctx), {
    kind: "single",
    hostId: "srv-b",
    args: ["p_remote", remoteSql, remoteParams],
  });

  // Unavailable host fails closed (never falls back to primaryId).
  const offlinePanelScoped = scopeId("srv-offline", "p_remote");
  for (const method of ["spaces.dbQuery", "spaces.dbExec", "spaces.versions", "spaces.rollback", "spaces.exportSnapshot"]) {
    const down = routeMobileCall(method, [offlinePanelScoped, "SELECT 1"], ctx);
    assert.equal(down.kind, "unavailable");
    if (down.kind === "unavailable") assert.equal(down.hostId, "srv-offline");
  }

  // Snapshot confirmation copy reflects multi-frame SQLite disclosure identically to desktop.
  assert.match(snapshotConfirmBody({ title: "Later SQLite", sqlite: true }), /database table rows/i);
  assert.doesNotMatch(snapshotConfirmBody({ title: "Plain", sqlite: false }), /database table rows/i);
});
