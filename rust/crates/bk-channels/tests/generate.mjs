// Writes the golden vectors the Rust tests replay: node tests/generate.mjs
// Every answer comes from the JavaScript modules in desktop/desktop, run as they are.
import { mkdirSync, writeFileSync } from "node:fs";
import * as pure from "./gen/pure.mjs";
import * as manager from "./gen/manager.mjs";
import * as imsg from "./gen/imsg.mjs";

const dir = new URL("./golden/", import.meta.url);
mkdirSync(dir, { recursive: true });
const write = (name, value) => writeFileSync(new URL(name, dir), JSON.stringify(value) + "\n");

write("pure.json", await pure.generate());
write("manager.json", await manager.generate());
write("imsg.json", await imsg.generate());
