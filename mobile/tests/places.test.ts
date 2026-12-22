import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { oldPlaceRoute, placeRoute, PLACES, placesFor, type Viewer } from "../src/features/all/places";

const OWNER: Viewer = { member: false, spaces: true, today: true };

test("every place has a page of its own to open", () => {
  for (const { id, route } of PLACES) {
    const file = new URL("../src/app" + route, import.meta.url);
    assert.ok(existsSync(file.pathname + ".tsx") || existsSync(file.pathname + "/index.tsx"), id);
    assert.equal(placeRoute(id), route);
  }
  assert.equal(new Set(PLACES.map((place) => place.id)).size, PLACES.length);
});

test("a person has the places their role and their computer give them", () => {
  assert.equal(placesFor(OWNER).length, PLACES.length);
  assert.deepEqual(placesFor({ member: true, spaces: false, today: false }), ["chats", "market", "activity", "todos"]);
  const restricted = { member: true, spaces: false, today: false, chats: false, market: false };
  assert.deepEqual(placesFor(restricted), ["todos"]);
  assert.deepEqual(placesFor({ ...restricted, projects: true, tasks: true, wiki: true }), ["projects", "tasks", "wiki", "todos"]);
});

test("an address from before Face opens the same place, and an unknown one opens Home", () => {
  for (const { id, route } of PLACES) assert.equal(oldPlaceRoute(id), route);
  assert.equal(oldPlaceRoute("home"), "/bots");
  assert.equal(oldPlaceRoute("work"), "/work/tasks");
  for (const gone of ["inbox", "gone"]) assert.equal(oldPlaceRoute(gone), "/face");
  assert.equal(oldPlaceRoute(undefined), "/face");
});
