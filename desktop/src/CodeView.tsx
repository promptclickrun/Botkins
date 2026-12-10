// A file's text as code: line numbers, colors by language (the same highlight.js set Markdown's code
// blocks use, through rehype-highlight) and long lines wrapped or scrolled. Used by the side pane's
// previews (SidePane.tsx) and the Files tab (FilesPanel.tsx). A file too long to color quickly shows plain.
import { memo, useMemo } from "react";
import rehypeHighlight from "rehype-highlight";

/** Past this many characters the text is shown without colors, so a big file opens at once. */
const COLOR_LIMIT = 300_000;

type HastText = { type: "text"; value: string };
type HastElement = { type: "element"; tagName: string; properties: { className?: (string | number)[] }; children: HastNode[] };
type HastNode = HastText | HastElement | { type: string };
type Run = { text: string; className?: string };

const highlight = rehypeHighlight({ detect: false });

/** The text as runs of one class each (none for plain text). An unknown language, or a failure, is one plain run. */
function runsOf(text: string, language: string | undefined): Run[] {
  if (!language || text.length > COLOR_LIMIT) return [{ text }];
  const code: HastElement = { type: "element", tagName: "code", properties: { className: ["language-" + language] }, children: [{ type: "text", value: text }] };
  const tree = { type: "root", children: [{ type: "element", tagName: "pre", properties: {}, children: [code] }] };
  try {
    // A missing language is reported to the file, not thrown: it stays plain.
    (highlight as unknown as (tree: unknown, file: { message: () => void }) => void)(tree, { message: () => {} });
  } catch {
    return [{ text }];
  }
  const runs: Run[] = [];
  const walk = (nodes: HastNode[], className: string | undefined) => {
    for (const node of nodes) {
      if (node.type === "text") runs.push({ text: (node as HastText).value, className });
      else if (node.type === "element") {
        const own = ((node as HastElement).properties.className ?? []).filter((name) => String(name).startsWith("hljs-")).join(" ");
        walk((node as HastElement).children, [className, own].filter(Boolean).join(" ") || undefined);
      }
    }
  };
  walk(code.children, undefined);
  return runs;
}

/** Runs split into lines. */
function linesOf(runs: Run[]): Run[][] {
  const lines: Run[][] = [[]];
  for (const run of runs) {
    const parts = run.text.split("\n");
    parts.forEach((part, index) => {
      if (index > 0) lines.push([]);
      if (part) lines[lines.length - 1]!.push({ text: part, className: run.className });
    });
  }
  // A file that ends with a newline has no empty last line.
  if (lines.length > 1 && !lines[lines.length - 1]!.length) lines.pop();
  return lines;
}

/** Code with line numbers and colors. `wrap` wraps long lines; else the view scrolls sideways. */
export const CodeView = memo(function CodeView({ text, language, wrap, label }: { text: string; language?: string; wrap: boolean; label: string }) {
  const lines = useMemo(() => linesOf(runsOf(text.replace(/\r\n?/g, "\n"), language)), [text, language]);
  const digits = String(lines.length).length;
  return (
    <div className={"code-view" + (wrap ? " wrap" : "")} role="region" aria-label={label} tabIndex={0} style={{ ["--code-gutter" as string]: digits + "ch" }}>
      {lines.map((line, index) => (
        <div className="code-line" key={index}>
          <span className="code-number" aria-hidden="true">{index + 1}</span>
          <span className="code-text">{line.length ? line.map((run, at) => (run.className ? <span key={at} className={run.className}>{run.text}</span> : run.text)) : null}</span>
        </div>
      ))}
    </div>
  );
});
