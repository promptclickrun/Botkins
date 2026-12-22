const { AndroidConfig, withAndroidManifest, withDangerousMod, withXcodeProject } = require("expo/config-plugins");
const { copyFileSync, mkdirSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const ICONS = require("./appIcons.json");

// The icons a person can pick in Settings › Appearance. modules/botkins-app-icon changes between them.
const ART = "assets/images/app-icons";
const LAUNCHER = "android.intent.category.LAUNCHER";

/** iPhone: an icon set beside the app's own for each. A pick stays as it is in light and dark. */
function withIosSets(config) {
  return withDangerousMod(config, ["ios", (mod) => {
    const { projectRoot, platformProjectRoot, projectName } = mod.modRequest;
    for (const { id } of ICONS) {
      const set = join(platformProjectRoot, projectName, "Images.xcassets", "AppIcon-" + id + ".appiconset");
      mkdirSync(set, { recursive: true });
      copyFileSync(join(projectRoot, ART, id + ".png"), join(set, "icon.png"));
      copyFileSync(join(projectRoot, "assets/images/icon-tinted.png"), join(set, "tinted.png"));
      const image = (filename, value) => ({ ...(value ? { appearances: [{ appearance: "luminosity", value }] } : {}), filename, idiom: "universal", platform: "ios", size: "1024x1024" });
      writeFileSync(join(set, "Contents.json"), JSON.stringify({ images: [image("icon.png"), image("icon.png", "dark"), image("tinted.png", "tinted")], info: { author: "expo", version: 1 } }, null, 2));
    }
    return mod;
  }]);
}

/** Only the app's own target has these sets: the Watch app and the extensions keep one icon. */
function withIosSetting(config) {
  return withXcodeProject(config, (mod) => {
    const project = mod.modResults;
    const { firstTarget } = project.getFirstTarget();
    const list = project.pbxXCConfigurationList()[firstTarget.buildConfigurationList];
    const builds = project.pbxXCBuildConfigurationSection();
    for (const { value } of list.buildConfigurations) {
      builds[value].buildSettings.ASSETCATALOG_COMPILER_ALTERNATE_APPICON_NAMES = '"' + ICONS.map(({ id }) => "AppIcon-" + id).join(" ") + '"';
    }
    return mod;
  });
}

function withAndroidArt(config) {
  return withDangerousMod(config, ["android", (mod) => {
    const { projectRoot, platformProjectRoot } = mod.modRequest;
    const res = join(platformProjectRoot, "app/src/main/res");
    const into = (folder, name, body) => {
      mkdirSync(join(res, folder), { recursive: true });
      writeFileSync(join(res, folder, name), body);
    };
    const copy = (from, folder, name) => {
      mkdirSync(join(res, folder), { recursive: true });
      copyFileSync(join(projectRoot, ART, "android", from), join(res, folder, name));
    };
    for (const { id } of ICONS) {
      copy(id + ".png", "mipmap-xxxhdpi", "app_icon_" + id + ".png");
      copy(id + "_foreground.png", "mipmap-xxxhdpi", "app_icon_" + id + "_foreground.png");
      into("mipmap-anydpi-v26", "app_icon_" + id + ".xml", `<?xml version="1.0" encoding="utf-8"?>
<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">
    <background android:drawable="@color/app_icon_${id}"/>
    <foreground android:drawable="@mipmap/app_icon_${id}_foreground"/>
    <monochrome android:drawable="@mipmap/ic_launcher_monochrome"/>
</adaptive-icon>
`);
    }
    into("values", "app_icons.xml", `<?xml version="1.0" encoding="utf-8"?>
<resources>
${ICONS.map(({ id, background }) => `    <color name="app_icon_${id}">${background}</color>`).join("\n")}
</resources>
`);
    return mod;
  }]);
}

/** Moves the launcher entry off the activity and onto one alias per icon. */
function launcherAliases(application) {
  const main = application.activity.find((activity) => activity.$["android:name"] === ".MainActivity");
  if (!main) throw new Error("withAppIcons: MainActivity was not found.");
  const launches = (filter) => filter.category?.some((category) => category.$["android:name"] === LAUNCHER);
  main["intent-filter"] = (main["intent-filter"] ?? []).filter((filter) => !launches(filter));
  application["activity-alias"] = [
    ...(application["activity-alias"] ?? []).filter((alias) => !alias.$["android:name"].startsWith(".AppIcon_")),
    ...ICONS.map(({ id }, index) => ({
      $: {
        "android:name": ".AppIcon_" + id,
        "android:targetActivity": ".MainActivity",
        "android:enabled": index === 0 ? "true" : "false",
        "android:exported": "true",
        "android:icon": "@mipmap/app_icon_" + id,
        "android:roundIcon": "@mipmap/app_icon_" + id,
      },
      "intent-filter": [{
        action: [{ $: { "android:name": "android.intent.action.MAIN" } }],
        category: [{ $: { "android:name": LAUNCHER } }],
      }],
    })),
  ];
}
function withAndroidEntries(config) {
  return withAndroidManifest(config, (mod) => {
    launcherAliases(AndroidConfig.Manifest.getMainApplicationOrThrow(mod.modResults));
    return mod;
  });
}

module.exports = (config) => withAndroidEntries(withAndroidArt(withIosSetting(withIosSets(config))));
module.exports.launcherAliases = launcherAliases;
