const { IOSConfig, withEntitlementsPlist, withInfoPlist, withXcodeProject } = require("expo/config-plugins");

// Botkins in CarPlay: the entitlement, the car's scene beside the phone's own, and its two source
// files in the app's target. app.config.ts adds this only with BOTKINS_CARPLAY=1. Without it the app
// has no trace of CarPlay, and modules/botkins-car says so.
const ENTITLEMENT = "com.apple.developer.carplay-voice-based-conversation";
const ROLE = "CPTemplateApplicationSceneSessionRoleApplication";

module.exports = config => {
  config = withEntitlementsPlist(config, mod => {
    mod.modResults[ENTITLEMENT] = true;
    return mod;
  });
  config = withInfoPlist(config, mod => {
    const manifest = mod.modResults.UIApplicationSceneManifest;
    // The template's own phone scene must be there: a manifest with only the car's would leave the phone without a window.
    if (!manifest?.UISceneConfigurations?.UIWindowSceneSessionRoleApplication) throw new Error("withCarPlay: the app template has no phone scene to add the car's to.");
    manifest.UISceneConfigurations[ROLE] = [{
      UISceneClassName: "CPTemplateApplicationScene",
      UISceneConfigurationName: "Car",
      UISceneDelegateClassName: "$(PRODUCT_MODULE_NAME).CarScene",
    }];
    return mod;
  });
  return withXcodeProject(config, mod => {
    for (const name of ["CarScene.swift", "CarFace.swift"]) {
      IOSConfig.XcodeUtils.addBuildSourceFileToGroup({ filepath: "../plugins/carplay/" + name, groupName: mod.modRequest.projectName, project: mod.modResults });
    }
    return mod;
  });
};
