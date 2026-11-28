// The StopWatch's battery gauge, on this computer (firmware/host/battery_test.cpp against
// firmware/esp32/boards/m5stack-stopwatch/battery.hpp): what the M5PM1's readings mean.
//
//   sh firmware/build-host.sh && node --test tests/*.test.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const BATTERY = process.env.BOTKINS_GADGET_BATTERY ?? join(here, "../firmware/build/botkins-gadget-battery");

test("the battery gauge reads the M5PM1 as its library does, and shows charging only on charge current", () => {
  let output;
  try {
    output = execFileSync(BATTERY, [], { encoding: "utf8" });
  } catch (error) {
    assert.fail(`${error.stdout ?? ""}${error.message}`);
  }
  assert.match(output, /battery checks ok/);
});
