/**
 * Resolves what a live turn displays on mobile.
 * Work off hides thinking even when the Thinking switch is saved as on.
 * Interim messages still follow Updates.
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
  const thinkingOn = work !== "off" && showThinking !== false;
  return {
    thinking: thinkingOn && thinking ? thinking : undefined,
    stream: showUpdates ? stream : "",
    intent: showUpdates ? intent : undefined,
  };
}
