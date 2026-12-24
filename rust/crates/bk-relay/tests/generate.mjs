// Writes the golden vectors the Rust tests replay: /opt/homebrew/opt/node@24/bin/node tests/generate.mjs
// Every answer comes from the JavaScript modules in mobile/link-host and desktop/desktop, run as they are.
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import * as cards from "./gen/cards.mjs";
import * as notify from "./gen/notify.mjs";
import * as push from "./gen/push.mjs";
import * as relay from "./gen/relay.mjs";
import * as service from "./gen/service.mjs";

const dir = new URL("./golden/", import.meta.url);
mkdirSync(dir, { recursive: true });
for (const old of readdirSync(dir)) rmSync(new URL(old, dir));
// Stored gzipped: the cases repeat themselves, so the files are a tenth of their size.
const write = (name, value) => writeFileSync(new URL(name + ".gz", dir), gzipSync(JSON.stringify(value) + "\n", { level: 9 }));

write("cards.json", cards.generate());
write("push.json", await push.generate());
write("relay.json", await relay.generate());
{
  const { cases, notifier } = notify.generate();
  write("notify.json", cases);
  write("notifier.json", notifier);
}
write("service.json", await service.generate());
