// Writes bk-base/src/currencies.json: how `Intl.NumberFormat("en-US", { style: "currency" })` of this Node writes
// each three-letter code, as far as it differs from "CODE" and a no-break space with two decimals.
// Run from this crate's folder: node tests/currencies.mjs
import { writeFileSync } from "node:fs";
const out = {};
const A = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
for (const a of A) for (const b of A) for (const c of A) {
  const code = a + b + c;
  const format = new Intl.NumberFormat("en-US", { style: "currency", currency: code });
  const zero = format.format(0);
  const prefix = zero.slice(0, zero.search(/\d/));
  const digits = format.resolvedOptions().maximumFractionDigits;
  if (prefix !== code + "\u00a0" || digits !== 2) out[code] = [prefix, digits];
}
writeFileSync(new URL("../../bk-base/src/currencies.json", import.meta.url), JSON.stringify(out));
const all = Intl.supportedValuesOf("currency");
writeFileSync(new URL("../../bk-base/src/supported.json", import.meta.url), JSON.stringify(all));
console.log(Object.keys(out).length, "special codes;", all.length, "supported");
