/**
 * Resolves what a live turn displays on mobile.
 * Its thinking (none with Work in chat Off) and interim messages / status updates (`showUpdates`) are controlled independently.
 */
export function liveTurnDisplay({
  stream,
  thinking,
  intent,
  work,
  showUpdates,
}: {
  stream: string;
  thinking?: string;
  intent?: string;
  work: "off" | "lines" | "full";
  showUpdates: boolean;
}) {
  return {
    thinking: work !== "off" && thinking ? thinking : undefined,
    stream: showUpdates ? stream : "",
    intent: showUpdates ? intent : undefined,
  };
}
