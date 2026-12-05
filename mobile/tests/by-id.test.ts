// Rows by id for useChat and useBot (src/state/byId.ts): same answer as `find`, read again for a new list.
import assert from "node:assert/strict";
import { test } from "node:test";
import { byId } from "../src/state/byId";

const rows = (n: number, tag = "") => Array.from({ length: n }, (_, i) => ({ id: `c${i}`, tag }));

test("byId gives what find gives, for short and long lists", () => {
  for (const n of [0, 5, 63, 64, 700]) {
    const list = rows(n);
    for (const id of ["c0", `c${n - 1}`, `c${n >> 1}`, "gone"]) assert.equal(byId(list, id), list.find((row) => row.id === id));
  }
  assert.equal(byId(undefined, "c0"), undefined);
  assert.equal(byId(rows(700), undefined), undefined);
});

test("a resent list is read again, and the first row with an id wins", () => {
  const first = rows(700, "old");
  assert.equal(byId(first, "c9")?.tag, "old");
  const second = rows(700, "new");
  assert.equal(byId(second, "c9")?.tag, "new");
  const twice = [...rows(700, "a"), { id: "c9", tag: "b" }];
  assert.equal(byId(twice, "c9")?.tag, "a");
});
