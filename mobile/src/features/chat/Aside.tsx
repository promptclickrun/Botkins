// A progress update in the activity list. In the chat, the newest one reads as a reply while the bot
// works (TurnText in LiveTurn.tsx), then folds with the work.
import { View } from "react-native";
import { InlineMedia, MediaCarousel } from "@/features/artifacts/ArtifactBits";
import { useMessageLinks } from "@/features/artifacts/data";
import { groupGalleryParts, visualMediaFromParts } from "@/features/artifacts/logic";
import { useChatPrefs } from "@/state/chatPrefs";
import { Markdown, space, useTheme } from "@/ui";

/** Everything the bot said, with its attachments where it wrote them. */
export function UpdateBody({ text, chatId, size = "body" }: { text: string; chatId?: string; size?: "body" | "small" }) {
  const { colors } = useTheme();
  const markdown = useChatPrefs((prefs) => prefs.markdown);
  const links = useMessageLinks(chatId ?? "", text, !!chatId);
  const format = { size, plain: !markdown, color: colors.ink2, paths: links.paths, foldCode: false };
  if (!links.parts) return <Markdown text={text} {...format} />;
  const allVisual = visualMediaFromParts(links.parts);
  return (
    <View style={{ gap: space.md }}>
      {groupGalleryParts(links.parts).map((part, at) =>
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
