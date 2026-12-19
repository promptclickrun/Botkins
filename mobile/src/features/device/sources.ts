// What the Device access screen shows and asks the phone for, per source.
import { AlarmClock, CalendarDays, Contact, HeartPulse, Images, type LucideIcon, Mail, MapPin, Music2 } from "lucide-react-native";
import type { Access } from "@/device/access";
import { askCalendar, calendarAccess } from "@/device/calendar";
import { askContacts, chooseMoreContacts, contactsAccess } from "@/device/contacts";
import { askHealth, healthAccess } from "@/device/health";
import { askLocation, locationAccess } from "@/device/location";
import { mailReady } from "@/device/mail";
import { askMusic, musicAccess } from "@/device/music";
import { askPhotos, chooseMorePhotos, photosAccess } from "@/device/photos";
import { alarmAccess } from "@/features/alarms/phoneAlarms";
import type { DeviceLevel, DeviceSource } from "@/link/types";
import { brand } from "@/ui";
import { House, ListChecks, MessageCircle } from "lucide-react-native";
import { homeAccess } from "@/device/home";
import { askReminders, remindersAccess } from "@/device/reminders";

type On = Exclude<DeviceLevel, "off">;

export type SourceUI = {
  icon: LucideIcon;
  color: string;
  /** One short line per level: what bots may do. */
  says: Partial<Record<DeviceLevel, string>>;
  /** The segment's words for a level, where they differ from Read and Interact. */
  labels?: Partial<Record<DeviceLevel, string>>;
  /** A short line that is always shown (Mail's limit). */
  note?: string;
  /** What the phone allows now, without asking. */
  check: (level: On) => Promise<Access>;
  /** Asks for what `level` needs. */
  ask: (level: On) => Promise<Access>;
  /** With limited access, lets the person share more. */
  more?: { label: string; run: () => Promise<void> };
};

const mailAccess = async (): Promise<Access> => ((await mailReady()) ? { state: "granted" } : { state: "unavailable", reason: "Set up Mail on this iPhone first" });
const messagesAccess = async (): Promise<Access> => (await import("../../../modules/botkins-messages")).hasMessageSheet ? {state:"granted"} : {state:"unavailable"};

export const SOURCE_UI: Record<DeviceSource, SourceUI> = {
  homekit: {
    icon: House,
    color: brand.honey,
    says: {
      off: "Bots can't access Apple Home.",
      read: "Bots can list rooms, accessories and scenes and check live values. They can't make changes.",
      interact: "Bots can read your home, control supported accessories and run scenes.",
    },
    note: "Read and Interact share home details with your chosen AI provider in private chats. Keep Botkins open on this iPhone.",
    check: () => homeAccess(),
    ask: () => homeAccess(true),
  },
  reminders: {
    icon: ListChecks,
    color: brand.clay,
    says: { off: "Bots can't see your reminders", read: "Bots can find reminders and read their notes", interact: "Bots can also create, edit, complete and reopen reminders" },
    note: "Separate from Calendar. You confirm deletions on this iPhone. Shared lists may be visible to others.",
    check: remindersAccess,
    ask: askReminders,
  },
  alarms: {
    icon: AlarmClock,
    color: brand.honey,
    labels: { interact: "Set and cancel" },
    says: { off: "Bots can't use alarms on this phone", read: "Bots can list your Botkins alarms", interact: "Bots can list, set and cancel Botkins alarms on this phone" },
    note: "Your phone must be connected. Bots can't access the Clock app.",
    check: () => alarmAccess(),
    ask: () => alarmAccess(true),
  },
  calendar: {
    icon: CalendarDays,
    color: brand.clay,
    says: { off: "Bots can't see your calendar", read: "Bots can see your events", interact: "Bots can also add and change events" },
    check: () => calendarAccess(),
    ask: () => askCalendar(),
  },
  contacts: {
    icon: Contact,
    color: brand.tide,
    says: { off: "Bots can't see your contacts", read: "Bots can look up your contacts", interact: "Bots can also add and change contacts" },
    check: () => contactsAccess(),
    ask: () => askContacts(),
    more: { label: "Choose more contacts", run: chooseMoreContacts },
  },
  health: {
    icon: HeartPulse,
    color: brand.rose,
    says: { off: "Bots can't see your Health data", read: "Bots can read your activity, sleep and more", interact: "Bots can also log water, weight and more" },
    check: (level) => healthAccess(level),
    ask: (level) => askHealth(level),
  },
  location: {
    icon: MapPin,
    color: brand.fern,
    labels: { read: "While open", interact: "Always" },
    says: {
      off: "Location is off for bots and Inbox weather",
      read: "Bots and Inbox weather can use location while Botkins is open",
      interact: "Bots can get your precise location, even with Botkins in the background",
    },
    note: "Weather sends a nearby station’s coordinates to the US National Weather Service, or a station ID to Bright Sky outside the US or during outages. Neither receives your phone’s coordinates.",
    check: (level) => locationAccess(level),
    ask: (level) => askLocation(level),
  },
  photos: {
    icon: Images,
    color: brand.honey,
    says: { off: "Bots can't see your photos", read: "Bots can list your photos and look at the ones they ask for" },
    check: () => photosAccess(),
    ask: () => askPhotos(),
    more: { label: "Choose more photos", run: chooseMorePhotos },
  },
  music: {
    icon: Music2,
    color: brand.rose,
    says: { off: "Bots can't use Apple Music on this phone", read: "Bots can search and see what is playing", interact: "Bots can also play music and change playlists" },
    labels: { interact: "Play and change" },
    check: () => musicAccess(),
    ask: () => askMusic(),
  },
  mail: {
    icon: Mail,
    color: brand.clay,
    says: { off: "Bots can't write email here", interact: "Bots can fill in an email for you to send" },
    labels: { interact: "Compose" },
    note: "iPhone doesn't let apps read mail. Reading is set up on your Mac.",
    check: () => mailAccess(),
    ask: () => mailAccess(),
  },
  messages: {
    icon:MessageCircle, color:brand.clay, labels:{interact:"Compose"},
    says:{off:"Bots can’t draft texts",interact:"Edit or send the draft yourself in Messages"},
    note:"No access to message history. Names require Contacts.", check:messagesAccess, ask:messagesAccess,
  },
};
