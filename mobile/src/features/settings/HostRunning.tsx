// The computer's page › Connection and "Botkins on <name>", for one computer (`serverId`). Each
// reads that computer's own link and parts (`useHostView`) and its calls go over that link
// (`callHost`), so the page for one computer never changes another one or the computer Settings is
// for. They were the old Running page (`/settings/desktop`), which now opens the computer's page.
import { Eraser, Globe, HardDrive, LogIn, MonitorCog, ScreenShare } from "lucide-react-native";
import { useState } from "react";
import { Alert, View } from "react-native";
import type { Calls } from "@/link/types";
import { isRelayHost } from "@/link/relay";
import { attempt, callHost } from "@/state/link";
import { Group, IconTile, Label, Row, Segmented, space, T, useTheme } from "@/ui";
import { InfoRow } from "./shared";
import { useHostView } from "./useFleet";

const NATIVE_BROWSER_DISPLAY_OPTIONS: { value: "auto" | "visible" | "headless"; label: string }[] = [
  { value: "auto", label: "Auto" },
  { value: "visible", label: "Visible" },
  { value: "headless", label: "Headless" },
];

type PreferencesPatch = Parameters<Calls["setPreferences"]>[0];

/** The computer's addresses, and whether it can be reached away from home (its relay entry, shown as one row). */
export function HostConnection({ serverId }: { serverId: string }) {
  const { pairing } = useHostView(serverId);
  const hosts = pairing?.hosts.filter((host) => !isRelayHost(host)).slice(0, 3) ?? [];
  const awayFromHome = !!pairing?.hosts.some(isRelayHost);
  if (!hosts.length && !awayFromHome) return null;
  return (
    <Group>
      {hosts.length > 0 && (
        <InfoRow title={hosts.length === 1 ? "Address" : "Addresses"}>
          {hosts.map((host) => (
            <T key={host} variant="mono" color="ink2" numberOfLines={1} selectable>
              {host}
            </T>
          ))}
        </InfoRow>
      )}
      {awayFromHome && (
        <InfoRow title="Away from home">
          <T variant="callout" weight="500">
            On
          </T>
        </InfoRow>
      )}
    </Group>
  );
}

/**
 * Settings › General › Background on the computer: keep running with the window closed, start with
 * the computer, computer use and the built-in browser. These change the app on the computer only,
 * never this phone; the words say so, because a person read them as the phone's own and turned them
 * off to save the phone's battery.
 */
export function HostRunning({ serverId, name }: { serverId: string; name: string }) {
  const { colors } = useTheme();
  const view = useHostView(serverId);
  const online = view.link === "online";
  const settings = view.parts.settings;
  const hasNativeBrowser = !!view.parts.meta?.capabilities.includes("native-browser-v1");
  const [held, setHeld] = useState<Partial<{ keepRunning: boolean; runAtStartup: boolean }>>({});
  const [computerUse, setComputerUseBusy] = useState<boolean | null>(null);
  const computerUseOn = computerUse ?? settings?.computerUse === true;
  const [nativeBrowser, setNativeBrowserBusy] = useState<boolean | null>(null);
  const nativeBrowserOn = nativeBrowser ?? settings?.nativeBrowser === true;
  const [nativeDisplay, setNativeDisplayBusy] = useState<"auto" | "visible" | "headless" | null>(null);
  const nativeDisplayMode = nativeDisplay ?? settings?.nativeBrowserDisplay ?? "auto";
  const [nativePersist, setNativePersistBusy] = useState<boolean | null>(null);
  const nativePersistOn = nativePersist ?? settings?.nativeBrowserPersist !== false;
  const [clearingBrowser, setClearingBrowser] = useState(false);
  const saved = settings?.background;
  // An older computer has no such setting.
  if (!saved) return null;
  const background = { ...saved, ...held };
  const setPreferences = (patch: PreferencesPatch) => callHost(serverId, "setPreferences", patch);
  // The computer puts a choice back when the system refuses it, and says why; the switch then shows what it kept.
  const set = async (patch: Partial<typeof background>) => {
    setHeld((was) => ({ ...was, ...patch }));
    await attempt(setPreferences({ background: { ...background, ...patch } }));
    setHeld((was) => {
      const rest = { ...was };
      for (const key of Object.keys(patch) as (keyof typeof patch)[]) delete rest[key];
      return rest;
    });
  };
  /** One switch: shown as asked while the computer answers, then as the computer keeps it. */
  const change = async <V,>(busy: (value: V | null) => void, value: V, patch: PreferencesPatch) => {
    busy(value);
    try {
      await setPreferences(patch);
    } catch {
      // The switch goes back to what the computer keeps.
    } finally {
      busy(null);
    }
  };
  const confirmClearBrowserData = () => {
    Alert.alert("Clear built-in browser data?", "Signs you out of sites and deletes the built-in browser's cookies.", [
      { text: "Cancel", style: "cancel" },
      {
        text: "Clear data",
        style: "destructive",
        onPress: () => {
          setClearingBrowser(true);
          void attempt(callHost(serverId, "clearNativeBrowserProfile"), "Built-in browser data cleared.").finally(() => setClearingBrowser(false));
        },
      },
    ]);
  };
  return (
    <View>
      <Label>{"Botkins on " + name}</Label>
      <Group>
        <Row leading={<IconTile icon={MonitorCog} color={colors.ink2} />} title="Keep running with its window closed" titleLines={2} subtitle="Routines keep running, and your phones can reach it" subtitleLines={2} toggled={background.keepRunning} disabled={!online} onToggle={(keepRunning) => void set({ keepRunning })} />
        <Row leading={<IconTile icon={LogIn} color={colors.ink2} />} title="Start when the computer starts" titleLines={2} subtitle="Opens quietly when you sign in to it" subtitleLines={2} toggled={background.runAtStartup} disabled={!online} onToggle={(runAtStartup) => void set({ runAtStartup })} />
        <Row leading={<IconTile icon={ScreenShare} color={colors.ink2} />} title="Computer use on this computer" titleLines={2} subtitle="Let bots see and click apps. Grant access on the computer." subtitleLines={3} toggled={computerUseOn} disabled={!online || computerUse !== null} onToggle={(next) => void change(setComputerUseBusy, next, { computerUse: next })} />
        {hasNativeBrowser && (
          <Row leading={<IconTile icon={Globe} color={colors.ink2} />} title="Built-in browser on this computer" titleLines={2} subtitle="Let bots in your chats browse the web in a separate browser" subtitleLines={3} toggled={nativeBrowserOn} disabled={!online || nativeBrowser !== null} onToggle={(next) => void change(setNativeBrowserBusy, next, { nativeBrowser: next })} />
        )}
        {hasNativeBrowser && nativeBrowserOn && (
          <Row
            leading={<IconTile icon={HardDrive} color={colors.ink2} />}
            title="Keep cookies and logins"
            titleLines={2}
            subtitle="Kept in Botkins only, apart from your own browser"
            subtitleLines={2}
            toggled={nativePersistOn}
            disabled={!online || nativePersist !== null}
            onToggle={(next) => void change(setNativePersistBusy, next, { nativeBrowserPersist: next })}
          />
        )}
        {hasNativeBrowser && nativeBrowserOn && (
          <Row
            leading={<IconTile icon={Eraser} color={colors.ink2} />}
            title="Clear built-in browser data"
            subtitle="Sign out of sites and delete its cookies"
            subtitleLines={2}
            disabled={!online || clearingBrowser}
            onPress={confirmClearBrowserData}
          />
        )}
      </Group>
      {hasNativeBrowser && nativeBrowserOn && (
        <View style={{ gap: space.sm, paddingTop: space.md }}>
          <Label>Built-in browser display</Label>
          <Segmented
            options={NATIVE_BROWSER_DISPLAY_OPTIONS}
            value={nativeDisplayMode}
            onChange={(next) => {
              if (!online || nativeDisplay !== null || next === nativeDisplayMode) return;
              void change(setNativeDisplayBusy, next, { nativeBrowserDisplay: next });
            }}
          />
          <T variant="footnote" color="muted" style={{ paddingHorizontal: space.xs }}>
            Auto shows Chromium on Linux X11 Screen and runs headless on desktop.
          </T>
        </View>
      )}
      <T variant="footnote" color="muted" style={{ paddingHorizontal: space.xs, paddingTop: space.sm }}>
        These change the app on your computer, not on this phone.
      </T>
    </View>
  );
}
