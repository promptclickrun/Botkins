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
      [2, "Go to Settings, then Phone."],
      [3, "Turn on phone access: the code shows there."],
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
