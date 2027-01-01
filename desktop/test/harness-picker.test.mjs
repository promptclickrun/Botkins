// Botkins runs on its own harness: Settings offers no other, even for an older computer that still runs one.
import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { CONTROLS } from "../src/settingsControls.ts";
import { searchText } from "../src/settingsLayout.ts";

const OTHERS = /what runs your bots|other harnesses|harness engine|botkins legacy|provider default|copilot|\bpi\b|switch back/i;

test("Tools and context offers no harness choice and keeps its own settings, whatever an older computer runs", async () => {
  const { outputFiles } = await build({
    stdin: {
      contents: `import { renderToStaticMarkup } from "react-dom/server";
        import { ToolsAndContextSettings } from "./Preferences";
        export const draw = (settings) => renderToStaticMarkup(<ToolsAndContextSettings settings={settings} change={async () => {}} fail={() => {}} />);`,
      loader: "tsx", resolveDir: fileURLToPath(new URL("../src/", import.meta.url)),
    },
    bundle: true, write: false, jsx: "automatic", format: "cjs", platform: "node", external: ["react", "react-dom", "react-dom/server"],
    plugins: [{
      name: "no-avatar-kit",
      setup(b) {
        b.onLoad({ filter: /\.css$/ }, () => ({ contents: "", loader: "js" }));
        b.onLoad({ filter: /\.(ttf|woff2|png|svg|webp)$/ }, () => ({ contents: "", loader: "empty" }));
        b.onResolve({ filter: /^\.\.?\/(Avatar|botkins)$/ }, (args) => ({ path: args.path, namespace: "no-avatar" }));
        b.onLoad({ filter: /.*/, namespace: "no-avatar" }, () => ({ contents: "module.exports = {};", loader: "js" }));
      },
    }],
  });
  const module = { exports: {} };
  const matchMedia = () => ({ matches: false, addEventListener() {} });
  new Function("module", "exports", "require", "window", "matchMedia", outputFiles[0].text)(module, module.exports, createRequire(import.meta.url), { botkins: {}, matchMedia, addEventListener() {} }, matchMedia);
  const saved = { codeMode: true, cacheWarming: false, toolLoading: "auto", modelMeter: "auto", longPromptCache: true, toolCallTimeoutMinutes: 15 };
  for (const running of [{}, { harness: "botkins", harnessEngine: "botkins" }, { harness: "botkins", harnessEngine: "standard" }, { harness: "pi" }, { harness: "copilot" }, { harness: "provider" }]) {
    const html = module.exports.draw({ ...saved, ...running });
    const words = html.replace(/<[^>]+>/g, "\n");
    assert.doesNotMatch(html, OTHERS, JSON.stringify(running));
    assert.doesNotMatch(words, /harness/i);
    for (const name of ["Code Mode", "Keep chats warm", "Tool loading", "Model meter", "Keep prompt cache longer", "Stop a tool that runs longer than"]) assert.ok(words.includes(name), name);
    assert.ok(html.indexOf("may cost extra") < html.indexOf("<details"), "the cost of Keep chats warm is outside More");
  }
  const older = module.exports.draw({ harness: "pi" });
  for (const name of ["Code Mode", "Keep chats warm", "Model meter"]) assert.ok(!older.includes(name), name + " needs a computer that has it");
  assert.doesNotMatch(searchText("harness") + CONTROLS.harness.join(" "), OTHERS);
});

test("no message or answer sends a person to the retired Runtime page", () => {
  const root = fileURLToPath(new URL("../..", import.meta.url));
  // What is in the packages. The JavaScript host in desktop/desktop is frozen and in none of them (desktop/AGENTS.md).
  const files = globSync(["rust/crates/*/src/**/*.{rs,json}", "desktop/desktop/{shell,skills}/**/*.{mjs,json}", "desktop/src/**/*.{ts,tsx}", "mobile/src/**/*.{ts,tsx}"], { cwd: root });
  assert.ok(files.some((file) => file.endsWith(".rs")) && files.length > 500);
  assert.deepEqual(files.filter((file) => /Settings › (Advanced › )?Runtime/.test(readFileSync(root + file, "utf8"))), []);
});
