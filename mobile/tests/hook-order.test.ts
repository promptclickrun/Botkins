// React needs a component to call the same hooks on every render. A hook below an early return, or
// behind a condition, closes the screen when that condition changes ("Rendered more hooks than
// during the previous render"), for example when a new thread opens before its chat arrives.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import ts from "typescript";

const HOOK = /^use[A-Z]/;

/** Hooks called after an early return or behind a condition, as "line: name". */
function misplaced(name: string, text: string): string[] {
  const file = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const found: string[] = [];
  const body = (block: ts.Block) => {
    let returned = false;
    const walk = (node: ts.Node, maybe: boolean): void => {
      if (ts.isFunctionLike(node)) return;
      if (ts.isReturnStatement(node)) {
        if (node.expression) walk(node.expression, maybe);
        returned = true;
        return;
      }
      if (ts.isCallExpression(node)) {
        const called = ts.isPropertyAccessExpression(node.expression) ? (node.expression.expression.kind === ts.SyntaxKind.ThisKeyword ? "" : node.expression.name.text) : node.expression.getText(file);
        if (HOOK.test(called) && (maybe || returned)) found.push(`${file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1}: ${called}`);
      }
      if (ts.isIfStatement(node)) {
        walk(node.expression, maybe);
        walk(node.thenStatement, true);
        if (node.elseStatement) walk(node.elseStatement, true);
      } else if (ts.isConditionalExpression(node)) {
        walk(node.condition, maybe);
        walk(node.whenTrue, true);
        walk(node.whenFalse, true);
      } else if (ts.isBinaryExpression(node) && [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(node.operatorToken.kind)) {
        walk(node.left, maybe);
        walk(node.right, true);
      } else ts.forEachChild(node, (child) => walk(child, maybe));
    };
    for (const statement of block.statements) walk(statement, false);
  };
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionLike(node) && "body" in node && node.body && ts.isBlock(node.body as ts.Node)) body(node.body as ts.Block);
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

test("hooks run on every render, above any early return", () => {
  assert.deepEqual(misplaced("a.tsx", "function A({ chat }) { useId(); if (!chat) return null; const id = useId(); return id; }"), ["1: useId"]);
  assert.deepEqual(misplaced("a.tsx", "function A({ on }) { const a = on && useThing(); useEffect(() => { if (!on) return; }); return a; }"), ["1: useThing"]);
  // Both apps: the desktop's window has the same rule.
  const wrong = ["mobile/src", "desktop/src"].flatMap((app) => {
    const root = join(import.meta.dirname, "../..", app);
    return readdirSync(root, { recursive: true, encoding: "utf8" })
      .filter((path) => /\.tsx?$/.test(path) && !path.endsWith(".d.ts"))
      .flatMap((path) => misplaced(path, readFileSync(join(root, path), "utf8")).map((at) => `${app}/${path}:${at}`));
  });
  assert.deepEqual(wrong, []);
});
