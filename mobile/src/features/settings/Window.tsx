// <Computer>'s app: how the app on the computer looks (its Settings › Appearance). Each control shows only when the computer sends its field; an older one
// sends fewer. The theme and font lists are the desktop's, by the same ids as the phone's.
import { MenuView } from "@react-native-menu/menu";
import { type Href, router } from "expo-router";
import { Check, ChevronsUpDown, Link, Volume2 } from "lucide-react-native";
import { StyleSheet, View } from "react-native";
import type { Appearance, Preferences } from "@/link/types";
import { useOnline, usePart, useSettings } from "@/state/hooks";
import { api } from "@/state/link";
import { BACKDROPS, backdropById, brand, Group, IconTile, Label, Loading, Page, radius, Row, Segmented, space, T, THEMES, type ThemeDef, themeById, useTheme } from "@/ui";
import { DESKTOP_TEXT_SIZES, desktopFonts, desktopFontShown } from "./computer";
import { useHeld } from "./shared";

const MODES: { value: Appearance["theme"]; label: string }[] = [
  { value: "system", label: "System" },
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
];
const AGENT_MESSAGES: { value: NonNullable<Appearance["agentMessages"]>; label: string }[] = [
  { value: "canvas", label: "Canvas" },
  { value: "bubbles", label: "Bubbles" },
];

/** A theme as the desktop's card draws it: its page, a line of ink, your bubble and its action color. */
function Swatch({ theme, dark }: { theme: ThemeDef; dark: boolean }) {
  const look = theme[dark ? "dark" : "light"];
  return (
    <View style={{ width: 36, height: 36, borderRadius: radius.sm, overflow: "hidden", backgroundColor: look.canvas, borderWidth: StyleSheet.hairlineWidth, borderColor: look.lineStrong, padding: 5, gap: 3 }}>
      <View style={{ width: "70%", height: 3, borderRadius: 2, backgroundColor: look.ink }} />
      <View style={{ alignSelf: "flex-end", width: "55%", height: 8, borderRadius: 3, backgroundColor: look.bubble }} />
      <View style={{ marginTop: "auto", height: 5, borderRadius: 3, backgroundColor: look.accent }} />
    </View>
  );
}

export default function Window() {
  const { colors, dark } = useTheme();
  const online = useOnline();
  const settings = useSettings();
  const meta = usePart("meta");
  const platform = meta?.platform;
  const appTitle = (meta?.name?.trim() || "Your computer") + "'s app";
  const [look, holdLook] = useHeld(settings?.appearance);
  const [prefs, holdPrefs] = useHeld(settings && { linkPreviews: settings.linkPreviews, readAloud: settings.readAloud });
  if (!settings || !look || !prefs)
    return (
      <Page title={appTitle}>
        <Loading />
      </Page>
    );

  const setLook = (patch: Partial<Appearance>) => void holdLook(patch, () => api.setPreferences({ appearance: patch }));
  const setPref = (patch: Pick<Preferences, "linkPreviews" | "readAloud">) => void holdPrefs(patch, () => api.setPreferences(patch));

  // Which half of a theme the computer shows: "System" follows the computer, shown here as this phone's.
  const showDark = look.theme === "dark" || (look.theme === "system" && dark);
  const fonts = desktopFonts(platform);
  const font = look.font !== undefined ? fonts.find((item) => item.id === desktopFontShown(look.font, platform)) : undefined;
  return (
    <Page title={appTitle} caption="How Botkins looks on that computer">
      {look.colorTheme !== undefined && (
        <View>
          <Label>Theme</Label>
          <Group>
            {THEMES.map((theme) => {
              const on = theme.id === themeById(look.colorTheme).id;
              return (
                <Row
                  key={theme.id}
                  leading={<Swatch theme={theme} dark={showDark} />}
                  title={theme.name}
                  trailing={on ? <Check size={18} color={colors.accentText} strokeWidth={2.6} /> : undefined}
                  disabled={!online}
                  onPress={on ? undefined : () => setLook({ colorTheme: theme.id })}
                />
              );
            })}
          </Group>
        </View>
      )}

      <View style={{ gap: space.md }}>
        <Label style={{ marginBottom: 0 }}>Light or dark</Label>
        <Segmented options={MODES} value={look.theme} onChange={(theme) => setLook({ theme })} />
      </View>

      {look.backdrop !== undefined && (
        <View style={{ gap: space.md }}>
          <Label style={{ marginBottom: 0 }}>Backdrop</Label>
          <Segmented
            options={BACKDROPS.map((item) => ({ value: item.id, label: item.name }))}
            value={backdropById(look.backdrop).id}
            onChange={(backdrop) => setLook({ backdrop })}
          />
        </View>
      )}

      {(font || look.textSize !== undefined) && (
        <View style={{ gap: space.md }}>
          <Label style={{ marginBottom: 0 }}>Text</Label>
          {font && (
            <Group>
              <MenuView
                actions={fonts.map((item) => ({ id: item.id, title: item.name, state: item.id === font.id ? "on" : "off" }))}
                onPressAction={({ nativeEvent }) => nativeEvent.event !== font.id && setLook({ font: nativeEvent.event })}
                isAnchoredToRight
              >
                <View accessible accessibilityRole="button" accessibilityLabel={"Font, " + font.name} accessibilityHint="Opens the choices">
                  <Row title="Font" value={font.name} trailing={<ChevronsUpDown size={16} color={colors.faint} strokeWidth={2.2} />} />
                </View>
              </MenuView>
            </Group>
          )}
          {look.textSize !== undefined && <Segmented options={DESKTOP_TEXT_SIZES} value={look.textSize} onChange={(textSize) => setLook({ textSize })} />}
        </View>
      )}

      {look.avatarAnimations !== undefined && (
        <View>
          <Label>Avatars</Label>
          <Group>
            <Row
              title="Avatar animations"
              toggled={look.avatarAnimations}
              disabled={!online}
              onToggle={(avatarAnimations) => setLook({ avatarAnimations })}
            />
          </Group>
        </View>
      )}

      <View>
        <Label>Your messages</Label>
        <Group>
          <Row title="Use the theme's color" toggled={look.bubble === "theme"} disabled={!online} onToggle={(on) => setLook({ bubble: on ? "theme" : themeById(look.colorTheme)[showDark ? "dark" : "light"].bubble })} />
          {look.bubble !== "theme" && (
            <Row
              title="Bubble color"
              leading={<View style={{ width: 28, height: 28, borderRadius: 14, backgroundColor: look.bubble, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.lineStrong }} />}
              value={look.bubble.toUpperCase()}
              chevron
              disabled={!online}
              onPress={() => router.push("/settings/bubble" as Href)}
            />
          )}
        </Group>
      </View>

      {look.agentMessages !== undefined && (
        <View style={{ gap: space.md }}>
          <Label style={{ marginBottom: 0 }}>Agent messages</Label>
          <Segmented
            options={AGENT_MESSAGES}
            value={look.agentMessages === "bubbles" ? "bubbles" : "canvas"}
            onChange={(agentMessages) => setLook({ agentMessages })}
          />
          {look.agentBubble !== undefined && (
            <Group>
              <Row
                title="Use the theme's color"
                toggled={look.agentBubble === "theme"}
                disabled={!online}
                onToggle={(on) => setLook({ agentBubble: on ? "theme" : "#2563eb" })}
              />
              {look.agentBubble !== "theme" && (
                <Row
                  title="Default bubble color"
                  leading={<View style={{ width: 28, height: 28, borderRadius: 14, backgroundColor: look.agentBubble, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.lineStrong }} />}
                  value={look.agentBubble.toUpperCase()}
                  chevron
                  disabled={!online}
                  onPress={() => router.push("/settings/bubble?target=agent" as Href)}
                />
              )}
            </Group>
          )}
        </View>
      )}

      {(prefs.linkPreviews !== undefined || prefs.readAloud !== undefined) && (
        <View>
          <Label>Conversations</Label>
          <Group>
            {prefs.linkPreviews !== undefined && <Row leading={<IconTile icon={Link} color={brand.rose} />} title="Show link previews" subtitle="Your computer loads public links and photos in replies." toggled={prefs.linkPreviews} disabled={!online} onToggle={(linkPreviews) => setPref({ linkPreviews })} />}
            {prefs.readAloud !== undefined && <Row leading={<IconTile icon={Volume2} color={brand.rose} />} title="Read replies aloud" subtitle="Each new reply in the open chat" toggled={prefs.readAloud} disabled={!online} onToggle={(readAloud) => setPref({ readAloud })} />}
          </Group>
        </View>
      )}

    </Page>
  );
}
