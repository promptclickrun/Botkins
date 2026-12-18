import { requireOptionalNativeModule } from "expo-modules-core";

export type HomeAuthorization = "granted" | "denied" | "undetermined" | "unavailable";

export type HomeControlRequest = {
  id: string;
  accessory: string;
  home?: string;
  room?: string;
} & ({ power: boolean; brightness?: never } | { brightness: number; power?: never });

export type HomeKitNative = {
  status(): Promise<HomeAuthorization>;
  /** The Device access switch is the only entry point for requesting permission. */
  request(): Promise<HomeAuthorization>;
  /** Only a command acknowledgement crosses the bridge. Inventory and values stay local. */
  requestControl(input: HomeControlRequest): Promise<boolean>;
  cancel(id: string): void;
};

export const homeKit = requireOptionalNativeModule<HomeKitNative>("BotkinsHome");
