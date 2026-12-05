// MetricKit for Settings › About › Energy readout. The native half is ios/BotkinsEnergyModule.swift;
// Android and a build without it have `Energy === null`.
import { requireOptionalNativeModule } from "expo-modules-core";

type Native = {
  available(): boolean;
  /** Subscribes to MetricKit (kept across launches) or stops and forgets the last payload. */
  setEnabled(on: boolean): void;
  /** The newest daily payload's figures as JSON, or null before iOS sent one. */
  latest(): string | null;
};

export const Energy = requireOptionalNativeModule<Native>("BotkinsEnergy");
