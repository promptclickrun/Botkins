// Ordinary tags often arrive as "warning" for routine attention. Status badges,
// explicit risks and alerts carry their own semantics and bypass this mapping.
export function cardTagTone(tone: unknown) {
  return tone === "negative" || tone === "positive" ? tone : "accent";
}
