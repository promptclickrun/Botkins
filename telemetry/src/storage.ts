// Where accepted events go: Cloudflare Workers Analytics Engine, one data point per event.
//
// Analytics Engine keeps data points for three months and then drops them; nothing else is kept. A data point
// has no address field, and the Worker writes none: only the clean event, its batch's ids and its context.
// Without the ANALYTICS binding (a test run, or storage switched off) events are accepted and dropped.

import type { CleanEvent } from "./validate.ts";

export interface AnalyticsDataset {
  writeDataPoint(point: { indexes?: string[]; blobs?: (string | null)[]; doubles?: number[] }): void;
}

export interface Origin {
  source: "desktop" | "host" | "mobile" | "relay";
  object?: string;
  device?: string;
  session?: string;
  context?: Record<string, string>;
}

/** The order of `blobs` in every data point. Queries read them by position (blob1 = source, …). */
export const BLOBS = ["source", "event", "object", "device", "session", "appVersion", "os", "osVersion", "arch", "deviceClass", "channel", "properties", "measurements"] as const;

export function dataPoint(origin: Origin, event: CleanEvent): { indexes: string[]; blobs: string[]; doubles: number[] } {
  const context = origin.context ?? {};
  const value = (name: (typeof BLOBS)[number]): string => {
    switch (name) {
      case "source":
        return origin.source;
      case "event":
        return event.name;
      case "object":
        return origin.object ?? "";
      case "device":
        return origin.device ?? "";
      case "session":
        return origin.session ?? "";
      case "properties":
        return JSON.stringify(event.properties);
      case "measurements":
        return JSON.stringify(event.measurements);
      default:
        return context[name] ?? "";
    }
  };
  return {
    // Sampling keeps every event of one device together.
    indexes: [origin.device ?? origin.source],
    blobs: BLOBS.map(value),
    doubles: [event.t],
  };
}

export function store(dataset: AnalyticsDataset | undefined, origin: Origin, events: readonly CleanEvent[]): number {
  if (!dataset) {
    console.warn("telemetry_storage_unconfigured");
    return 0;
  }
  let written = 0;
  for (const event of events) {
    try {
      dataset.writeDataPoint(dataPoint(origin, event));
      written += 1;
    } catch {
      console.warn("telemetry_storage_failed");
      break;
    }
  }
  return written;
}
