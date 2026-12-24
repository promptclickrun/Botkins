// Makes the golden vectors the Rust tests replay. It runs the real JavaScript modules on many
// inputs and writes what they answer, refusals with their exact words, to tests/golden/*.json.
//
//   /opt/homebrew/opt/node@24/bin/node rust/crates/bk-gateway/tests/generate.mjs
//
// Nothing here reads a credential or the network. Each file in cases/ adds its own vectors.
import { flush } from "./lib.mjs";

const parts = ["a-plans", "b-copilot", "c-chatgpt", "d-opencode", "e-keyed", "f-prompt", "g-scrub", "h-names", "i-results", "j-fit", "k-compaction", "l-usage", "m-tools", "n-rewrite", "o-sessions", "p-context", "r-session", "s-misc", "z-gateway"];
for (const part of parts) {
  try {
    await import("./cases/" + part + ".mjs");
  } catch (error) {
    if (error?.code === "ERR_MODULE_NOT_FOUND" && String(error.message).includes("/cases/" + part)) continue;
    throw error;
  }
}
flush();
