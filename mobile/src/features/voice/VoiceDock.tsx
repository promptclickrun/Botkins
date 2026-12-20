// The voice dock: a chat's message box, turned into its live voice call. The bot stands on the
// dock's top edge, large; under it two lines (what the bot is doing, then the error, an ask or the live
// caption), then Mute, optional screen sharing in the large dock, Interrupt (the hold strip in push to
// talk) and End. Speaker and Keyboard open from a long press on the dock. The chat above stays as it is
// and shows what is said.
import { Hand, Mic, MicOff, PhoneOff, ScreenShare, ScreenShareOff } from "lucide-react-native";
import { useEffect, useState } from "react";
import { Animated, View } from "react-native";
import { useBot } from "@/state/hooks";
import { useApp } from "@/state/store";
import { BotAvatar, Glass, HoldMenu, IconButton, radius, space, T, Tap, useTheme } from "@/ui";
import { type DockControl, dockControls, dockMenu } from "./dockControls";
import { resolveVoiceTarget } from "./host";
import { attachVoiceDock, endLiveCall, setLiveTyping, useLiveCall } from "./liveCall";
import { phaseLine, secondLine } from "./phase";
import { VoiceAvatarAnchor } from "./VoiceAvatarTransition";
import { useLiveSession } from "./useLiveSession";

/** The bot on the dock, and how far it stands above the dock's top edge. */
const AVATAR = 112;
const HERO_AVATAR = 152;
const RISE = AVATAR / 2;
/** Every control in the dock's row. */
const CONTROL = 44;
const HERO_CONTROL = 52;

const WAVE = [4, 8, 14, 22, 16, 10, 18, 26, 20, 12, 6, 16, 24, 28, 18, 8, 12, 20, 14, 6, 4];
const CALM = WAVE.map((height) => Math.max(4, Math.round(height / 3)));

/**
 * The sound strip. Its color says who has the sound, and its bars rise with how loud that sound is
 * (`level`, moved on the native side: no render per sound). Without a level (Reduce Motion, or a
 * call that reports none) it holds one still shape per state: tall for a voice, low while the
 * microphone waits. With no sound to show it is flat.
 */
function SoundStrip({ shape, color, bars = WAVE.length, level }: { shape: "voice" | "open" | "quiet"; color: string; bars?: number; level?: Animated.Value }) {
  return (
    <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={{ flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 3, height: 28, overflow: "hidden" }}>
      {WAVE.slice(0, bars).map((height, i) =>
        level && shape !== "quiet" ? (
          <Animated.View key={i} style={{ width: 3, height, borderRadius: 2, backgroundColor: color, transform: [{ scaleY: level.interpolate({ inputRange: [0, 1], outputRange: [4 / height, 1], extrapolate: "clamp" }) }] }} />
        ) : (
          <View key={i} style={{ width: 3, borderRadius: 2, backgroundColor: color, height: shape === "voice" ? height : shape === "open" ? CALM[i] : 4 }} />
        ),
      )}
    </View>
  );
}

/**
 * Push to talk: the sound strip, held. VoiceOver can't hold easily, so its activation starts on one
 * double tap and sends on the next.
 */
function HoldStrip({ holding, disabled, level, onDown, onUp }: { holding: boolean; disabled: boolean; level?: Animated.Value; onDown: () => void; onUp: () => void }) {
  const { colors } = useTheme();
  const ink = holding ? colors.onAccent : colors.ink;
  return (
    <Tap
      feel="none"
      sink={0.97}
      disabled={disabled}
      onPressIn={onDown}
      onPressOut={onUp}
      testID="voice-hold"
      accessibilityLabel={holding ? "Send" : "Hold to talk"}
      accessibilityHint="Hold while you talk, and let go to send. With VoiceOver, double tap to start and double tap again to send."
      accessibilityState={{ selected: holding, disabled }}
      accessibilityActions={[{ name: "activate" }]}
      onAccessibilityAction={(event) => {
        if (event.nativeEvent.actionName !== "activate") return;
        if (holding) onUp();
        else onDown();
      }}
      style={{ height: 56, borderRadius: 28, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: space.sm, paddingHorizontal: space.md, backgroundColor: holding ? colors.accent : colors.sunken, borderWidth: 4, borderColor: holding ? colors.accentSoft : "transparent" }}
    >
      <SoundStrip shape={holding ? "voice" : "quiet"} color={ink} bars={7} level={level} />
      <T variant="subhead" weight="600" color={ink} numberOfLines={1} style={{ flexShrink: 1 }}>
        {holding ? "Let go to send" : "Hold to talk"}
      </T>
    </Tap>
  );
}

/** Line 1 and line 2 of the dock, from the shared phase rules: what the bot is doing, then the error, an ask or the live caption. */
function dockLines(call: ReturnType<typeof useLiveSession>, name: string) {
  const first = phaseLine(call.phase, name);
  const second = secondLine({ phase: call.phase, bot: name, error: call.blocked, asking: call.asking, captions: call.captions });
  return { first, second };
}

/** One control of the row, by its slot. The row never changes shape: a slot left empty keeps its place. */
function Control({ control, call, name, size, soft }: { control: DockControl; call: ReturnType<typeof useLiveSession>; name: string; size: number; soft: boolean }) {
  const { colors } = useTheme();
  const variant = soft ? "soft" : undefined;
  switch (control) {
    case "mute":
      return (
        <IconButton
          icon={call.muted ? MicOff : Mic}
          variant={variant}
          size={size}
          testID="voice-mute"
          label={call.muted ? "Unmute microphone" : "Mute microphone"}
          accessibilityState={{ selected: call.muted }}
          onPress={call.toggleMute}
          style={call.muted ? { backgroundColor: colors.ink } : undefined}
          color={call.muted ? colors.surface : undefined}
        />
      );
    case "interrupt":
      return <IconButton icon={Hand} variant={variant} size={size} testID="voice-interrupt-button" label={"Interrupt " + name} onPress={call.interrupt} />;
    case "hold":
      return <HoldStrip holding={call.holding} disabled={!call.live} level={call.level} onDown={call.talkDown} onUp={call.talkUp} />;
    case "end":
    case "close":
      return <IconButton icon={PhoneOff} size={size} testID="voice-end" color={colors.danger} label={control === "close" ? "Close" : "End live voice"} onPress={endLiveCall} style={{ backgroundColor: colors.dangerSoft }} />;
  }
}

type ScreenAction = { sharing: boolean; onPress: () => void };

function Dock({ callId, chatId, botId, computer, typing, hero, visible, screenAction }: { callId: number; chatId: string; botId: string; computer?: string; typing: boolean; hero?: boolean; visible: boolean; screenAction?: ScreenAction }) {
  const { colors } = useTheme();
  const bot = useBot(botId);
  const call = useLiveSession({ callId, chatId, botId, computer, typing, visible });
  const name = bot?.name ?? "Your bot";
  const speaking = call.phase === "speaking";
  // Hands-free, a tap on the bot also stops it while it talks or while a tool is running.
  const interruptible = call.live && !call.push && (speaking || call.phase === "thinking");
  const { first, second } = dockLines(call, name);
  const controls = dockControls({ failed: call.failed, push: call.push, speaking });
  const menu = dockMenu({ failed: call.failed, speaker: call.speaker });
  const onMenu = (id: string) => {
    if (id === "keyboard") setLiveTyping(true);
    else if (id === "speaker" && call.live) call.toggleSpeaker();
  };
  // VoiceOver and TalkBack reach the long-press menu's choices as actions on the dock.
  const a11yActions = menu.map((item) => ({ name: item.id, label: item.title }));
  const onA11yAction = (event: { nativeEvent: { actionName: string } }) => onMenu(event.nativeEvent.actionName);

  // The message box is back: the call goes on, as one quiet row above the box that opens the dock again.
  if (typing)
    return (
      <Tap onPress={() => setLiveTyping(false)} testID="voice-dock-row" accessibilityLabel={"Live voice with " + name + ". " + first + (second ? ". " + second : "") + ". Show the call"} style={{ flexDirection: "row", alignItems: "center", gap: space.md, minHeight: 44, paddingHorizontal: space.md, paddingVertical: space.sm, borderRadius: radius.lg, backgroundColor: colors.surface }}>
        <BotAvatar bot={bot} size={28} state={call.avatar} animated={visible} />
        <View style={{ flex: 1 }}>
          <T variant="subhead" color="ink" numberOfLines={1}>
            {first}
          </T>
          {!!second && (
            <T variant="footnote" color={call.blocked ? "danger" : "muted"} numberOfLines={1}>
              {second}
            </T>
          )}
        </View>
        <SoundStrip shape={speaking ? "voice" : call.live && !call.muted ? "open" : "quiet"} color={speaking ? colors.accent : call.live && !call.muted ? colors.success : colors.lineStrong} bars={7} level={call.level} />
      </Tap>
    );

  // Live voice is the agent you're with: its face moves.
  const faceSize = hero ? HERO_AVATAR : AVATAR;
  const face = <BotAvatar bot={bot} size={faceSize} state={call.avatar} animated={visible} />;
  const open = call.live && !call.muted && call.phase === "listening";
  const heroFace = <VoiceAvatarAnchor place="dock" size={faceSize}>{face}</VoiceAvatarAnchor>;
  const lines = (
    <View style={{ alignItems: "center", gap: 2, paddingHorizontal: space.md }} accessibilityLiveRegion="polite">
      <T variant="subhead" weight="600" color="ink" center numberOfLines={1} testID="voice-line-1">
        {first}
      </T>
      <T variant="footnote" color={call.blocked ? "danger" : "muted"} center numberOfLines={2} testID="voice-line-2" style={{ minHeight: 18 }}>
        {second}
      </T>
    </View>
  );
  const strip = !call.failed && !call.push && <SoundStrip shape={speaking ? "voice" : open ? "open" : "quiet"} color={speaking ? colors.accent : open ? colors.success : colors.lineStrong} bars={hero ? 11 : WAVE.length} level={call.level} />;
  const update = !call.savesTurns && !call.failed && (
    <T variant="footnote" color="muted" center>
      Update the app on your computer to save the whole call in this chat.
    </T>
  );
  const size = hero ? HERO_CONTROL : CONTROL;
  const row = controls.map((control) =>
    control === "hold" ? (
      <View key={control} style={{ flex: 1 }}>
        <Control control={control} call={call} name={name} size={size} soft={!hero} />
      </View>
    ) : (
      <Control key={control} control={control} call={call} name={name} size={size} soft={!hero} />
    ),
  );

  if (hero) {
    const share = call.live && !call.failed && screenAction;
    return (
      <View testID="voice-dock-hero" accessibilityActions={a11yActions} onAccessibilityAction={onA11yAction} style={{ alignItems: "center", gap: space.md, paddingTop: space.xs, paddingBottom: space.xs }}>
        {/* Wrap only the region above the buttons so HoldMenu's long-press never steals HoldStrip in push-to-talk. */}
        <HoldMenu title={name} actions={menu} onPressAction={({ nativeEvent }) => onMenu(nativeEvent.event)} style={{ alignSelf: "stretch" }}>
          <View style={{ alignItems: "center", gap: space.md }}>
            {interruptible ? (
              <Tap onPress={call.interrupt} feel="none" sink={0.96} testID="voice-interrupt" accessibilityLabel={"Interrupt " + name}>
                {heroFace}
              </Tap>
            ) : (
              heroFace
            )}
            <View style={{ alignItems: "center", gap: space.xs }}>
              {lines}
              {strip}
              {update}
            </View>
          </View>
        </HoldMenu>
        <View testID="voice-controls" style={{ alignSelf: call.push ? "stretch" : "center", marginHorizontal: call.push && !share ? space.md : 0 }}>
          <Glass style={{ flexDirection: "row", alignItems: "center", gap: share && call.push ? space.xs : space.sm, padding: space.xs, borderRadius: radius.pill, overflow: "hidden" }}>
            {row[0]}
            {!!share && <IconButton
              testID="voice-share-screen" size={CONTROL}
              icon={share.sharing ? ScreenShareOff : ScreenShare}
              label={share.sharing ? "Stop sharing screen" : "Share screen"}
              accessibilityState={{ selected: share.sharing }}
              color={share.sharing ? colors.accent : undefined}
              onPress={share.onPress}
            />}
            {row.slice(1)}
          </Glass>
        </View>
      </View>
    );
  }
  return (
    // The room above the dock is the bot's: the chat ends over its head.
    <View testID="voice-dock" accessibilityActions={a11yActions} onAccessibilityAction={onA11yAction} style={{ paddingTop: RISE + space.xs }}>
      <View style={{ backgroundColor: colors.surface, borderRadius: 32, borderWidth: 1, borderColor: colors.line, paddingTop: RISE + space.xs, paddingHorizontal: space.sm, paddingBottom: space.sm, alignItems: "center", gap: space.sm }}>
        {/* Wrap only the region above the buttons so HoldMenu's long-press never steals HoldStrip in push-to-talk. */}
        <HoldMenu title={name} actions={menu} onPressAction={({ nativeEvent }) => onMenu(nativeEvent.event)} style={{ alignSelf: "stretch" }}>
          <View style={{ alignItems: "center", gap: space.sm }}>
            {lines}
            {strip}
            {update}
          </View>
        </HoldMenu>
        <View testID="voice-controls" style={{ alignSelf: "stretch", flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm }}>
          {row}
        </View>
      </View>
      {/* Beside the dock, not inside it, so a touch on the part above the dock's edge still lands. */}
      <View pointerEvents="box-none" style={{ position: "absolute", top: 0, left: 0, right: 0, alignItems: "center" }}>
        {interruptible ? (
          <Tap onPress={call.interrupt} feel="none" sink={0.96} testID="voice-interrupt" accessibilityLabel={"Interrupt " + name}>
            {face}
          </Tap>
        ) : (
          face
        )}
      </View>
    </View>
  );
}

/**
 * Draws a chat's live voice call, when it has one. It takes the message box's place (the chat's
 * screen leaves the box out while `typing` is off), and the call ends when this goes away.
 */
export function VoiceDock({ chatId, hero, active = true, visible = true, screenAction }: { chatId: string; hero?: boolean; active?: boolean; visible?: boolean; screenAction?: ScreenAction }) {
  // Main Chat can stay mounted underneath Inbox. Only a focused route can join a call.
  // A sheet or temporary blur must not disconnect a call that already started here.
  const current = useLiveCall((state) => state.call?.chatId === chatId ? state.call : null);
  const [joined, setJoined] = useState<number>();
  const call = active || current?.id === joined ? current : null;
  const primary = useApp((state) => state.pairing?.serverId);
  const unified = useApp((state) => state.unified);
  const computer = call
    ? (resolveVoiceTarget({ chatId, botId: call.botId }, primary ?? null, { unified: unified === true }) ?? undefined)
    : primary;
  useEffect(() => {
    // A call belongs to the chat on screen: one left over from another chat is dropped.
    if (!active) return;
    const previous = useLiveCall.getState().call;
    if (previous && previous.chatId !== chatId) endLiveCall();
  }, [chatId, active]);
  const callId = call?.id;
  useEffect(() => {
    if (callId == null) return;
    setJoined(callId);
    return attachVoiceDock(callId);
  }, [callId]);
  if (!call) return null;
  // A new call, another bot or another computer starts from nothing.
  return <Dock key={JSON.stringify([computer, call.id])} callId={call.id} chatId={chatId} botId={call.botId} computer={computer} typing={call.typing} hero={hero} visible={active && visible} screenAction={active ? screenAction : undefined} />;
}
