// Onboarding helpers for phone pairing and setup (src/features/pair/onboarding.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ADVANCED_SETUP_LABEL,
  QR_HELP_STEPS,
  QR_HELP_TITLE,
  SETUP_WELCOME_SUBTITLE,
} from "../src/features/pair/onboarding";

test("QR pairing helper lists three numbered plain-English steps", () => {
  assert.equal(QR_HELP_TITLE, "Where is the QR code?");
  assert.equal(QR_HELP_STEPS.length, 3);
  assert.deepEqual(
    QR_HELP_STEPS.map((s) => [s.step, s.text]),
    [
      [1, "Open Botkins on your computer."],
      [2, "Open Settings, then Devices › Phone."],
      [3, "Choose Pair a phone: the code shows there."],
    ],
  );
  for (const step of QR_HELP_STEPS) {
    assert.doesNotMatch(step.text, /\u2014/);
  }
});

test("Welcome setup subtitle avoids Azure and uses plain computer wording", () => {
  assert.equal(SETUP_WELCOME_SUBTITLE, "On your Mac, Windows or Linux computer");
  assert.doesNotMatch(SETUP_WELCOME_SUBTITLE, /azure/i);
  assert.doesNotMatch(SETUP_WELCOME_SUBTITLE, /\u2014/);
  assert.equal(ADVANCED_SETUP_LABEL, "Advanced setup");
});

// Guided first launch on the phone (src/features/firstRun/logic.ts).
import { beginsSetup, encodeFirstRun, openStage, readFirstRun, resumesOver } from "../src/features/firstRun/logic";
import { ROW_WORDS } from "../src/features/firstRun/words";
import { SOURCES } from "../src/device/tools";

test("a fresh install starts setup once, on its first real connection, never in a demo", () => {
  const fresh = readFirstRun(null, 0).record;
  assert.equal(fresh.stage, "new");
  assert.equal(beginsSetup(fresh, "mac-1", false), true);
  assert.equal(beginsSetup(fresh, "mac-1", true), false);
  assert.equal(beginsSetup(fresh, undefined, false), false);
  assert.equal(beginsSetup({ stage: "done" }, "mac-1", false), false);
  assert.equal(beginsSetup({ stage: "access", host: "mac-1" }, "mac-2", false), false);
});

test("an upgrade with existing pairings is marked done and never replays setup", () => {
  const upgraded = readFirstRun(null, 2);
  assert.equal(upgraded.record.stage, "done");
  assert.ok(upgraded.persist && JSON.parse(upgraded.persist).stage === "done");
  // Unreadable keychain: unknown, never treated as new.
  assert.equal(readFirstRun(new Error("locked"), 0).record.stage, "unknown");
  assert.equal(beginsSetup(readFirstRun(new Error("locked"), 0).record, "mac-1", false), false);
  // Corrupt or foreign values end setup rather than replay it.
  assert.equal(readFirstRun("{nope", 0).record.stage, "done");
  assert.equal(readFirstRun(JSON.stringify({ v: 1, stage: "access" }), 0).record.stage, "done");
});

test("open setup belongs to its computer: a host change ends it, a round trip restores it", () => {
  const saved = readFirstRun(encodeFirstRun({ stage: "next", host: "mac-1" }), 1).record;
  assert.deepEqual(saved, { stage: "next", host: "mac-1" });
  assert.equal(openStage(saved, "mac-1"), "next");
  assert.equal(openStage(saved, "mac-2"), null);
  assert.equal(openStage(saved, undefined), null);
  assert.equal(openStage({ stage: "done" }, "mac-1"), null);
});

test("resumed setup replaces only the plain start screens, never a link or notification route", () => {
  for (const path of ["/", "/brief", "/conversation", "/welcome"]) assert.equal(resumesOver(path), true, path);
  for (const path of ["/chat/abc", "/join", "/settings/device", "/bot/new", "/first-run"]) assert.equal(resumesOver(path), false, path);
});

test("every device source has design B's words", () => {
  for (const source of SOURCES) assert.ok(ROW_WORDS[source]?.off, source);
});
