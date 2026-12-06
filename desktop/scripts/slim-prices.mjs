#!/usr/bin/env node
// Writes desktop/desktop/pricing/prices.json, the price snapshot shipped with the app, from
// LiteLLM's model_prices_and_context_window.json (MIT, github.com/BerriAI/litellm). The full file
// is about 5 MB; the snapshot keeps chat models and their token prices only.
//
//   node scripts/slim-prices.mjs                 fetches LiteLLM's current file
//   node scripts/slim-prices.mjs <file.json>     reads a file already downloaded
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { slimPrices, LITELLM_URL } from "../desktop/pricing/refresh.mjs";

const out = fileURLToPath(new URL("../desktop/pricing/prices.json", import.meta.url));
const source = process.argv[2];
const document = source ? JSON.parse(readFileSync(source, "utf8")) : await (await fetch(LITELLM_URL)).json();
const slim = slimPrices(document);
writeFileSync(out, JSON.stringify(slim) + "\n");
console.log("Wrote " + Object.keys(slim).length + " models to " + out);
