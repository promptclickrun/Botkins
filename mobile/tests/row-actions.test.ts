// VoiceOver reads a row that can be pressed as one element and can't enter it. A button of its own
// goes in `action` or `leadingAction` (src/ui/List.tsx), beside the row, never in `trailing` or `leading`.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import ts from "typescript";

const src = resolve(import.meta.dirname, "../src");

test("a row that can be pressed keeps its other buttons beside it", () => {
  let rows = 0;
  const wrong: string[] = [];
  for (const file of (readdirSync(src, { recursive: true }) as string[]).filter((name) => name.endsWith(".tsx"))) {
    const tree = ts.createSourceFile(file, readFileSync(join(src, file), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const visit = (node: ts.Node) => {
      if ((ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) && node.tagName.getText() === "Row") {
        const props = Object.fromEntries(node.attributes.properties.filter(ts.isJsxAttribute).map((prop) => [prop.name.getText(), prop.initializer?.getText() ?? ""]));
        if (props.onPress || props.onLongPress) {
          rows++;
          for (const side of ["leading", "trailing"]) if (/<\w*(?:Button|Tap|Pressable|Switch)\b/.test(props[side] ?? "")) wrong.push(`${file}: ${side} of ${props.title}`);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(tree);
  }
  assert.ok(rows > 100);
  assert.deepEqual(wrong, []);
});
