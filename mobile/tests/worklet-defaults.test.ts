// A worklet runs on the UI thread from its own compiled source. A default parameter there is evaluated
// before the constants it closes over are unpacked, so one that names such a constant throws, and the
// app crashes. This compiles every worklet as the app does and looks for that.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { sceneStopAt, sceneStopX, thinkingStyles } from "../src/features/models/thinkingScene";
import { isInEdgeZone, isInLeadingEdge, isInTrailingEdge } from "../src/ui/edgeSwipe";

const mobile = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const here = createRequire(join(mobile, "package.json"));
const expo = createRequire(here.resolve("expo/package.json"));
const find = (name: string) => { try { return here.resolve(name); } catch { return expo.resolve(name); } };
const babel = here(find("@babel/core"));

/** The source of each worklet in a file, as the UI thread gets it. */
function worklets(source: string, filename: string): string[] {
  const { ast } = babel.transformSync(source, {
    filename, cwd: mobile, configFile: false, babelrc: false, ast: true, code: false, envName: "production",
    presets: [find("babel-preset-expo")],
    caller: { name: "metro", bundler: "metro", platform: "ios", isDev: false, engine: "hermes", projectRoot: mobile },
  });
  const found: string[] = [];
  babel.types.traverseFast(ast, (node: any) => {
    if (node.type === "ObjectProperty" && (node.key.name ?? node.key.value) === "code" && node.value.type === "StringLiteral" && node.value.value.startsWith("(")) found.push(node.value.value);
  });
  return found;
}

/** Names a default parameter reads that the worklet only has once its body runs. */
function early(code: string): string[] {
  const bad: string[] = [];
  const program = babel.parseSync(code, { configFile: false, babelrc: false });
  babel.traverse(program, {
    Function(path: any) {
      const late = new Set<string>();
      for (const line of path.node.body.body ?? []) for (const d of line.type === "VariableDeclaration" ? line.declarations : []) {
        if (d.init?.type === "MemberExpression" && d.init.property.name === "__closure") for (const name of Object.keys(babel.types.getBindingIdentifiers(d.id))) late.add(name);
      }
      if (!late.size) return;
      for (const param of path.get("params")) if (param.isAssignmentPattern()) {
        const right = param.get("right");
        if (right.isIdentifier() && late.has(right.node.name)) bad.push(right.node.name);
        right.traverse({ ReferencedIdentifier(id: any) { if (late.has(id.node.name)) bad.push(id.node.name); } });
      }
    },
  });
  return bad;
}

function files(folder: string): string[] {
  return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const path = join(folder, entry.name);
    return entry.isDirectory() ? files(path) : /\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

test("the check sees a default that names a constant of its file", () => {
  const file = join(mobile, "src/example.ts");
  const compiled = (param: string) => worklets(`const SIZE = 58; export function at(x: number, ${param}) { "worklet"; return x / ((size ?? SIZE) + SIZE); }`, file);
  assert.deepEqual(compiled("size: number = SIZE").flatMap(early), ["SIZE"]);
  assert.deepEqual(compiled("size: number = SIZE * 2").flatMap(early), ["SIZE"]);
  assert.equal(compiled("size?: number").length, 1);
  assert.deepEqual(compiled("size?: number").flatMap(early), []);
});

test("no worklet has a default parameter that would crash the UI thread", () => {
  const bad: string[] = [];
  let count = 0;
  for (const path of [...files(join(mobile, "src")), ...files(resolve(mobile, "../desktop/src/shared"))]) {
    const source = readFileSync(path, "utf8");
    if (!source.includes('"worklet"')) continue;
    for (const code of worklets(source, path)) {
      count++;
      for (const name of early(code)) bad.push(`${relative(mobile, path)}: ${name} in ${code.slice(0, 90)}`);
    }
  }
  assert.ok(count > 100, `only ${count} worklets were found`);
  assert.deepEqual(bad, []);
});

test("the slider's and the edge's worklets answer on the UI thread as they do in JavaScript", () => {
  /** Runs a worklet's compiled source on its own, with only what it closes over. */
  const run = (file: string, name: string, args: unknown[], closure: Record<string, unknown>) => {
    const code = worklets(readFileSync(resolve(mobile, file), "utf8"), resolve(mobile, file)).find((c) => c.includes(`function ${name}_`))!;
    const names = /const\[([^\]]*)\]=this\.__closure/.exec(code)?.[1].split(",") ?? [];
    for (const n of names) assert.ok(n in closure, `${name} closes over ${n}`);
    return vm.runInNewContext(code).apply({ __closure: names.map((n) => closure[n]) }, args);
  };
  const scene = { SCENE_HEIGHT: 58, PAD: { peek: 30, crew: 20, juggle: 20, melt: 24 }, heatOf: (i: number, n: number) => (n <= 1 ? 0 : i / (n - 1)) };
  for (const { id } of thinkingStyles) for (const x of [0, 90, 300]) {
    assert.equal(run("../desktop/src/shared/thinkingScene.ts", "sceneStopAt", [id, x, 5, 300], scene), sceneStopAt(id, x, 5, 300));
    assert.equal(run("../desktop/src/shared/thinkingScene.ts", "sceneStopX", [id, 2, 5, 300], scene), sceneStopX(id, 2, 5, 300));
  }
  const edge = { EDGE_SWIPE_ZONE: 24 };
  assert.equal(run("src/ui/edgeSwipe.ts", "isInEdgeZone", [10, 390], edge), isInEdgeZone(10, 390));
  assert.equal(run("src/ui/edgeSwipe.ts", "isInLeadingEdge", [10, 390, false], edge), isInLeadingEdge(10, 390, false));
  assert.equal(run("src/ui/edgeSwipe.ts", "isInTrailingEdge", [380, 390, false], edge), isInTrailingEdge(380, 390, false));
});
