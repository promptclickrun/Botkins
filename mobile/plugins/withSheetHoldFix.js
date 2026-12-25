// Android: a sheet with `gestureEnabled: false` stays put, as it does on iPhone. react-native-screens
// stores the option and then drags the sheet anyway, and closes it on a tap beside it, so a swipe in
// Bot Studio dropped the look being made. Delete this plugin once react-native-screens reads the option.
const { withDangerousMod } = require("expo/config-plugins");
const { existsSync, readFileSync, writeFileSync } = require("node:fs");
const { dirname, join } = require("node:path");

const ROOT = "android/src/main/java/com/swmansion/rnscreens/";
/** Each file, the line the library has and what it becomes. */
const CHANGES = [
  // The option can change while the sheet is up (the Studio inside New bot), so the sheet hears of it.
  ["Screen.kt", "var isGestureEnabled = true", `var isGestureEnabled = true
        set(value) {
            field = value
            sheetBehavior?.isDraggable = value
        }`],
  ["bottomsheet/SheetDelegate.kt", "isDraggable = true", "isDraggable = screen.isGestureEnabled"],
  ["bottomsheet/DimmingViewManager.kt", "if (screen.sheetClosesOnTouchOutside) {", "if (screen.sheetClosesOnTouchOutside && screen.isGestureEnabled) {"],
];

function fixSheetHold(file, source) {
  const [, from, to] = CHANGES.find(([name]) => name === file);
  if (source.includes(to)) return source;
  if (source.split(from).length !== 2) throw new Error(`withSheetHoldFix: ${file} in react-native-screens has moved or changed. Check whether a sheet with gestureEnabled: false still drags away, then delete or update this plugin.`);
  return source.replace(from, to);
}

function withSheetHoldFix(config) {
  return withDangerousMod(config, ["android", (mod) => {
    const root = join(dirname(require.resolve("react-native-screens/package.json", { paths: [mod.modRequest.projectRoot] })), ROOT);
    for (const [file] of CHANGES) {
      const path = join(root, file);
      const source = existsSync(path) ? readFileSync(path, "utf8") : "";
      const fixed = fixSheetHold(file, source);
      if (fixed !== source) writeFileSync(path, fixed);
    }
    return mod;
  }]);
}

module.exports = withSheetHoldFix;
module.exports.fixSheetHold = fixSheetHold;
module.exports.FILES = CHANGES.map(([file]) => file);
module.exports.ROOT = ROOT;
