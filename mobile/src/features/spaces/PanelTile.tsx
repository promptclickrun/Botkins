// A panel as a card: its title and the one thing it says (the panel widget's own line), and nothing
// of it running. A tap opens the panel; a hold pins it to Home or takes it off. Shown in a space
// set to Cards, and on Home for a pinned panel.
import { Pin } from "lucide-react-native";
import { useContext } from "react";
import { StyleSheet, View } from "react-native";
import type { Bot, PanelView } from "@/link/types";
import { usePrefs } from "@/state/prefs";
import { ago } from "@/state/time";
import { panelHeadline } from "@/state/widgetData";
import { Badge, BotAvatar, Dot, HoldMenu, lift, PlainRows, prefetchFrame, radius, space as gap, T, Tap, tint, useTheme } from "@/ui";
import { markItemSeen, openPanel, setPanelPinned, usePanelPinned } from "./data";
import { isApp } from "./logic";

type Props = {
  panel: PanelView;
  spaceId: string;
  bot?: Bot;
  changed?: boolean;
  /** The whole row, with the panel's bot beside its title. Without it the card shares its row with another. */
  wide?: boolean;
  /** A last line of its own (on Home, the panel's space) in place of who updated it and when. */
  foot?: string;
  /** Unified merged built-in space: host label shown when 2+ hosts contribute. */
  hostLabel?: string;
  /** Temporarily highlights this panel when navigated to via openSpace / deep link. */
  highlighted?: boolean;
};

export function PanelTile({ panel, spaceId, bot, changed = false, wide = false, foot, hostLabel, highlighted = false }: Props) {
  const theme = useTheme();
  const { colors, dark } = theme;
  const hasBackdrop = usePrefs((prefs) => prefs.backdrop !== "clean");
  // On a Face page a card is a plain part of the page, with a hairline under it.
  const plain = useContext(PlainRows);
  const pinned = usePanelPinned(spaceId, panel.id);
  const { value, note } = panelHeadline(panel);
  const open = () => {
    for (const block of panel.blocks) {
      if (block.type === "html" && block.frame) prefetchFrame(block.frame);
    }
    if (changed) markItemSeen(spaceId, panel.id, panel.updatedAt);
    openPanel(spaceId, panel.id);
  };
  const pin = () => setPanelPinned({ spaceId, panelId: panel.id }, !pinned);
  const pinWord = pinned ? "Take off Home" : "Pin to Home";
  const last = foot ?? [bot?.name, hostLabel, "Updated " + ago(panel.updatedAt)].filter(Boolean).join(" · ");
  const marks = (
    <>
      {pinned && !foot && <Pin size={14} color={colors.muted} strokeWidth={2.2} />}
      {isApp(panel) && <Badge label="App" />}
      {changed && <Dot size={8} />}
    </>
  );
  const cardBody = (
    <>
      {wide ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: gap.sm, marginBottom: gap.xs }}>
          <BotAvatar bot={bot} size={28} badge={false} />
          <T variant="headline" numberOfLines={2} style={{ flex: 1 }}>
            {panel.title}
          </T>
          {marks}
        </View>
      ) : (
        <View style={{ flex: 1, flexDirection: "row", alignItems: "flex-start", gap: gap.sm }}>
          <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
            <T variant="footnote" color="muted" numberOfLines={2}>
              {panel.title}
            </T>
            {!!hostLabel && (
              <T variant="caption" color="faint" numberOfLines={1}>
                {hostLabel}
              </T>
            )}
          </View>
          {marks}
        </View>
      )}
      {!!value && (
        <T variant={wide ? "title2" : "title1"} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.6}>
          {value}
        </T>
      )}
      {!!note && (
        <T variant={value ? "footnote" : "subhead"} color={value ? "muted" : "ink2"} numberOfLines={value ? 1 : 3}>
          {note}
        </T>
      )}
      {(wide || !!foot) && !!last && (
        <T variant="footnote" color="muted" numberOfLines={1}>
          {last}
        </T>
      )}
    </>
  );
  return (
    <HoldMenu
      title={panel.title}
      actions={[
        { id: "pin", title: pinWord, image: pinned ? "pin.slash" : "pin" },
        { id: "open", title: "Open", image: "arrow.up.left.and.arrow.down.right" },
      ]}
      onPressAction={({ nativeEvent }) => (nativeEvent.event === "pin" ? pin() : open())}
      style={{ flex: 1, minWidth: 0 }}
    >
      <Tap
        onPress={open}
        feel="select"
        sink={0.98}
        hitSlop={0}
        accessibilityLabel={[panel.title, value, note, changed ? "changed" : "", pinned ? "on Home" : ""].filter(Boolean).join(", ")}
        accessibilityHint="Long press for more"
        accessibilityActions={[{ name: "pin", label: pinWord }]}
        onAccessibilityAction={pin}
        style={plain ? {
          flex: 1, minHeight: wide ? 72 : 108, paddingVertical: gap.lg, gap: gap.xs,
          borderBottomWidth: highlighted ? 2 : StyleSheet.hairlineWidth, borderBottomColor: highlighted ? colors.accent : colors.line,
        } : [
          {
            flex: 1,
            minHeight: wide ? undefined : 124,
            padding: gap.lg,
            gap: gap.xs,
            borderRadius: radius.lg,
            backgroundColor: hasBackdrop ? tint(colors.surface, dark ? 0.62 : 0.84) : colors.surface,
            borderWidth: highlighted ? 2 : StyleSheet.hairlineWidth,
            borderColor: highlighted
              ? colors.accent
              : hasBackdrop
                ? dark
                  ? "rgba(255,255,255,0.16)"
                  : "rgba(15,23,42,0.09)"
                : colors.line,
          },
          lift(theme),
        ]}
      >
        {cardBody}
      </Tap>
    </HoldMenu>
  );
}
