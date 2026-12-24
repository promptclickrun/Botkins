// `npm start`: the desktop app from this checkout, beside the installed app, on a data folder of its own that phones
// can be paired with. Nothing of the installed app is read or changed.
//
//   npm start                                 the folder "Botkins Rust" beside the installed app's
//   BOTKINS_DATA_DIR=<folder> npm start
const { realpathSync } = require("node:fs");
const { homedir } = require("node:os");
const { join, resolve } = require("node:path");

const beside = join(homedir(), ...({ darwin: ["Library", "Application Support"], win32: ["AppData", "Roaming"] }[process.platform] ?? [".config"]));
const own = join(beside, "Botkins Rust");
const real = (folder) => {
  try {
    return realpathSync(folder);
  } catch {
    return resolve(folder);
  }
};
// A shell of the installed Botkins (a bot's, say) names that one's folder and socket.
const named = process.env.BOTKINS_DATA_DIR;
if (named && real(named) === real(join(beside, "Botkins"))) console.log("BOTKINS_DATA_DIR is the installed app's folder, so it is not used.");
if (!named || real(named) === real(join(beside, "Botkins"))) process.env.BOTKINS_DATA_DIR = own;
for (const name of ["BOTKINS_SOCKET", "BOTKINS_SHELL_SOCKET", "BOTKINS_BOT_SHELL"]) delete process.env[name];
process.env.BOTKINS_HOST = "rust";
// A host like any other: phones find it on the network, reach it away from home and get its notifications.
process.env.BOTKINS_TRIAL ??= "0";
console.log("Data folder: " + process.env.BOTKINS_DATA_DIR);
require("./start.cjs");
