// A preview is an excerpt, never a generated summary. Keep the full original for
// selection and rich rendering. Bound work even when a forwarded report is huge.
export function handoffPreview(text: string): string | undefined {
  const points = Array.from(text.slice(0, 322));
  if (points.length <= 160 && !/```|~~~/.test(text) && text.split("\n").length <= 3) return;
  const sample = points.slice(0, 160).join("");
  const first = sample.split(/\r?\n/, 1)[0];
  const sentence = first.match(/^.+?[.!?。！？](?=\s|$)/u)?.[0];
  if (sentence && sentence.length < sample.length) return sentence;
  const bounded = Array.from(first).slice(0, 159).join("");
  const breakAt = bounded.lastIndexOf(" ");
  return (breakAt >= 90 && first.length > bounded.length ? bounded.slice(0, breakAt) : bounded).trimEnd() + "…";
}

// A portable, inert fallback for clients without the local rich-text slot.
export function handoffContent(text: string, sections: readonly { title: string; text: string }[] = []) {
  const preview = handoffPreview(text);
  const count = preview ? preview.replace(/…$/, "").length : 0;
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
    { id: "handoffBody", component: "Column", children: [...(count ? ["preview"] : []), ...(fold ? ["more"] : details.map(c => c.id))] },
    ...(count ? [{ id: "preview", component: "Text", text: text.slice(0, count) }] : []),
    ...(fold ? [
      { id: "more", component: "Collapsible", label: "Show details", expandedLabel: "Hide details", defaultOpen: false, child: "details" },
      { id: "details", component: "Column", children: details.map(c => c.id) },
    ] : []),
    ...details,
  ];
}
