// A progress update reads like the reply. A thought is quieter and sits beside the bot’s face.
// The active canvas uses Open. An expanded completed fold can also disclose Folded activity.
// While the bot is thinking with no step running, "Coding" is the turn's live line and shimmers
// (`shimmer`, T3 Code's "Thinking" row, the owner's pick 2026-11-23); a live thought then hangs
// beside the word instead of flowing under it, so the word is one line the band can cross.
import { useEffect, useState } from "react";
import { View } from "react-native";
import Svg, { Circle, Path } from "react-native-svg";
import { InlineMedia, MediaCarousel } from "@/features/artifacts/ArtifactBits";
import { useMessageLinks } from "@/features/artifacts/data";
import { groupGalleryParts, visualMediaFromParts } from "@/features/artifacts/logic";
import type { Bot } from "@/link/types";
import type { AvatarState } from "@/state/hooks";
import { useChatPrefs } from "@/state/chatPrefs";
import { BotAvatar, Markdown, space, T, Tap, tint, useTheme } from "@/ui";
import { Shimmer } from "@/ui/Shimmer";
import { useMotion } from "@/ui/useMotion";
import { useElapsedClock } from "./useElapsedClock";
import { FACE } from "./WorkRows";

/** About three lines of a folded thought: its end, where the bot is now. */
const TAIL = 150;

const tailOf = (text: string) => (text.length > TAIL ? "…" + text.slice(-TAIL).trimStart() : text);

/** Stepped 45-degree open arc for the newest active interim update. Shares the 1s elapsed clock
 * so it creates zero timers and freezes cleanly when Animations are off or Reduce Motion is on. */
function InterimArc({ color }: { color: string }) {
  const canMove = useMotion(true);
  const tick = useElapsedClock(canMove);
  const deg = canMove ? (Math.floor(tick / 1000) % 8) * 45 : 0;
  return (
    <View style={{ width: 14, height: 14, transform: [{ rotate: `${deg}deg` }] }}>
      <Svg width={14} height={14} viewBox="0 0 16 16" fill="none">
        <Circle cx={8} cy={8} r={5.5} stroke={color} strokeOpacity={0.22} strokeWidth={1.8} />
        <Path d="M8 2.5A5.5 5.5 0 0 1 13.5 8" stroke={color} strokeWidth={1.8} strokeLinecap="round" />
      </Svg>
    </View>
  );
}

/** Both the transcript and the activity list show everything the assistant said.
 * When `canvas` is true (active chat canvas), renders in faded ink with a leading mark:
 * older updates sit in italics with a subtle dot; the newest active update stays upright with a stepped arc. */
export function UpdateBody({
  text,
  chatId,
  size = "body",
  canvas = false,
  active = false,
}: {
  text: string;
  chatId?: string;
  size?: "body" | "small";
  /** True on the chat canvas so interim updates get the faded ink + gutter mark treatment. */
  canvas?: boolean;
  /** True only for the newest interim update while the turn is still working. */
  active?: boolean;
}) {
  const { colors, type } = useTheme();
  const markdown = useChatPrefs((prefs) => prefs.markdown);
  const links = useMessageLinks(chatId ?? "", text, !!chatId);
  const color = canvas ? tint(colors.ink, active ? 0.72 : 0.5) : colors.ink2;
  const italic = canvas && !active;
  const format = { size, plain: !markdown, color, italic, paths: links.paths, foldCode: false };
  const body = !links.parts ? (
    <Markdown text={text} {...format} />
  ) : (
    (() => {
      const display = groupGalleryParts(links.parts);
      const allVisual = visualMediaFromParts(links.parts);
      return (
        <View style={{ gap: space.md }}>
          {display.map((part, at) =>
            part.kind === "text" ? (
              <Markdown key={at} text={part.text} {...format} />
            ) : part.kind === "gallery" ? (
              <MediaCarousel key={`g:${at}:${part.items[0]?.id ?? at}`} items={part.items} allItems={allVisual} />
            ) : (
              <InlineMedia key={part.artifact.id} artifact={part.artifact} gallery={allVisual} />
            ),
          )}
        </View>
      );
    })()
  );
  if (!canvas) return body;
  const lineHeight = size === "small" ? type.subhead.lineHeight : type.callout.lineHeight;
  return (
    <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 10 }}>
      <View
        accessible={false}
        importantForAccessibility="no-hide-descendants"
        style={{ width: 18, height: lineHeight, alignItems: "center", justifyContent: "center" }}
      >
        {active ? (
          <InterimArc color={tint(colors.ink, 0.76)} />
        ) : (
          <View style={{ width: 5, height: 5, borderRadius: 2.5, backgroundColor: tint(colors.ink, 0.32) }} />
        )}
      </View>
      <View style={{ flex: 1, minWidth: 0 }}>{body}</View>
    </View>
  );
}

type ThoughtProps = {
  text: string;
  /** Still being thought. */
  live?: boolean;
  /** The bot whose face leads a thought (the one speaking, in a group chat). */
  bot?: Bot;
  /** The face's pose, held still. */
  state?: AvatarState;
  /** In ink beside the face: what the bot is doing ("Coding"). Left out: "Thinking" or "Thought". */
  label?: string;
  /** With `live`: the bot is on this now, with no step running, so what it is doing shimmers. */
  shimmer?: boolean;
};

export function Aside(props: ({ kind: "thinking" } & ThoughtProps) | { kind: "update"; text: string; chatId?: string; canvas?: boolean; active?: boolean }) {
  return props.kind === "update" ? <UpdateBody chatId={props.chatId} text={props.text} canvas={props.canvas} active={props.active} /> : <Thought {...props} />;
}

function Thought({ text, live, bot, state, label, shimmer = false }: ThoughtProps) {
  const mode = useChatPrefs((prefs) => prefs.thinking);
  const [open, setOpen] = useState(mode === "show");
  useEffect(() => setOpen(mode === "show"), [mode]);
  const toggle = () => setOpen(!open);
  const head = (label ?? (live ? "Thinking" : "Thought")).replace(/…$/, "");
  return (
    <Tap
      onPress={toggle}
      feel="select"
      sink={0.99}
      accessibilityLabel={head + ". " + text}
      accessibilityHint={open ? "Shows less" : "Shows all of it"}
      accessibilityState={{ expanded: open }}
      style={{ flexDirection: "row", alignItems: "flex-start", gap: 8 }}
    >
      <View style={{ paddingTop: 1 }}>
        <BotAvatar bot={bot} size={FACE} state={state ?? (live ? "thinking" : "idle")} animated={false} />
      </View>
      {live ? (
        <View style={{ flex: 1, flexDirection: "row", alignItems: "flex-start" }}>
          <Shimmer
            on={shimmer}
            lit={
              <T variant="subhead" weight="600" color="ink" numberOfLines={1}>
                {head}
              </T>
            }
          >
            <T variant="subhead" weight="600" color={shimmer ? "muted" : "ink"} numberOfLines={1}>
              {head}
            </T>
          </Shimmer>
          {!!text && (
            <T variant="subhead" color="muted" numberOfLines={open ? undefined : 3} style={{ flex: 1 }}>
              {" · " + (open ? text : tailOf(text))}
            </T>
          )}
        </View>
      ) : (
        <T variant="subhead" color="muted" numberOfLines={open ? undefined : 3} style={{ flex: 1 }}>
          <T variant="subhead" weight="600" color="ink">
            {head}
          </T>
          {text ? " · " + (open ? text : tailOf(text)) : ""}
        </T>
      )}
    </Tap>
  );
}
