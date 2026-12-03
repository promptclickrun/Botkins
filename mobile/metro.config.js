const path = require("path");
const { getDefaultConfig } = require("expo/metro-config");

const config = getDefaultConfig(__dirname);

// Platform-neutral sources shared with the desktop app (see AGENTS.md, "Code shared with the computer").
config.watchFolders = [...(config.watchFolders ?? []), path.resolve(__dirname, "../desktop/src/shared")];

module.exports = config;
