// The bar above the message box while the person talks with a bot by turns (talk.ts). Its two lines are
// the ones every voice surface shows (phase.ts): what the bot is doing, then the error, an ask or the
// words heard. While a reply is read, a tap stops the reading and listens again.
import { AudioLines, Ear, Loader, Volume2 } from "lucide-react-native";
import { View } from "react-native";
import { useBot } from "@/state/hooks";
import { useApp } from "@/state/store";
import { radius, space, T, Tap, useTheme } from "@/ui";
import { phaseLine, secondLine, talkPhase, type VoiceCaption } from "./phase";
import { clearTalkProblem, skipToListening, useTalk } from "./talk";

const ICONS = { starting: Loader, listening: Ear, sending: Loader, thinking: Loader, speaking: Volume2, offline: AudioLines } as const;

export function TalkBar({ chatId, botId }: { chatId: string; botId?: string }) {
  const { colors } = useTheme();
  const talk = useTalk();
  const bot = useBot(botId);
  const asking = useApp((state) => !!state.parts.live?.requests.some((request) => request.chatId === chatId));
  if (talk.chatId !== chatId || (talk.phase === "off" && !talk.problem)) return null;
  const phase = talkPhase(talk.phase);
  const name = bot?.name ?? "Your bot";
  const Icon = ICONS[phase];
  const speaking = phase === "speaking";
  // While listening the ring grows with the voice.
  const ring = phase === "listening" ? 1 + Math.min(1, talk.level) * 0.5 : 1;
  const captions: VoiceCaption[] = talk.heard ? [{ role: "user", text: talk.heard }] : [];
  const first = phaseLine(phase, name);
  const second = secondLine({ phase, bot: name, error: talk.problem, asking, captions });
  const style = { flexDirection: "row", alignItems: "center", gap: space.md, minHeight: 44, paddingHorizontal: space.md, paddingVertical: space.sm, borderRadius: radius.lg, backgroundColor: colors.surface } as const;
  const inside = (
    <>
      <View style={{ width: 28, height: 28, alignItems: "center", justifyContent: "center" }}>
        <View style={{ position: "absolute", width: 28, height: 28, borderRadius: 14, backgroundColor: colors.sunken, transform: [{ scale: ring }] }} />
        <Icon size={15} color={colors.ink} strokeWidth={2.2} />
      </View>
      <View style={{ flex: 1 }}>
        <T variant="subhead" color="ink" numberOfLines={1} testID="talk-line-1">
          {first}
        </T>
        {!!second && (
          <T variant="footnote" color={talk.problem ? "danger" : "muted"} numberOfLines={2} testID="talk-line-2">
            {second}
          </T>
        )}
      </View>
    </>
  );
  const label = first + (second ? ". " + second : "");
  // A failure stays until it is tapped away (or the next talk starts).
  if (talk.phase === "off")
    return (
      <Tap onPress={clearTalkProblem} accessibilityLabel={label + ". Dismiss"} accessibilityLiveRegion="polite" style={style}>
        {inside}
      </Tap>
    );
  // Only while a reply is read is there something to tap: it stops the reading and listens again.
  if (!speaking)
    return (
      <View style={style} accessibilityLabel={label} accessibilityLiveRegion="polite">
        {inside}
      </View>
    );
  return (
    <Tap onPress={skipToListening} accessibilityLabel={label + ". Stop reading and talk"} style={style}>
      {inside}
    </Tap>
  );
}
