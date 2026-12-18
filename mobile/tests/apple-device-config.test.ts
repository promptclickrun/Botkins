import assert from "node:assert/strict";
import test from "node:test";
import config from "../app.config";
import { cleanSources, levelsOf } from "../src/device/tools";

test("the ordinary iPhone build includes HomeKit and Reminders, without granting either source", () => {
  assert.equal(config.ios?.entitlements?.["com.apple.developer.homekit"], true);
  assert.match(String(config.ios?.infoPlist?.NSHomeKitUsageDescription), /Apple Home/);
  assert.match(String(config.ios?.infoPlist?.NSRemindersFullAccessUsageDescription), /reminders/i);
  assert.deepEqual(cleanSources({}), {});
  assert.deepEqual(cleanSources({ calendar: "interact", music: "interact" }), { calendar: "interact", music: "interact" });
  assert.deepEqual(levelsOf("homekit"), ["off", "interact"]);
  assert.deepEqual(levelsOf("reminders"), ["off", "read", "interact"]);
});
