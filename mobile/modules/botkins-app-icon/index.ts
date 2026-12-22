// The app's icon on this phone's Home Screen. The icons are put in the app by plugins/withAppIcons.js.
// A build without the native half has `AppIcon === null`, and Settings leaves the choice out.
import { requireOptionalNativeModule } from "expo-modules-core";

type Native = {
  /** The icon in use: an id from plugins/appIcons.json, or null for the app's own. */
  get(): Promise<string | null>;
  /** iPhone changes it at once and says so. Android changes it when the person leaves the app. */
  set(id: string | null): Promise<void>;
};

export const AppIcon = requireOptionalNativeModule<Native>("BotkinsAppIcon");
