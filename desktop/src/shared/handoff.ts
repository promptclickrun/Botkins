// A preview is an excerpt, never a generated summary. Keep the full original for
// selection and rich rendering. Bound work even when a forwarded report is huge.
export function handoffPreview(text: string): string | undefined {
  if (text.length <= 320 && Array.from(text).length <= 160 && !/```|~~~/.test(text) && text.split("\n").length <= 3) return;
  const sample = text.slice(0, 1024);
  const line = sample.split(/\r?\n/).map(value => value.trim()).find(value => value && !/^(?:```|~~~)/.test(value));
  if (!line) return /```|~~~/.test(sample) ? "Code block" : "Message details";
  const first = line.replace(/^(?:>\s*|#{1,6}\s+|[-*+]\s+|\d+[.)]\s+)+/, "")
    .replace(/!?\[([^\]]+)\]\([^)]+\)/g, "$1").replace(/\*\*|__|`/g, "").trim();
  const sentence = first.match(/^.+?[.!?。！？](?=\s|$)/u)?.[0];
  if (sentence && Array.from(sentence).length <= 160) return sentence;
  const bounded = Array.from(first).slice(0, 159).join("");
  const breakAt = bounded.lastIndexOf(" ");
  return (breakAt >= 90 && first.length > bounded.length ? bounded.slice(0, breakAt) : bounded).trimEnd() + "…";
}

// The portable graph can split an exact prefix. Never slice source by the length
// of a cleaned preview: Markdown markers and leading blank lines change offsets.
export function handoffCut(source: string, preview: string) {
  const prefix = preview.replace(/…$/, "");
  return source.startsWith(prefix) ? prefix.length : 0;
}

// A portable, inert fallback for clients without the local rich-text slot.
export function handoffContent(text: string, sections: readonly { title: string; text: string }[] = []) {
  const preview = handoffPreview(text);
  const count = preview ? handoffCut(text, preview) : 0;
  const body = text.slice(count);
  const details = [
    ...(body ? [{ id: "message", component: "Text", text: body }] : []),
    ...sections.flatMap((section, index) => [
      { id: `label_${index}`, component: "Text", variant: "h4", text: section.title },
      { id: `section_${index}`, component: "Text", text: section.text },
    ]),
  ];
  const fold = !!preview || !!sections.length;
  return [
    { id: "handoffBody", component: "Column", children: [...(preview ? ["preview"] : []), ...(fold ? ["more"] : details.map(c => c.id))] },
    ...(preview ? [{ id: "preview", component: "Text", text: preview }] : []),
    ...(fold ? [
      { id: "more", component: "Collapsible", label: "Show details", expandedLabel: "Hide details", defaultOpen: false, child: "details" },
      { id: "details", component: "Column", children: details.map(c => c.id) },
    ] : []),
    ...details,
  ];
}
