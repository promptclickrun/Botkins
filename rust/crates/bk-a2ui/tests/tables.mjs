// Writes data/tables.json and data/botkins-catalog.json from the JavaScript host.
import { copyFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { A2UI_COMPONENT_FIELDS, A2UI_COMPONENT_PROPS } from "../../../../mobile/link-host/a2ui.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const props = Object.fromEntries(Object.entries(A2UI_COMPONENT_PROPS).map(([name, set]) => [name, [...set]]));
writeFileSync(join(here, "../data/tables.json"), `${JSON.stringify({ fields: A2UI_COMPONENT_FIELDS, props })}\n`);
copyFileSync(join(here, "../../../../mobile/link-host/a2ui-botkins-catalog.json"), join(here, "../data/botkins-catalog.json"));
