// Settings › About › Energy readout: one switch, off from the start, that turns on the resource
// ledger (src/state/ledger.ts) in any build and asks iOS for MetricKit's daily figures. Off, the
// ledger stays the shared no-op and nothing here subscribes to anything.
import * as Application from "expo-application";
import { Platform } from "react-native";
import { create } from "zustand";
import { Energy } from "../../modules/botkins-activity/energy";
import { keep, readKept } from "./keep";
import { energyReport, type EnergyReport, type MetricKitFigures, readMetricKit } from "./energyReport";
import { count, ledgerSnapshot, setLedgerSwitch } from "./ledger";
import { useApp } from "./store";

const KEY = "botkins.energy.v1";

export const useEnergySwitch = create<{ on: boolean }>(() => ({ on: false }));

let unsubscribe: (() => void) | null = null;

function apply(on: boolean) {
  setLedgerSwitch(on);
  if (on && !unsubscribe) unsubscribe = useApp.subscribe(() => count("storeCommits"));
  if (!on && unsubscribe) {
    unsubscribe();
    unsubscribe = null;
  }
  try {
    Energy?.setEnabled(on);
  } catch {
    // An older build without MetricKit: the ledger still works.
  }
}

/** Reads the saved switch as the app starts. */
export async function loadEnergySwitch(): Promise<void> {
  try {
    const on = (await readKept(KEY)) === "on";
    useEnergySwitch.setState({ on });
    if (on) apply(true);
  } catch {
    // Unreadable (the keychain is locked): stays off for this launch.
  }
}

export function setEnergySwitch(on: boolean): void {
  useEnergySwitch.setState({ on });
  apply(on);
  void keep(KEY, on ? "on" : "off").catch(() => {});
}

/** MetricKit exists in this build (an iPhone build with the native module). */
export const metricKitAvailable = (): boolean => {
  try {
    return Platform.OS === "ios" && !!Energy?.available();
  } catch {
    return false;
  }
};

export function latestMetricKit(): MetricKitFigures | null {
  try {
    const json = Energy?.latest();
    return json ? readMetricKit(JSON.parse(json)) : null;
  } catch {
    return null;
  }
}

export function currentEnergyReport(): EnergyReport {
  return energyReport(ledgerSnapshot(), latestMetricKit(), {
    version: Application.nativeApplicationVersion ?? undefined,
    build: Application.nativeBuildVersion ?? undefined,
    platform: Platform.OS,
    os: String(Platform.Version),
  });
}
