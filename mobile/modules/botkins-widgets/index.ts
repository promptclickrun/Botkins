import { requireOptionalNativeModule } from "expo-modules-core";

type Native = {
  /** Replace live computers, retain offline pairings and forget the rest. */
  setWidgets(json: string, paired: string[]): Promise<boolean>;
  /** True means the launcher accepted the request, not that the person confirmed it. */
  pinWidget(hostId: string, widgetId: string): Promise<boolean>;
};

export const AndroidWidgets = requireOptionalNativeModule<Native>("BotkinsWidgets");
