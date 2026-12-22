// Where the app starts. Almost always this loads the app: the shell around the Botkins host
// (desktop/shell/main.mjs) when a host program is there, else the JavaScript app (desktop/main.mjs).
// Once, after the rename, the app starts itself a second time as a helper that opens the keys the
// earlier keychain entry guards (desktop/keychain.mjs); that process must take the earlier name
// before Electron sets up, so it is decided here, before anything else runs.
//
//   BOTKINS_HOST=rust   the shell, even where no host program was found (it says so)
//   BOTKINS_HOST=js     the JavaScript host, as before
//   not set             the shell when a host program is found, else the JavaScript host
//
// A packaged app has the shell only (scripts/stage-app.mjs).
import { app, safeStorage } from "electron";
import { isKeyHelper, runKeyHelper } from "./keychain.mjs";
import { hostBinary } from "./shell/host-process.mjs";

const asked = String(process.env.BOTKINS_HOST ?? "").toLowerCase();
const shell = app.isPackaged || asked === "rust" || (asked !== "js" && hostBinary() !== null);

if (isKeyHelper()) runKeyHelper({ app, safeStorage });
else await import(shell ? "./shell/main.mjs" : "./main.mjs");
