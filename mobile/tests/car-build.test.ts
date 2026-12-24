// The CarPlay build switch: off, the app has no trace of CarPlay; on, the car's scene joins the phone's.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { test } from "node:test";

const load = createRequire(__filename);
const mobile = join(__dirname, "..");
const read = (path: string) => readFileSync(join(mobile, path), "utf8");
const ENTITLEMENT = "com.apple.developer.carplay-voice-based-conversation";
const config = (on?: string) => execFileSync(process.execPath, ["--import", "tsx", "-e", "import('./app.config.ts').then(m => { const c = m.default.default ?? m.default; process.stdout.write(JSON.stringify(c)); })"], { cwd: mobile, encoding: "utf8", env: { ...process.env, BOTKINS_CARPLAY: on ?? "" } });

test("CarPlay is off unless the build asks for it", () => {
  for (const off of [config(), config("0")]) assert.doesNotMatch(off, /carplay/i);
  assert.match(config("1"), /withCarPlay/);
});

test("the switch adds the entitlement and the car's scene, and keeps the phone's", async () => {
  const phone = [{ UISceneConfigurationName: "Default Configuration", UISceneDelegateClassName: "$(PRODUCT_MODULE_NAME).SceneDelegate" }];
  const made = load("../plugins/withCarPlay.js")({ name: "Botkins", slug: "botkins" });
  const run = async (mod: string, modResults: Record<string, unknown>) => (await made.mods.ios[mod]({ ...made, modResults, modRequest: { projectRoot: mobile, platformProjectRoot: join(mobile, "ios"), modName: mod, platform: "ios", introspect: true, nextMod: async (next: unknown) => next } })).modResults;
  assert.deepEqual(await run("entitlements", { keep: true }), { keep: true, [ENTITLEMENT]: true });
  const plist = await run("infoPlist", { UIApplicationSceneManifest: { UIApplicationSupportsMultipleScenes: false, UISceneConfigurations: { UIWindowSceneSessionRoleApplication: phone } } });
  const scenes = plist.UIApplicationSceneManifest.UISceneConfigurations;
  assert.deepEqual(scenes.UIWindowSceneSessionRoleApplication, phone);
  assert.equal(scenes.CPTemplateApplicationSceneSessionRoleApplication[0].UISceneDelegateClassName, "$(PRODUCT_MODULE_NAME).CarScene");
  await assert.rejects(run("infoPlist", {}), /no phone scene/);
});

test("React Native's timers can still be put on the clock behind a locked iPhone (CarTimers.m)", () => {
  const ours = read("modules/botkins-car/ios/CarTimers.m");
  const timing = read("node_modules/react-native/React/CoreModules/RCTTiming.mm");
  assert.match(ours, /NSClassFromString\(@"RCTTiming"\)/);
  for (const name of ["appDidMoveToBackground", "appDidMoveToForeground"]) {
    assert.ok(ours.includes(`NSSelectorFromString(@"${name}")`));
    assert.ok(timing.includes(`- (void)${name}\n`), name + " is gone from React Native: look at CarTimers.m again");
  }
  assert.match(timing, /@synthesize pauseCallback/);
  assert.match(read("node_modules/react-native/React/Base/RCTDisplayLink.m"), /observer\.pauseCallback = \^/, "how CarTimers.m finds the timers");
});

test("the native half follows Apple's rules for the car", () => {
  const scene = read("plugins/carplay/CarScene.swift");
  assert.match(scene, /@available\(iOS 26\.4, \*\)\nfinal class CarScene/);
  assert.match(scene, /if #available\(iOS 27\.0, \*\)[\s\S]*backgroundImage: background/);
  const connect = scene.slice(scene.indexOf("didConnect controller"), scene.indexOf("didDisconnectInterfaceController"));
  assert.doesNotMatch(connect, /"opened"|setActive|setCategory/, "connecting the car starts nothing");
  assert.doesNotMatch(scene, /setCategory|AVAudioEngine|AVAudioRecorder/, "the call owns the sound");
  for (const file of ["modules/botkins-car/ios/BotkinsCarModule.swift", "modules/botkins-car/index.ts"]) assert.doesNotMatch(read(file), /import CarPlay/, "a build without the switch links no CarPlay");
});
