import type { Artifact } from "./types";

export type MarkdownFile = { item: Artifact; local: boolean };
type Open = (file: MarkdownFile) => void;
let show: Open | undefined;

// The window owns the dialog. A chat row or a Studio tab can disappear while it is open.
export function onOpenMarkdown(open: Open) {
  show = open;
  return () => { if (show === open) show = undefined; };
}

export function openMarkdown(item: Artifact, local: boolean) {
  if (!show) throw new Error("The Markdown reader isn't available in this window.");
  show({ item, local });
}
