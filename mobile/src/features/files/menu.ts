// "Files" in a chat's menu ("workspace-files-v1"): the owner's way to a chat's files. The chat screen
// mounts it with one hook and two lines (marked "Files mount" there), so it can be put back by hand.
import { type Href, router } from "expo-router";
import { useCapability, usePart } from "@/state/hooks";

const FILES = "files";

/** The menu's "Files" row when the computer has the calls and this is the owner, and what choosing it does. */
export function useFilesMenu(chatId: string) {
  const can = useCapability("workspace-files-v1");
  const member = usePart("meta")?.you?.kind === "member";
  return {
    actions: can && !member ? [{ id: FILES, title: "Files", image: "folder" }] : [],
    /** True when the action was this one (and the Files screen opened). */
    run: (action: string) => {
      if (action !== FILES) return false;
      router.push(("/chat/files?chatId=" + encodeURIComponent(chatId)) as Href);
      return true;
    },
  };
}
