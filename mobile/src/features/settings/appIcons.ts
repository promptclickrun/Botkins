// The icons in Settings › Appearance. Plain data, shared with the build (plugins/withAppIcons.js).
import icons from "../../../plugins/appIcons.json";

export type AppIconId = "light" | "dark" | "black" | "white";

/** The choices in order. Only iPhone has an icon that follows light and dark mode, its own: null. */
export const APP_ICONS = (os: string): (AppIconId | null)[] => [...(os === "ios" ? [null] : []), ...icons.map((icon) => icon.id as AppIconId)];
export const appIconTitle = (id: AppIconId | null) => icons.find((icon) => icon.id === id)?.name ?? "Automatic";
