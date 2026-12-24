// Writes src/catalog.json from the real speech catalog (desktop/desktop/speech/catalog.mjs), so the
// Rust crate pins the same files. Run: node tests/catalog.mjs
import { writeFileSync } from "node:fs";
import { SPEECH_CATALOG, verifyCatalog } from "../../../../desktop/desktop/speech/catalog.mjs";
verifyCatalog();
writeFileSync(new URL("../src/catalog.json", import.meta.url), JSON.stringify(SPEECH_CATALOG));
console.log(SPEECH_CATALOG.length);
