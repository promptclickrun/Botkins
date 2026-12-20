const path = require("path");
const { execFileSync } = require("node:child_process");
const { getDefaultConfig } = require("expo/metro-config");

// Release and local builds can reuse node_modules. Refresh the offline editor before Metro indexes assets.
execFileSync(process.execPath, ["../desktop/scripts/build-pdf-editor.mjs", "--mobile"], { cwd: __dirname, stdio: "inherit" });

const config = getDefaultConfig(__dirname);
// Expo's cached DOM transforms contain absolute component paths. A second checkout
// must not resolve PlanDocument.dom.tsx through the first checkout's directory.
config.cacheVersion = `${config.cacheVersion}:${__dirname}`;

// Platform-neutral sources shared with the desktop app (see AGENTS.md, "Code shared with the computer").
config.watchFolders = [...(config.watchFolders ?? []), path.resolve(__dirname, "../desktop/src/shared")];
// Files there (the working-sound WAVs) resolve their imports, like react-native/asset-registry, from the phone's packages.
config.resolver.nodeModulesPaths = [...(config.resolver.nodeModulesPaths ?? []), path.resolve(__dirname, "node_modules")];

module.exports = config;
