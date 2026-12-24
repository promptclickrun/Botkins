// Writes the golden vectors the Rust tests replay: node tests/generate.mjs
// Every answer comes from the JavaScript modules in desktop/desktop, run as they are.
import { mkdirSync, writeFileSync } from "node:fs";
import * as pure from "./gen/pure.mjs";
import * as parts from "./gen/parts.mjs";

const dir = new URL("./golden/", import.meta.url);
mkdirSync(dir, { recursive: true });
const write = (name, value) => writeFileSync(new URL(name, dir), JSON.stringify(value) + "\n");

write("pure.json", pure.generate());
write("parts.json", await parts.generate());
