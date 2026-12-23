// Opens a link.json with the JavaScript store and saves it again, as tests/compat.rs needs to see that both hosts read the same file and
// write the same text back.
//
//   node tests/resave-store.mjs <folder> [wrapped]
//
// Prints { opened, locked, same, devices, members, saved } as JSON: whether the store could open the file, whether saving gave back the
// same text, and the text it saved.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const { LinkStore } = await import(pathToFileURL(join(here, "../../../../mobile/link-host/store.mjs")).href);
const protect = (text) => "fake-keychain:" + Buffer.from(String(text)).toString("base64");
const reveal = (wrapped) => Buffer.from(String(wrapped).slice("fake-keychain:".length), "base64").toString();

const [folder, wrapped] = process.argv.slice(2);
const file = join(folder, "link.json");
const before = readFileSync(file, "utf8");
const store = new LinkStore(folder, wrapped ? { protect, reveal } : {});
const locked = store.data.locked ?? null;
if (!locked) store.save();
const after = readFileSync(file, "utf8");
console.log(JSON.stringify({ opened: !locked, locked, same: before === after, saved: after, devices: store.data.devices.length, members: store.data.team?.members?.length ?? 0 }));
process.exit(0);
