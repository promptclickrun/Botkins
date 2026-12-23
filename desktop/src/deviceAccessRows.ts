// The words of each system permission (src/DeviceAccess.tsx). Plain, for tests.
import type { ComputerAccess } from "./types";

export const ACCESS_WORDS: Record<ComputerAccess["id"], { name: string; why: string }> = {
  accessibility: { name: "Accessibility", why: "Bots can click and type in your apps, and you can dictate anywhere." },
  screenRecording: { name: "Screen Recording", why: "Bots can see app windows, and your phone can show this screen." },
  microphone: { name: "Microphone", why: "Talk to your bots and dictate messages." },
  notifications: { name: "Notifications", why: "Hear about replies, routines and approvals." },
  fullDisk: { name: "Full Disk Access", why: "Bots can read Messages, if you turn that on in Settings." },
};

/** A row's button, or nothing once it is allowed. The system never says whether notifications are on, so those are tried. */
export function accessButton(id: ComputerAccess["id"], state: ComputerAccess["state"]): string | undefined {
  if (state === "granted") return undefined;
  if (id === "notifications") return "Send a test";
  return state === "denied" ? "Open settings" : "Allow";
}
