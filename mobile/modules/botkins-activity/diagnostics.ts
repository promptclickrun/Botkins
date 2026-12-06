// MetricKit crash and hang reports for usage and diagnostics. The native half is ios/BotkinsDiagnosticsModule.swift;
// Android and a build without it have `Diagnostics === null`.
import { requireOptionalNativeModule } from "expo-modules-core";

type Native = {
  /** Subscribes to MetricKit's diagnostics (kept across launches) or stops and drops what was kept. */
  setEnabled(on: boolean): void;
  /** The reports kept since the last call, as a JSON list, and forgets them. */
  drain(): string;
};

export const Diagnostics = requireOptionalNativeModule<Native>("BotkinsDiagnostics");
