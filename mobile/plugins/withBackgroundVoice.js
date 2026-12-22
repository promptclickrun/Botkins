// Configures Android for background live voice and Picture-in-Picture:
// - MainActivity supports PiP and handles PiP and folding (another display, another density) without restarting
// - Registers foreground-service permissions and BotkinsVoiceService (microphone type)
const { AndroidConfig, withAndroidManifest } = require("expo/config-plugins");

const SERVICE_NAME = "app.botkins.audio.BotkinsVoiceService";
const PIP_CONFIG_CHANGES = ["screenSize", "smallestScreenSize", "screenLayout", "orientation", "density"];
const REQUIRED_PERMISSIONS = [
  "android.permission.FOREGROUND_SERVICE",
  "android.permission.FOREGROUND_SERVICE_MICROPHONE",
];

function ensurePermissions(manifest) {
  manifest["uses-permission"] ??= [];
  const existing = new Set(
    manifest["uses-permission"].map((entry) => entry.$?.["android:name"]).filter(Boolean),
  );
  for (const name of REQUIRED_PERMISSIONS) {
    if (!existing.has(name)) {
      manifest["uses-permission"].push({ $: { "android:name": name } });
    }
  }
}

function ensureMainActivityPiP(application) {
  const activities = application.activity ?? [];
  const main =
    activities.find((activity) => activity.$?.["android:name"] === ".MainActivity") ??
    activities.find((activity) =>
      (activity["intent-filter"] ?? []).some((filter) =>
        (filter.action ?? []).some((action) => action.$?.["android:name"] === "android.intent.action.MAIN"),
      ),
    );
  if (!main) return;
  main.$ ??= {};
  main.$["android:supportsPictureInPicture"] = "true";
  const current = String(main.$["android:configChanges"] ?? "")
    .split("|")
    .map((part) => part.trim())
    .filter(Boolean);
  for (const flag of PIP_CONFIG_CHANGES) {
    if (!current.includes(flag)) current.push(flag);
  }
  main.$["android:configChanges"] = current.join("|");
}

function ensureVoiceService(application) {
  application.service ??= [];
  const existing = application.service.find((service) => service.$?.["android:name"] === SERVICE_NAME);
  if (existing) {
    existing.$["android:exported"] = "false";
    existing.$["android:foregroundServiceType"] = "microphone";
    return;
  }
  application.service.push({
    $: {
      "android:name": SERVICE_NAME,
      "android:exported": "false",
      "android:foregroundServiceType": "microphone",
    },
  });
}

function patchAndroidManifest(modResults) {
  const manifest = modResults.manifest;
  ensurePermissions(manifest);
  const application = AndroidConfig.Manifest.getMainApplicationOrThrow(modResults);
  ensureMainActivityPiP(application);
  ensureVoiceService(application);
  return modResults;
}

function withBackgroundVoice(config) {
  return withAndroidManifest(config, (mod) => {
    patchAndroidManifest(mod.modResults);
    return mod;
  });
}

withBackgroundVoice.patchAndroidManifest = patchAndroidManifest;
module.exports = withBackgroundVoice;
