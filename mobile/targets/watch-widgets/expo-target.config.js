// apple-targets creates folders in name order. Keep this after "watch" so the extension
// can find its containing app on a clean prebuild.
const { images, entitlements, deploymentTarget } = require("../watch/expo-target.config");

/** @type {import('@bacons/apple-targets/app.plugin').Config} */
module.exports = {
  type: "watch-widget",
  name: "BotkinsWatchWidgets",
  displayName: "Botkins",
  bundleIdentifier: ".watchkitapp.widgets",
  deploymentTarget,
  frameworks: ["SwiftUI", "WidgetKit", "ImageIO"],
  entitlements,
  images,
};
