// What the phone bundles can't use Node: Metro fails the whole build on one `node:` import. The type check
// and these tests run in Node, where such an import works, so this follows every import from the app's own
// code, as Metro does, and names the way to the first one it finds.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";
import ts from "typescript";

const root = resolve(import.meta.dirname, "..");
const ENDINGS = ["", ".native.tsx", ".native.ts", ".ios.tsx", ".ios.ts", ".tsx", ".ts", ".mjs", ".js", "/index.tsx", "/index.ts"];
const isFile = (path: string) => existsSync(path) && statSync(path).isFile();
const find = (path: string) => ENDINGS.map((end) => path + end).find(isFile);
const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]));

/** What a file loads when it runs. Types are left out, as the bundler leaves them out. */
function loads(file: string): string[] {
  const { outputText } = ts.transpileModule(readFileSync(file, "utf8"), { fileName: file, compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ESNext, jsx: ts.JsxEmit.Preserve } });
  return ts.preProcessFile(outputText, true, true).importedFiles.map((i) => i.fileName);
}

test("nothing the phone bundles imports a Node module", () => {
  const from = new Map<string, string>();
  const queue = walk(join(root, "src")).filter((file) => /\.(tsx?|mjs|js)$/.test(file) && !/\.d\.[a-z]+$|\.web\.tsx?$/.test(file));
  assert.ok(queue.length > 300, "the app's own code is found");
  const seen = new Set(queue);
  const bad: string[] = [];
  for (let file = queue.shift(); file; file = queue.shift()) {
    for (const name of loads(file)) {
      if (name.startsWith("node:") || builtinModules.includes(name)) {
        const way = [name];
        for (let at: string | undefined = file; at; at = from.get(at)) way.unshift(relative(root, at));
        bad.push(way.join(" > "));
        continue;
      }
      const next = name.startsWith(".") ? find(resolve(dirname(file), name)) : name.startsWith("@/") ? find(join(root, "src", name.slice(2))) : undefined;
      if (!next || seen.has(next) || !/\.(tsx?|mjs|js)$/.test(next)) continue;
      seen.add(next);
      from.set(next, file);
      queue.push(next);
    }
  }
  assert.deepEqual(bad, []);
});
