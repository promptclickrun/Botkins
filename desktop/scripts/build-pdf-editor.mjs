// Each app builds the same offline document. Resolve dependencies from the app being built:
// the mobile build doesn't need a desktop install, or vice versa.
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";

export function buildPdfEditor() {
  const load = createRequire(resolve("package.json"));
  const source = name => readFileSync(new URL(`../pdf/${name}`, import.meta.url), "utf8");
  const { outputFiles } = load("esbuild").buildSync({
    stdin: { contents: source("editor.ts"), loader: "ts", resolveDir: process.cwd() },
    platform: "browser", target: ["chrome105", "safari16.4"], format: "iife", bundle: true, minify: true,
    // The editor has no persistent signature library, including inside a native WebView.
    define: { "process.env.NODE_ENV": '"production"', indexedDB: "undefined" }, tsconfigRaw: {}, write: false,
  });
  const packages = dirname(dirname(load.resolve("@embedpdf/viewer/package.json")));
  const license = [
    "viewer/LICENSE", "engine-runtime/NOTICE.md", "engine-runtime-wasm32/NOTICE.md", "core-fonts/THIRD_PARTY_NOTICES",
    "default-fallback-fonts/NOTICE.md", "default-signature-fonts/NOTICE.md",
    ...["Allura", "GreatVibes", "Caveat"].map(font => `default-signature-fonts/licenses/${font}-OFL.txt`),
  ].map(file => readFileSync(join(packages, file), "utf8")).join("\n");
  return source("editor.html")
    .replace("/* styles */", () => source("editor.css"))
    .replace("/* editor */", () => outputFiles[0].text.replaceAll(/<\/script/gi, "<\\/script"))
    + `\n<!-- EmbedPDF viewer\n${license}\n-->\n`;
}

if (process.argv.includes("--mobile")) {
  const path = resolve("assets/pdf-editor.html");
  const temporary = `${path}.${process.pid}`;
  writeFileSync(temporary, buildPdfEditor());
  renameSync(temporary, path);
}
