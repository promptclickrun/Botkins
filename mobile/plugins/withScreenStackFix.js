// Android: carries react-native-screens' own fix for "Fragment already added: ScreenStackFragment"
// (https://github.com/software-mansion/react-native-screens/pull/4157, merged after 4.31.0).
// When the page under an open sheet goes away, the stack attaches everything from the page now showing
// up to the top, the sheet too, though it is still attached, and Android closes the app. Pairing does
// this: it takes Welcome away while the Pair sheet is open. Any sheet over a page that goes can.
// Delete this plugin once package.json has a react-native-screens release with that change.
const { withDangerousMod } = require("expo/config-plugins");
const { existsSync, readFileSync, writeFileSync } = require("node:fs");
const { dirname, join } = require("node:path");

const SOURCE = "android/src/main/java/com/swmansion/rnscreens/ScreenStack.kt";
const FIXED = /if \(wrapper\.fragment\.isAdded\) \{\s*transaction\.remove\(wrapper\.fragment\)\s*\}/;
// The only place that adds more than one screen at a time.
const ADD = /^( *)(?:\/\/[^\n]*\n *)?transaction\.add\(id, wrapper\.fragment\)/gm;

/** Takes an attached screen off before it is added again, so it keeps its view and its place in the order. */
function fixScreenStack(source) {
  if (FIXED.test(source)) return source;
  if (source.match(ADD)?.length !== 1) throw new Error("withScreenStackFix: ScreenStack.kt in react-native-screens has moved or changed. Check whether it includes pull request 4157, then delete or update this plugin.");
  return source.replace(ADD, (add, indent) => `${indent}if (wrapper.fragment.isAdded) {\n${indent}    transaction.remove(wrapper.fragment)\n${indent}}\n${add}`);
}

function withScreenStackFix(config) {
  return withDangerousMod(config, ["android", (mod) => {
    const file = join(dirname(require.resolve("react-native-screens/package.json", { paths: [mod.modRequest.projectRoot] })), SOURCE);
    const source = existsSync(file) ? readFileSync(file, "utf8") : "";
    const fixed = fixScreenStack(source);
    if (fixed !== source) writeFileSync(file, fixed);
    return mod;
  }]);
}

module.exports = withScreenStackFix;
module.exports.fixScreenStack = fixScreenStack;
module.exports.SOURCE = SOURCE;
