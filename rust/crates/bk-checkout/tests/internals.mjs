// Gives the generator the functions of native-payments.mjs, profile-fill.mjs and shop-webmcp.mjs that the modules do not export: a copy
// of each module is made in a temporary folder, with its imports made absolute and the names it holds added as exports.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export async function internals(root, file, names) {
  const folder = join(root, "desktop/desktop/browser");
  const source = readFileSync(join(folder, file), "utf8").replace(/from\s+(["'])(\.{1,2}\/[^"']+)\1/g, (_, quote, path) => {
    const target = path.startsWith("../") ? join(folder, "..", path.slice(3)) : join(folder, path.slice(2));
    return `from ${quote}${pathToFileURL(target).href}${quote}`;
  });
  const temp = mkdtempSync(join(tmpdir(), "bk-checkout-"));
  const copy = join(temp, file);
  writeFileSync(copy, `${source}\nexport const __internals = { ${names.join(", ")} };\n`);
  return (await import(pathToFileURL(copy).href)).__internals;
}
