// A progress update reads like the reply. A thought is quieter and sits beside the bot’s face.
// The active canvas uses Open. An expanded completed fold can also disclose Folded activity.
// While the bot is thinking with no step running, "Coding" is the turn's live line and shimmers
// (`shimmer`, T3 Code's "Thinking" row, the owner's pick 2026-11-23); a live thought then hangs
// beside the word instead of flowing under it, so the word is one line the band can cross.
import { useEffect, useState } from "react";
import { View } from "react-native";
import { InlineMedia, MediaCarousel } from "@/features/artifacts/ArtifactBits";
import { useMessageLinks } from "@/features/artifacts/data";
import { groupGalleryParts, visualMediaFromParts } from "@/features/artifacts/logic";
import type { Bot } from "@/link/types";
import type { AvatarState } from "@/state/hooks";
import { useChatPrefs } from "@/state/chatPrefs";
import { BotAvatar, Markdown, space, T, Tap, useTheme } from "@/ui";
import { Shimmer } from "@/ui/Shimmer";
import { FACE } from "./WorkRows";

/** About three lines of a folded thought: its end, where the bot is now. */
const TAIL = 150;

const tailOf = (text: string) => (text.length > TAIL ? "…" + text.slice(-TAIL).trimStart() : text);

/** Both the transcript and the activity list show everything the assistant said. */
export function UpdateBody({ text, chatId, size = "body" }: { text: string; chatId?: string; size?: "body" | "small" }) {
  const { colors } = useTheme();
  const markdown = useChatPrefs((prefs) => prefs.markdown);
  const links = useMessageLinks(chatId ?? "", text, !!chatId);
  const format = { size, plain: !markdown, color: colors.ink2, paths: links.paths, foldCode: false };
  if (!links.parts) return <Markdown text={text} {...format} />;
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

export function Aside(props: ({ kind: "thinking" } & ThoughtProps) | { kind: "update"; text: string; chatId?: string }) {
  return props.kind === "update" ? <UpdateBody chatId={props.chatId} text={props.text} /> : <Thought {...props} />;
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
