// Android: a full-height sheet opens below the clock. react-native-screens takes the status bar's height
// off a sheet only once the window has told it, which happens after the first sheet is laid out, so Edit
// bot opened under the clock. Here it asks the window when it doesn't know yet. Sizing the sheet from
// JavaScript instead leaves room above it, and the library moves a sheet up into that room for the keyboard.
// Delete this plugin once react-native-screens reads the inset before the first layout.
const { withDangerousMod } = require("expo/config-plugins");
const { existsSync, readFileSync, writeFileSync } = require("node:fs");
const { dirname, join } = require("node:path");

const SOURCE = "android/src/main/java/com/swmansion/rnscreens/bottomsheet/SheetDelegate.kt";
const ROOM = "tryResolveContainerHeight()?.let { it - lastTopInset }";
const FIXED = `tryResolveContainerHeight()?.let { it - knownTopInset() }

    private fun knownTopInset(): Int {
        if (lastTopInset == 0) {
            screen.reactContext.currentActivity?.window?.decorView
                ?.let { androidx.core.view.ViewCompat.getRootWindowInsets(it) }
                ?.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
                ?.let { lastTopInset = it.top }
        }
        return lastTopInset
    }`;

function fixSheetRoom(source) {
  if (source.includes(FIXED)) return source;
  if (source.split(ROOM).length !== 2 || !source.includes("private var lastTopInset: Int = 0")) throw new Error("withSheetRoomFix: SheetDelegate.kt in react-native-screens has moved or changed. Check whether a full-height sheet still opens under the status bar, then delete or update this plugin.");
  return source.replace(ROOM, FIXED);
}

function withSheetRoomFix(config) {
  return withDangerousMod(config, ["android", (mod) => {
    const file = join(dirname(require.resolve("react-native-screens/package.json", { paths: [mod.modRequest.projectRoot] })), SOURCE);
    const source = existsSync(file) ? readFileSync(file, "utf8") : "";
    const fixed = fixSheetRoom(source);
    if (fixed !== source) writeFileSync(file, fixed);
    return mod;
  }]);
}

module.exports = withSheetRoomFix;
module.exports.fixSheetRoom = fixSheetRoom;
module.exports.SOURCE = SOURCE;
