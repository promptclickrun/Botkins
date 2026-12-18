// Lets screen sharing of the whole display (modules/botkins-screen) keep running while the person
// uses other apps: ScreenCaptureKit on iOS 27 stops such a stream without the `screen-capture`
// background mode (SCStreamErrorMissingBackgroundMode). Sharing only Botkins does not need it.
// The mode is added beside the ones already declared (`audio` for live voice), never in their place.
const { withInfoPlist } = require("expo/config-plugins");

const MODE = "screen-capture";

function addScreenCaptureMode(infoPlist) {
  const modes = Array.isArray(infoPlist.UIBackgroundModes) ? infoPlist.UIBackgroundModes : [];
  infoPlist.UIBackgroundModes = modes.includes(MODE) ? modes : [...modes, MODE];
  return infoPlist;
}

function withScreenCapture(config) {
  return withInfoPlist(config, (mod) => {
    addScreenCaptureMode(mod.modResults);
    return mod;
  });
}

withScreenCapture.addScreenCaptureMode = addScreenCaptureMode;
module.exports = withScreenCapture;
