/**
 * Resolves what a live turn displays on mobile.
 * Thinking (`showThinking`, falling back to `work !== "off"`) and interim messages / status updates
 * (`showUpdates`) are controlled independently.
 */
export function liveTurnDisplay({
  stream,
  thinking,
  intent,
  work,
  showThinking,
  showUpdates,
}: {
  stream: string;
  thinking?: string;
  intent?: string;
  work?: "off" | "lines" | "full";
  showThinking?: boolean;
  showUpdates: boolean;
}) {
  const thinkingOn = typeof showThinking === "boolean" ? showThinking : work !== "off";
  return {
    thinking: thinkingOn && thinking ? thinking : undefined,
    stream: showUpdates ? stream : "",
    intent: showUpdates ? intent : undefined,
  };
}
