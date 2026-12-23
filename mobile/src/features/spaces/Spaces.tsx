// Current hosts send a flat gallery. Keep the legacy page browser for older computers.
import { ChevronRight, Plus } from "lucide-react-native";
import { StyleSheet, View } from "react-native";
import { OldLink } from "@/features/bots/OldLink";
import { changedSpaces } from "@/features/chat/unread";
import { Panels } from "@/features/today/Today";
import type { Bot, PanelStart, SpaceSummary } from "@/link/types";
import { useCan, useReady } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { type PanelPin, usePrefs } from "@/state/prefs";
import { useApp } from "@/state/store";
import { panelHeadline } from "@/state/widgetData";
import { Button, Dot, EmptyState, HoldMenu, Label, Loading, space as gap, T, Tap, type TextPromptOptions, useTextPrompt, useTheme } from "@/ui";
import { AppGrid } from "./AppGrid";
import { markSpacesRead, openNewPanel, openPanel, openShare, openSpace, setPanelPinned, setPinned, useArranging, useBotSpaces, useSpaceContent, useSpaces } from "./data";
import { spaceIcon } from "./icons";
import { panelPinsHere, rowLine, spaceSections, spaceTitle, withMove } from "./logic";

/** What a pinned space's first panel says, for its tile: "Inbox · 4 need a reply". */
function FirstLine({ space }: { space: SpaceSummary }) {
  const { content } = useSpaceContent(space.id);
  const panel = content?.panels.find((one) => !one.hidden);
  const value = panel && panelHeadline(panel).value;
  if (!panel || !value) return null;
  return (
    <T variant="footnote" color="ink2" numberOfLines={2}>
      <T variant="footnote" weight="600" color="ink2">
        {panel.title}
      </T>
      {" · " + value}
    </T>
  );
}

function newSpace(ask: (options: TextPromptOptions) => void) {
  ask({
    title: "New space",
    confirm: "Create",
    onSubmit: (value) => void attempt(api["spaces.create"]({ name: value.slice(0, 40) })).then((id) => id && openSpace(id)),
  });
}

/** One space: a tap opens it, a hold pins, orders or shares it. `spaces` is the whole list, which is what is ordered. */
function SpaceRow({ space, spaces }: { space: SpaceSummary; spaces: SpaceSummary[] }) {
  const { colors } = useTheme();
  const Icon = spaceIcon(space);
  const up = withMove(spaces, space.id, -1);
  const down = withMove(spaces, space.id, 1);
  const title = spaceTitle(space);
  const pinWord = space.pinned ? "Take off Home" : "Pin to Home";
  const actions = [
    ...(space.changed > 0 ? [{ name: "read", label: "Mark as read" }] : []),
    { name: "pin", label: pinWord },
    ...(up ? [{ name: "up", label: "Move up" }] : []),
    ...(down ? [{ name: "down", label: "Move down" }] : []),
  ];
  const run = (name: string) => {
    if (name === "read") void markSpacesRead([space.id]);
    else if (name === "pin") setPinned(spaces, space.id, !space.pinned);
    else if (name === "up" && up) void attempt(api["link.spaces.arrange"](up));
    else if (name === "down" && down) void attempt(api["link.spaces.arrange"](down));
    else if (name === "share") openShare(space.id);
  };
  return (
    <HoldMenu
      title={title}
      actions={[
        ...(space.changed > 0 ? [{ id: "read", title: "Mark as read", image: "envelope.open" }] : []),
        { id: "pin", title: pinWord, image: space.pinned ? "pin.slash" : "pin" },
        { id: "up", title: "Move up", image: "arrow.up", attributes: { disabled: !up } },
        { id: "down", title: "Move down", image: "arrow.down", attributes: { disabled: !down } },
        ...(space.can === "own" && !space.merged ? [{ id: "share", title: "Share", image: "square.and.arrow.up" }] : []),
      ]}
      onPressAction={({ nativeEvent }) => run(nativeEvent.event)}
    >
      <Tap
        onPress={() => openSpace(space.id)}
        feel="select"
        sink={1}
        hitSlop={0}
        accessibilityLabel={title + ", " + rowLine(space) + (space.changed > 0 ? ", changed" : "")}
        accessibilityHint="Long press for more"
        accessibilityActions={actions}
        onAccessibilityAction={(event) => run(event.nativeEvent.actionName)}
      >
        <View style={{ minHeight: 72, flexDirection: "row", alignItems: "center", gap: gap.md, paddingVertical: gap.md }}>
          <Icon size={24} color={colors.ink} strokeWidth={1.9} />
          <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
            <T variant="headline" numberOfLines={2}>{title}</T>
            <T variant="footnote" color="muted" numberOfLines={2}>{rowLine(space)}</T>
            {space.pinned && <FirstLine space={space} />}
          </View>
          {space.changed > 0 && <Dot size={8} />}
          <ChevronRight size={18} color={colors.faint} strokeWidth={2.2} />
        </View>
      </Tap>
    </HoldMenu>
  );
}


/** One panel pinned to Home, as a row: its title and space, and what it says. A tap opens it; a hold takes it off Home. */
function PinnedPanelRow({ pin, space }: { pin: PanelPin; space: SpaceSummary }) {
  const { content } = useSpaceContent(pin.spaceId);
  const panel = content?.panels.find((one) => one.id === pin.panelId);
  if (!panel) return null;
  const line = ["Panel in " + spaceTitle(space), panelHeadline(panel).value].filter(Boolean).join(" · ");
  const unpin = () => setPanelPinned(pin, false);
  return (
    <HoldMenu title={panel.title} actions={[{ id: "unpin", title: "Take off Home", image: "pin.slash" }]} onPressAction={unpin}>
      <Tap
        onPress={() => openPanel(pin.spaceId, pin.panelId)}
        feel="select"
        sink={1}
        hitSlop={0}
        accessibilityLabel={panel.title + ", " + line}
        accessibilityHint="Long press for more"
        accessibilityActions={[{ name: "unpin", label: "Take off Home" }]}
        onAccessibilityAction={unpin}
      >
        <View style={{ minHeight: 64, justifyContent: "center", paddingVertical: gap.sm }}>
          <T variant="footnote" color="muted" numberOfLines={1}>{panel.title + " · " + spaceTitle(space)}</T>
          <T variant="headline" numberOfLines={1}>{panelHeadline(panel).value ?? "Open"}</T>
        </View>
      </Tap>
    </HoldMenu>
  );
}

const SECTION_TITLES = { Pinned: "On Home", More: "More", "From members": "From members" } as const;

/** The spaces one bot keeps, in the person's order (view=spaces on the bot's page), with their panels pinned to Home. */
export function BotSpaces({ bot }: { bot: Bot }) {
  const synced = useReady();
  const { on, spaces } = useBotSpaces(bot.id);
  const every = useSpaces();
  const { shown } = useArranging(every);
  const mayCreate = useCan("today", "create");
  const mayChat = useCan("agents", "chat");
  const you = useApp((state) => state.parts.meta?.you);
  const saved = usePrefs((prefs) => prefs.homePanels);
  const prompt = useTextPrompt();
  const { colors } = useTheme();
  if (!synced) return <Loading />;
  if (!on) return <Panels botId={bot.id} />;
  const gallery = every.some((space) => space.apps);
  const source = every.find((space) => space.builtin === "today" && space.mine && space.apps);
  const canCreate = mayCreate && (!gallery || (!!source && mayChat));
  const ask = (start?: PanelStart) => source ? openNewPanel(source.id, true, start) : newSpace(prompt.ask);
  const unread = changedSpaces(spaces);
  const read = unread.length > 0 && <Button title="Mark all as read" variant="ghost" style={{ minHeight: 44, alignSelf: "flex-start" }} onPress={() => void markSpacesRead(unread.map((space) => space.id))} />;
  if (gallery) return <>{prompt.node}{read}<AppGrid spaces={spaces} create={canCreate ? ask : undefined} /></>;
  const mine = new Set(spaces.map((space) => space.id));
  const viewer = { owner: you?.kind !== "member", admin: you?.kind === "owner" && you.admin === true };
  const pins = panelPinsHere(saved, spaces);
  const line = { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.line };
  return (
    <>
      {prompt.node}
      {read}
      {!spaces.length && <EmptyState title="No spaces yet" />}
      {spaceSections(shown.filter((space) => mine.has(space.id)), viewer).map((section) => (
        <View key={section.title}>
          <Label>{SECTION_TITLES[section.title]}</Label>
          {section.spaces.map((space) => <View key={space.id} style={line}><SpaceRow space={space} spaces={shown} /></View>)}
        </View>
      ))}
      {pins.length > 0 && (
        <View>
          <Label>Panels on Home</Label>
          {pins.map((pin) => {
            const space = spaces.find((one) => one.id === pin.spaceId);
            return space ? <View key={pin.spaceId + ":" + pin.panelId} style={line}><PinnedPanelRow pin={pin} space={space} /></View> : null;
          })}
        </View>
      )}
      {canCreate && <Button title="New space" icon={Plus} variant="secondary" style={{ alignSelf: "flex-start" }} onPress={() => ask()} />}
    </>
  );
}

/** The old list of every space: a space is on the page of the bot that keeps it. */
export default function Spaces() {
  return <OldLink title="Spaces" link={{ kind: "spaces" }} />;
}
