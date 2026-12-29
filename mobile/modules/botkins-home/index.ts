import { requireOptionalNativeModule } from "expo-modules-core";

export type HomeAuthorization = "granted" | "denied" | "undetermined" | "unavailable";

export type HomeControlRequest = {
  id: string;
  accessory: string;
  home?: string;
  room?: string;
} & ({ power: boolean; brightness?: never } | { brightness: number; power?: never });

/** The only writes v2 makes. Locks, security systems, doors and anything needing authorization data stay read only. */
export const HOME_ACTIONS = ["power", "brightness", "position", "speed", "hue", "saturation", "targetTemperature"] as const;
export type HomeAction = (typeof HOME_ACTIONS)[number];

/** Exact HomeKit ids only. `live` reads current values; otherwise only structure and metadata. */
export type HomeSnapshotRequest = { id: string; homeId?: string; roomId?: string; accessoryId?: string; offset: number; limit: number; live: boolean };
export type HomeSceneRequest = { id: string; homeId: string; sceneId: string };
export type HomeSetRequest = { id: string; homeId: string; accessoryId: string; serviceId: string; characteristicId: string; action: HomeAction; value: boolean | number };

export type HomeReadError = "unreachable" | "unavailable" | "timeout" | "failed";
export type HomeCharacteristic = {
  id: string; type: string; readable: boolean; writable: boolean; action?: HomeAction;
  value?: boolean | number | string; unit?: string; min?: number; max?: number; step?: number; error?: HomeReadError;
};
export type HomeService = { id: string; name: string; type: string; characteristics: HomeCharacteristic[] };
export type HomeAccessory = { id: string; name: string; roomId?: string; reachable: boolean; services: HomeService[] };
export type HomeSnapshot = {
  homes: { id: string; name: string; rooms: { id: string; name: string }[]; scenes: { id: string; name: string }[]; accessories: HomeAccessory[] }[];
  nextOffset?: number;
};

export type HomeKitNative = {
  status(): Promise<HomeAuthorization>;
  /** The Device access switch is the only entry point for requesting permission. */
  request(): Promise<HomeAuthorization>;
  /** v1: only a command acknowledgement crosses the bridge. */
  requestControl(input: HomeControlRequest): Promise<boolean>;
  /** v2: scoped homes, rooms, scenes and accessories, with live readings when asked. */
  snapshot?(input: HomeSnapshotRequest): Promise<HomeSnapshot>;
  /** v2: true only when HomeKit reports every action in a safe scene ran. */
  runScene?(input: HomeSceneRequest): Promise<boolean>;
  /** v2: true only after the device reads back the value written. */
  setValue?(input: HomeSetRequest): Promise<boolean>;
  /** On-device only. Every field comes from the operation whose fresh reading matched. */
  setVerified?(input: HomeSetRequest): Promise<(HomeSetRequest & { verified: true }) | false>;
  cancel(id: string): void;
};

export const homeKit = requireOptionalNativeModule<HomeKitNative>("BotkinsHome");
