// The dock on one computer's page ("dock-v1"): the same choices as Settings › Dock on the computer
// (desktop/src/DockSettings.tsx), in the same words (desktop/src/shared/dock.ts). Like HostRunning,
// it reads that computer's own link (`useHostView`) and changes only that computer (`callHost`).
// Dragging it is done on the computer; the phone says where it stands.
import { Dock } from "lucide-react-native";
import { useEffect, useState } from "react";
import { View } from "react-native";
import { attempt, callHost } from "@/state/link";
import { Group, IconTile, Label, Row, Segmented, space, T, useTheme } from "@/ui";
import { DOCK_CAPABILITY, DOCK_PLACES, DOCK_STYLES, dockDragHelp, type DockPlace, type DockSetting } from "../../../../desktop/src/shared/dock";
import { ChoiceRow } from "./shared";
import { useHostView } from "./useFleet";

const STYLES = DOCK_STYLES.map(({ value, label }) => ({ value, label }));

export function HostDock({ serverId, name }: { serverId: string; name: string }) {
  const { colors } = useTheme();
  const view = useHostView(serverId);
  const { settings, meta } = view.parts;
  const online = view.link === "online";
  const saved = settings?.dock;
  const [held, setHeld] = useState<Partial<DockSetting>>({});
  // What the computer says now replaces what was asked for.
  useEffect(() => setHeld({}), [saved]);
  // A server or a Linux computer has none, and it is the owner's to choose.
  if (!meta || !settings || meta.you?.kind === "member" || !["darwin", "win32"].includes(meta.platform)) return null;
  // An older app has no such setting. A newer one always has it, and says apart whether it can show a dock (a terminal host can't).
  if (saved && !meta.capabilities.includes(DOCK_CAPABILITY)) return null;
  if (!saved) {
    return (
      <View style={{ paddingTop: space.md }}>
        <T variant="footnote" color="muted" style={{ paddingHorizontal: space.xs }}>{"Update " + name + " to set up its dock from here."}</T>
      </View>
    );
  }
  const dock = { ...saved, ...held };
  const loose = dock.style === "droplet" && !!dock.spot;
  const set = async (patch: Partial<DockSetting>) => {
    setHeld((was) => ({ ...was, ...patch }));
    await attempt(callHost(serverId, "setPreferences", { dock: patch }));
    setHeld((was) => Object.fromEntries(Object.entries(was).filter(([key]) => !(key in patch))));
  };
  // A place chosen here is a fresh start: the middle of that edge, and no spot of its own.
  const stand = (place: DockPlace) => set({ place, along: 0.5, spot: null });
  return (
    <View style={{ gap: space.md }}>
      <View>
        <Label>{"Dock on " + name}</Label>
        <Group>
          <Row leading={<IconTile icon={Dock} color={colors.ink2} />} title="Show the dock" subtitle="Message or talk with a bot over its other apps, without opening Botkins" subtitleLines={2} toggled={dock.enabled} disabled={!online} onToggle={(enabled) => void set({ enabled })} />
        </Group>
      </View>
      {dock.enabled && (
        <>
          <View>
            <Label>Style</Label>
            <Segmented options={STYLES} value={dock.style} onChange={(style) => online && style !== dock.style && void set({ style })} />
            <T variant="footnote" color="muted" style={{ paddingHorizontal: space.xs, paddingTop: space.sm }}>
              {DOCK_STYLES.find((one) => one.value === dock.style)?.help}
            </T>
          </View>
          <View>
            <Label>Place</Label>
            <Group>
              {DOCK_PLACES.map((place) => (
                <ChoiceRow key={place.value} title={place.label} selected={!loose && dock.place === place.value} onPress={() => online && void stand(place.value)} />
              ))}
            </Group>
            <T variant="footnote" color="muted" style={{ paddingHorizontal: space.xs, paddingTop: space.sm }}>
              {(loose ? "The droplet is where you put it on " + name + ". " : "") + "On the computer: " + dockDragHelp(dock.style).replace(/^./, (c) => c.toLowerCase()).replace("here ", "")}
            </T>
          </View>
        </>
      )}
    </View>
  );
}
