import type { ExpoConfig } from "expo/config";
import { version } from "./package.json";

const remindersPermission = "Let Botkins find and manage reminders for the bots you allow in Device access. You confirm each deletion on this iPhone.";

// Only the release scripts opt in. An ordinary build has no remote update endpoint.
const channel = process.env.BOTKINS_OTA_CHANNEL;
const runtime = process.env.BOTKINS_OTA_RUNTIME;
if (channel && (!["beta", "production"].includes(channel) ||
    !runtime || !new RegExp(`^botkins-(ios|android)-${channel}-[a-f0-9]{64}$`).test(runtime))) {
  throw new Error("Generate the signed update runtime with ota/native.mjs before prebuild.");
}

const config: ExpoConfig = {
  ...(channel ? {
    runtimeVersion: runtime,
    updates: {
      enabled: true,
      url: "https://updates.botkins.app/manifest",
      requestHeaders: { "expo-channel-name": channel },
      checkAutomatically: "ON_LOAD",
      fallbackToCacheTimeout: 0,
      useEmbeddedUpdate: true,
      codeSigningCertificate: "./ota/certificate.crt",
      codeSigningMetadata: { keyid: "main", alg: "rsa-v1_5-sha256" },
    },
  } : { updates: { enabled: false } }),
  name: "Botkins",
  slug: "botkins",
  version,
  // The app holds itself upright (src/app/_layout.tsx) and lets go only for the computer's screen.
  orientation: "default",
  icon: "./assets/images/icon.png",
  scheme: "botkins",
  userInterfaceStyle: "automatic",
  ios: {
    bundleIdentifier: "app.botkins.mobile",
    icon: { light: "./assets/images/icon.png", dark: "./assets/images/icon-dark.png", tinted: "./assets/images/icon-tinted.png" },
    // iOS 18: the speech models that run on the phone (modules/botkins-speech) need it, Phonon's
    // Core ML models and Parakeet's int4 encoder both. The extensions and the Watch app keep their own minimums (targets/).
    deploymentTarget: "18.0",
    // The Watch app and extensions in targets/ are signed for the same team.
    appleTeamId: process.env.TEAM_ID,
    // Each upload to TestFlight needs a higher number: scripts/testflight.sh passes it in.
    buildNumber: process.env.BOTKINS_BUILD ?? "1",
    supportsTablet: true,
    infoPlist: {
      NSRemindersFullAccessUsageDescription: remindersPermission,
      NSHomeKitUsageDescription: "Let your chosen bots read Apple Home rooms, accessories, scenes and live values. With Interact, bots can also run scenes and control supported accessories.",
      // The native stack sets the icon color for the visible screen, including on iOS 27.
      UIViewControllerBasedStatusBarAppearance: true,
      // The desktop link is plain HTTP on the local network (or a tailnet); every message on it
      // is encrypted by the app itself (src/link). The tailnet range (Tailscale's 100.64.0.0/10) is
      // listed on its own: with only NSAllowsLocalNetworking, an iPhone sent nothing to a computer's
      // tailnet address (Safari on the same phone reached it) and stayed on the relay.
      NSAppTransportSecurity: {
        NSAllowsLocalNetworking: true,
        NSExceptionDomains: { "100.64.0.0/10": { NSExceptionAllowsInsecureHTTPLoads: true } },
      },
      // App Store Connect reads this encryption declaration for each build.
      ITSAppUsesNonExemptEncryption: false,
      NSLocalNetworkUsageDescription: "Botkins finds and connects to your computer on your local network.",
      NSAlarmKitUsageDescription: "Botkins sets alarms you ask for and shows upcoming Botkins alarms in My to-dos.",
      NSAppleMusicUsageDescription: "Botkins lets your bots search, play, and change Apple Music only when you turn on Music under Device access.",
      // Supports phone-owned background live voice + Picture-in-Picture and Watch-owned voice sessions.
      UIBackgroundModes: ["audio"],
      // What the app may look for on the network: the desktop app's own announcement.
      NSBonjourServices: ["_botkins._tcp"],
      // A chat's running turn shows on the Lock Screen and in the Dynamic Island.
      NSSupportsLiveActivities: true,
      NSSupportsLiveActivitiesFrequentUpdates: true,
      // Where the key for sealed notifications is kept, so the notification extension can read it (modules/botkins-activity).
      BotkinsKeychainGroup: "$(AppIdentifierPrefix)app.botkins.mobile.shared",
      // Dedicated keychain group shared only with BotkinsShare so the Share Extension can send directly over the encrypted link.
      BotkinsShareKeychainGroup: "$(AppIdentifierPrefix)app.botkins.mobile.share",
      // Where the app saves what the widgets show (src/state/widgetData.ts); the widget extension reads it there.
      BotkinsAppGroup: "group.app.botkins.mobile",
    },
    entitlements: {
      // The capability belongs to the app. Access stays off until enabled on this iPhone.
      "com.apple.developer.homekit": true,
      // To let a bot's request break through a Focus, turn on "Time Sensitive Notifications" for the
      // app's identifier in the Apple developer account (it can't be done through the API), remake the
      // profile, and add `"com.apple.developer.usernotifications.time-sensitive": true` here. The
      // computer already marks requests that way; without the entitlement they arrive as ordinary ones.
      // The app's own group stays first, so what it already saved (the pairing) is still found.
      "keychain-access-groups": [
        "$(AppIdentifierPrefix)app.botkins.mobile",
        "$(AppIdentifierPrefix)app.botkins.mobile.shared",
        "$(AppIdentifierPrefix)app.botkins.mobile.share",
      ],
      // Shared with the widget extension: the widgets' snapshot (docs/live-cards.md, section 8).
      "com.apple.security.application-groups": ["group.app.botkins.mobile"],
    },
  },
  android: {
    package: "app.botkins.mobile",
    // Each upload to Google Play needs a higher number: scripts/android-play.sh passes it in.
    versionCode: Number(process.env.BOTKINS_BUILD ?? "1"),
    // Enables Android's native predictive back gesture (android:enableOnBackInvokedCallback="true").
    predictiveBackGestureEnabled: true,
    adaptiveIcon: {
      backgroundColor: "#ff9dbd",
      foregroundImage: "./assets/images/adaptive-foreground.png",
      monochromeImage: "./assets/images/adaptive-monochrome.png",
    },
  },
  plugins: [
    "expo-router",
    [
      "expo-splash-screen",
      {
        // The pink face alone. src/ui/LaunchCover.tsx draws it in the same place and brings up the others.
        backgroundColor: "#ff9dbd",
        image: "./assets/images/splash.png",
        imageWidth: 240,
        dark: { backgroundColor: "#4b1a30", image: "./assets/images/splash-dark.png" },
      },
    ],
    [
      "expo-camera",
      {
        cameraPermission: "Botkins uses the camera to scan the pairing code and to take a photo for a message.",
        // The same sentence as the voice plugins below: each plugin that knows the microphone writes its own, and the last one wins.
        microphonePermission: "Botkins uses the microphone when you dictate a message or talk with a bot.",
        recordAudioAndroid: false,
      },
    ],
    [
      "expo-font",
      {
        // The design kit's faces. iOS reads each family's name from its files.
        // Lora is one of the fonts a person can pick in Settings › Appearance; the other choices are the phone's own.
        ios: {
          fonts: [
            "./assets/fonts/DejaVuSerif-Bold.ttf",
            "./assets/fonts/OpenSans-Regular.ttf",
            "./assets/fonts/OpenSans-SemiBold.ttf",
            "./assets/fonts/OpenSans-Bold.ttf",
            "./assets/fonts/Lora-Regular.ttf",
            "./assets/fonts/Lora-Italic.ttf",
            "./assets/fonts/Lora-SemiBold.ttf",
            "./assets/fonts/Lora-Bold.ttf",
          ],
        },
        android: {
          fonts: [
            { fontFamily: "DejaVu Serif", fontDefinitions: [{ path: "./assets/fonts/DejaVuSerif-Bold.ttf", weight: 700 }] },
            {
              fontFamily: "Open Sans",
              fontDefinitions: [
                { path: "./assets/fonts/OpenSans-Regular.ttf", weight: 400 },
                { path: "./assets/fonts/OpenSans-SemiBold.ttf", weight: 600 },
                { path: "./assets/fonts/OpenSans-Bold.ttf", weight: 700 },
              ],
            },
            {
              fontFamily: "Lora",
              fontDefinitions: [
                { path: "./assets/fonts/Lora-Regular.ttf", weight: 400 },
                { path: "./assets/fonts/Lora-Italic.ttf", weight: 400, style: "italic" },
                { path: "./assets/fonts/Lora-SemiBold.ttf", weight: 600 },
                { path: "./assets/fonts/Lora-Bold.ttf", weight: 700 },
              ],
            },
          ],
        },
      },
    ],
    "expo-secure-store",
    ["expo-image-picker", { photosPermission: "Botkins attaches the photos you choose to a message, and shows your bots the photos they ask for when you turn on Photos under Device access.", cameraPermission: "Botkins uses the camera to scan the pairing code and to take a photo for a message.", microphonePermission: "Botkins uses the microphone when you dictate a message or talk with a bot." }],
    ["expo-local-authentication", { faceIDPermission: "Botkins checks it is you before showing your computer's screen or your credentials, and before letting phones use a computer's screen." }],
    "expo-screen-orientation",
    // WebRTC refers to a decoder class it does not ship; R8 fails a release build without these rules.
    ["expo-build-properties", { android: { usesCleartextTraffic: true, extraProguardRules: [
      "-keep class org.webrtc.** { *; }",
      "-dontwarn org.webrtc.**",
      // Room invokes generated database constructors by reflection during WorkManager startup.
      "-keep class * extends androidx.room.RoomDatabase { <init>(); }",
    ].join("\n") } }],
    "@react-native-community/datetimepicker",
    "expo-web-browser",
    // Notifications. A build for TestFlight (scripts/testflight.sh sets BOTKINS_BUILD) uses Apple's production service.
    ["expo-notifications", { icon: "./assets/images/notification.png", color: "#ff9dbd", mode: process.env.BOTKINS_BUILD ? "production" : "development", enableBackgroundRemoteNotifications: true }],
    // Device access (Tools › Device access): what bots may use on this phone, each switched on by the person.
    ["expo-calendar", { calendarPermission: "Botkins reads and changes your calendar for your bots, when you turn on Calendar under Device access.", remindersPermission }],
    ["expo-contacts", { contactsPermission: "Botkins looks up and changes your contacts for your bots, when you turn on Contacts under Device access." }],
    ["expo-location", {
      locationWhenInUsePermission: "Botkins uses your location when you pick a place or share it with your bots through Device access.",
      locationAlwaysPermission: "Botkins uses your location in the background only if you turn it on: Places in Settings detects when you arrive at or leave named places, and Location set to Always under Device access lets your bots check where your phone is.",
      locationAlwaysAndWhenInUsePermission: "Botkins uses your location in the background only if you turn it on: Places in Settings detects when you arrive at or leave named places, and Location set to Always under Device access lets your bots check where your phone is.",
      isIosBackgroundLocationEnabled: true,
      isAndroidBackgroundLocationEnabled: true,
    }],
    ["expo-media-library", { photosPermission: "Botkins attaches the photos you choose to a message, and shows your bots the photos they ask for when you turn on Photos under Device access.", savePhotosPermission: "Botkins saves pictures your bots make to your photo library." }],
    "expo-mail-composer",
    ["@kingstinct/react-native-healthkit", { NSHealthShareUsageDescription: "Botkins reads your Health data for your bots, when you turn on Health under Device access.", NSHealthUpdateUsageDescription: "Botkins writes the Health records you ask a bot to log.", background: false }],
    // Voice: dictation, reading replies aloud, and live voice. These come after the camera and photo
    // plugins above, which leave the microphone out, so the microphone's reason is the one set here.
    ["expo-audio", { microphonePermission: "Botkins uses the microphone when you dictate a message or talk with a bot.", enableBackgroundRecording: true, enableBackgroundPlayback: true }],
    ["expo-video", { supportsBackgroundPlayback: false, supportsPictureInPicture: true }],
    ["expo-speech-recognition", { microphonePermission: "Botkins uses the microphone when you dictate a message or talk with a bot.", speechRecognitionPermission: "Botkins turns what you say into the text of a message." }],
    ["@config-plugins/react-native-webrtc", { cameraPermission: "Botkins uses the camera to scan the pairing code and to take a photo for a message.", microphonePermission: "Botkins uses the microphone when you dictate a message or talk with a bot." }],
    // The chat cache's database (src/state/chatCacheDb.ts). Plain SQLite: no FTS, SQLCipher or extensions.
    "expo-sqlite",
    // The Watch app, Live Activities/widgets, and notification extensions (targets/).
    "@bacons/apple-targets",
    "./plugins/withShortcuts.js",
    // Background live voice foreground service and Picture-in-Picture config on Android.
    "./plugins/withBackgroundVoice.js",
    // Sharing the whole screen keeps running in other apps (modules/botkins-screen, iOS 27).
    "./plugins/withScreenCapture.js",
    // Botkins in CarPlay. Off by default. A build with it: BOTKINS_CARPLAY=1 for the prebuild, signed with
    // a profile that has the CarPlay voice permission (scripts/ExportOptions.plist names it).
    ...(process.env.BOTKINS_CARPLAY === "1" ? ["./plugins/withCarPlay"] : []),
    // The icons a person can pick in Settings › Appearance (modules/botkins-app-icon).
    "./plugins/withAppIcons.js",
    // Android: a sheet stays open when the page under it goes away (plugins/withScreenStackFix.js).
    "./plugins/withScreenStackFix.js",
    // Android: a full-height sheet opens below the clock (plugins/withSheetRoomFix.js).
    "./plugins/withSheetRoomFix.js",
    // Android release signing with the Play upload key (plugins/withAndroidRelease.js).
    "./plugins/withAndroidRelease.js",
  ],
  experiments: { typedRoutes: true, reactCompiler: true },
};

export default config;
