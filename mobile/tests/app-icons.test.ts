// The icons in Settings › Appearance: every choice has its art, Android has one launcher entry per
// icon with one of them on, and the build and the phone agree on the names.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { APP_ICONS, appIconTitle } from "../src/features/settings/appIcons";

const root = new URL("../", import.meta.url);
const { launcherAliases } = createRequire(import.meta.url)("../plugins/withAppIcons.js");
const read = (path: string) => readFileSync(new URL(path, root), "utf8");

test("iPhone also has the icon that follows light and dark; Android has the four", () => {
  assert.deepEqual(APP_ICONS("ios"), [null, "light", "dark", "black", "white"]);
  assert.deepEqual(APP_ICONS("android"), ["light", "dark", "black", "white"]);
  assert.deepEqual(APP_ICONS("ios").map(appIconTitle), ["Automatic", "Light", "Dark", "Black", "White"]);
});

test("every icon has its art, and iPhone's has no alpha channel", () => {
  for (const id of APP_ICONS("android")) {
    const art = readFileSync(new URL(`assets/images/app-icons/${id}.png`, root));
    assert.deepEqual([art.readUInt32BE(16), art.readUInt32BE(20), art[25]], [1024, 1024, 2], id!);
    for (const name of [id, id + "_foreground"]) assert.ok(existsSync(new URL(`assets/images/app-icons/android/${name}.png`, root)), name!);
  }
});

test("Android opens from one enabled alias, and links still reach the activity", () => {
  const launcher = { action: [{ $: { "android:name": "android.intent.action.MAIN" } }], category: [{ $: { "android:name": "android.intent.category.LAUNCHER" } }] };
  const link = { action: [{ $: { "android:name": "android.intent.action.VIEW" } }], data: [{ $: { "android:scheme": "botkins" } }] };
  const app: any = { activity: [{ $: { "android:name": ".MainActivity" }, "intent-filter": [launcher, link] }] };
  launcherAliases(app);
  launcherAliases(app); // A second prebuild adds nothing.
  assert.deepEqual(app.activity[0]["intent-filter"], [link]);
  assert.deepEqual(app["activity-alias"].map((alias: any) => [alias.$["android:name"], alias.$["android:enabled"]]),
    [[".AppIcon_light", "true"], [".AppIcon_dark", "false"], [".AppIcon_black", "false"], [".AppIcon_white", "false"]]);
});

test("the native halves use the build's names", () => {
  assert.match(read("modules/botkins-app-icon/ios/BotkinsAppIconModule.swift"), /prefix = "AppIcon-"/);
  assert.match(read("plugins/withAppIcons.js"), /"AppIcon-" \+ id/);
  assert.match(read("modules/botkins-app-icon/android/src/main/java/app/botkins/appicon/BotkinsAppIconModule.kt"), /ALIAS = "\.AppIcon_"/);
});
