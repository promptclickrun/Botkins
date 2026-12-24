// Which calls of the JavaScript host the Rust host answers.
//
//   node coverage.mjs [--bin-ready]
//
// Both hosts run, on folders of their own, and say which calls they have. A call that both have is
// compared by the scenarios beside this file. What only served a harness that isn't in the Rust host
// is left out. It ends with status 1 when a call is missing.
import { REMOTE_METHODS } from "../../../mobile/link-host/methods.mjs";
import { buildRust, startJs, startRust } from "./lib.mjs";

/** Calls of the Pi harness and its packages: there is one harness now, and it has none. */
const DROPPED = /^piPackages\./;

if (!process.argv.includes("--bin-ready")) buildRust();
const has = async (start) => {
  const host = await start();
  try {
    return new Set((await host.handlers()).filter((name) => !DROPPED.test(name)));
  } finally {
    await host.stop();
  }
};
const [js, rust] = [await has(startJs), await has(startRust)];
const missing = [...js, ...[...REMOTE_METHODS].filter((name) => !DROPPED.test(name) && !js.has(name))].filter((name) => !rust.has(name));
console.log(`${js.size - missing.filter((name) => js.has(name)).length} of the JavaScript host's ${js.size} calls are answered`);
if (missing.length) console.log("\nNot answered:\n" + missing.join("\n"));
const more = [...rust].filter((name) => !js.has(name));
console.log(`\n${more.length} calls are the Rust host's own`);
process.exit(missing.length ? 1 : 0);
