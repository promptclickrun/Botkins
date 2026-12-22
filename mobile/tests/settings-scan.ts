// The words on a settings page's rows and pickers, read from its source with TypeScript's own parser,
// so a row counts whatever comes before its title: `leading={<IconTile … />}`, an arrow function.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";

const CONTROLS = new Set(["Row", "ChoiceMenu", "Segmented"]);

/** Every literal title on a row or picker, once each, in the order they appear. */
export function controlTitles(source: string): string[] {
  const titles = new Set<string>();
  const visit = (node: ts.Node) => {
    if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && CONTROLS.has(node.tagName.getText(file))) {
      for (const attribute of node.attributes.properties) {
        if (!ts.isJsxAttribute(attribute) || attribute.name.getText(file) !== "title" || !attribute.initializer) continue;
        const value = ts.isJsxExpression(attribute.initializer) ? attribute.initializer.expression : attribute.initializer;
        if (value && ts.isStringLiteralLike(value)) titles.add(value.text);
      }
    }
    ts.forEachChild(node, visit);
  };
  const file = ts.createSourceFile("page.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  visit(file);
  return [...titles];
}

/** The titles on each page in a folder, by file. A page with none is left out. */
export function scanControls(folder: string): Record<string, string[]> {
  if (!existsSync(folder)) throw new Error("No settings pages in " + folder);
  return Object.fromEntries(readdirSync(folder).filter((name) => name.endsWith(".tsx")).sort()
    .map((name) => [name, controlTitles(readFileSync(join(folder, name), "utf8"))] as const).filter(([, titles]) => titles.length));
}
