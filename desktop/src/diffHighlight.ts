// Code coloring for a pull request's diff with the highlighter this app already ships for Markdown
// (rehype-highlight, highlight.js's common languages). The code of all of a file's changed and
// context lines is colored at once and handed back as runs, which src/shared/pullRequest.ts splits
// into lines and lays the word marks over.
import rehypeHighlight from "rehype-highlight";
import type { Run } from "./shared/pullRequest";

type HastNode = { type: string; value?: string; tagName?: string; properties?: { className?: unknown }; children?: HastNode[] };
type Transform = (tree: HastNode, file: { message: () => void }) => void;

/** Longer code is shown without colors: it would hold the window up. */
const MAX_LENGTH = 200_000;
let transform: Transform | undefined;

const scopeOf = (node: HastNode): string | undefined => {
  const names = node.properties?.className;
  const first = Array.isArray(names) ? String(names[0] ?? "") : "";
  return first.startsWith("hljs-") ? first.slice(5) : undefined;
};

/** The code as colored runs, or null when the language isn't known or the code is too long. */
export function highlightRuns(code: string, language: string): Run[] | null {
  if (!code || code.length > MAX_LENGTH) return null;
  transform ??= (rehypeHighlight as unknown as (options: { detect: boolean }) => Transform)({ detect: false });
  const codeNode: HastNode = { type: "element", tagName: "code", properties: { className: ["language-" + language] }, children: [{ type: "text", value: code }] };
  const tree: HastNode = { type: "root", children: [{ type: "element", tagName: "pre", properties: {}, children: [codeNode] }] };
  let unknown = false;
  try {
    transform(tree, { message: () => { unknown = true; } });
  } catch {
    return null;
  }
  if (unknown) return null;
  const runs: Run[] = [];
  const walk = (node: HastNode, scope: string | undefined) => {
    if (node.type === "text") {
      const text = node.value ?? "";
      const last = runs[runs.length - 1];
      if (last && last.scope === scope) last.text += text;
      else if (text) runs.push(scope ? { text, scope } : { text });
      return;
    }
    for (const child of node.children ?? []) walk(child, scopeOf(child) ?? scope);
  };
  for (const child of codeNode.children ?? []) walk(child, scopeOf(child));
  return runs;
}
