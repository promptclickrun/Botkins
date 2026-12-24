// Brings the engine that the harness is pinned to, checked against its SHA-256, and prints where it is.
// The tests start each host with it, so that none of them downloads it for itself:
//
//   export BOTKINS_TEST_ENGINE="$(node tests/engine.mjs <folder>)"
import { resolve } from "node:path";
import { EngineInstall } from "../../desktop/desktop/providers/botkins/default/install.mjs";

const { file } = await new EngineInstall({ dir: resolve(process.argv[2] ?? "target/engine") }).locate();
process.stdout.write(file);
