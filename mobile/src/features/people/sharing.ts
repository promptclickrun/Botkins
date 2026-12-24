// What bots share with each other, in the words of the desktop's People page (desktop/src/Preferences.tsx SharingRow).
import type { Preferences } from "@/link/types";

export type ShareMode = NonNullable<Preferences["continuityShare"]>;

export const SHARE_ITEMS: { value: ShareMode; label: string }[] = [
  { value: "off", label: "Off" },
  { value: "people", label: "People and groups" },
  { value: "all", label: "People, groups and other memories" },
];
export const SHARING_HELP = "Sensitive facts and children's details are never shared, and team members never see any of it.";
