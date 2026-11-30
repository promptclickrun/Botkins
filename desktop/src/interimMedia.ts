import { findPathSpans } from "../desktop/path-detector.mjs";
import type { A2uiSurface, Message, WorkflowActionCard } from "./types";

export type InterimCanvasPayload = {
  mediaText: string;
  a2uiSurfaces: A2uiSurface[];
  actionCard?: WorkflowActionCard;
};

/** Collects `MEDIA:` paths and A2UI surface IDs already rendered by a run's non-interim replies. */
export function collectReplyMediaAndSurfaces(messages: readonly Message[]): {
  mediaPaths: Set<string>;
  surfaceIds: Set<string>;
} {
  const mediaPaths = new Set<string>();
  const surfaceIds = new Set<string>();
  for (const message of messages) {
    if (message.role !== "assistant" || message.interim) continue;
    if (message.text?.includes("MEDIA:")) {
      for (const span of findPathSpans(message.text)) {
        if (span.media) mediaPaths.add(span.path);
      }
    }
    for (const surface of message.a2uiSurfaces ?? []) {
      if (surface && !surface.deleted) surfaceIds.add(surface.surfaceId);
    }
  }
  return { mediaPaths, surfaceIds };
}

/**
 * Extracts A2UI surfaces, action cards, and unique `MEDIA:` lines from an interim message so they
 * still land in the chat canvas even when interim prose is folded or hidden.
 */
export function interimCanvasPayload(
  message: Pick<Message, "role" | "text" | "a2uiSurfaces" | "actionCard">,
  seenMedia: Set<string>,
  seenSurfaces: Set<string>,
  options: { includeMedia: boolean } = { includeMedia: true },
): InterimCanvasPayload | null {
  if (message.role !== "assistant") return null;
  const mediaLines: string[] = [];
  if (options.includeMedia && message.text?.includes("MEDIA:")) {
    for (const span of findPathSpans(message.text)) {
      if (!span.media || seenMedia.has(span.path)) continue;
      seenMedia.add(span.path);
      mediaLines.push(message.text.slice(span.start, span.end));
    }
  }
  const a2uiSurfaces: A2uiSurface[] = [];
  for (const surface of message.a2uiSurfaces ?? []) {
    if (!surface || surface.deleted || seenSurfaces.has(surface.surfaceId)) continue;
    seenSurfaces.add(surface.surfaceId);
    a2uiSurfaces.push(surface);
  }
  const actionCard = message.actionCard;
  if (!mediaLines.length && !a2uiSurfaces.length && !actionCard) return null;
  return {
    mediaText: mediaLines.join("\n"),
    a2uiSurfaces,
    ...(actionCard && { actionCard }),
  };
}
