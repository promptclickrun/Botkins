const path = require("path");
const { getDefaultConfig } = require("expo/metro-config");

const config = getDefaultConfig(__dirname);

// Platform-neutral sources shared with the desktop app (see AGENTS.md, "Code shared with the computer").
config.watchFolders = [...(config.watchFolders ?? []), path.resolve(__dirname, "../desktop/src/shared")];
// Files there (the working-sound WAVs) resolve their imports, like react-native/asset-registry, from the phone's packages.
config.resolver.nodeModulesPaths = [...(config.resolver.nodeModulesPaths ?? []), path.resolve(__dirname, "node_modules")];

module.exports = config;
