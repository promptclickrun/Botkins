import { ChevronDown, ChevronRight } from "lucide-react-native";
import { StyleSheet, View } from "react-native";
import type { useMessageLinks } from "@/features/artifacts/data";
import { messageParts } from "@/features/artifacts/logic";
import { clockTime } from "@/state/time";
import { Markdown, radius, space, T, Tap, useTheme } from "@/ui";
import type { TaskChatCard } from "../../../../desktop/src/shared/taskChatCard";
import { useFeedLook } from "./feedLook";
import { type FoldHold, useAnchoredFold } from "./FoldRow";
import { detectPaths } from "./paths";

type ContentProps = { id: string; links: ReturnType<typeof useMessageLinks>; hold?: FoldHold };

function TaskText({ id, text, links }: ContentProps & { text: string }) {
  const { markdown, highlight, wrapCode } = useFeedLook();
  // The message row already draws resolved attachments, even when this section is closed.
  if (links.media.length && text.includes("MEDIA:")) {
    const known = Object.fromEntries(links.media.map(item => [item.path, item]));
    text = messageParts(text, detectPaths(text), known).flatMap(part => part.kind === "text" ? [part.text] : []).join("\n\n");
  }
  return text ? <Markdown text={text} plain={!markdown} paths={links.paths} highlight={highlight} wrapCode={wrapCode} cacheKey={id} /> : null;
}

function TaskSection({ id, section, links, hold }: ContentProps & { section: TaskChatCard["sections"][number] }) {
  const { colors, control } = useTheme();
  const { open, line, whole, toggle } = useAnchoredFold(id, !!section.open, hold);
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <View ref={whole} collapsable={false} style={{ borderTopWidth: StyleSheet.hairlineWidth, borderColor: colors.line }}>
      <View ref={line} collapsable={false}>
        <Tap
          onPress={toggle}
          feel="select"
          sink={1}
          hitSlop={0}
          accessibilityRole="button"
          accessibilityLabel={section.title}
          accessibilityState={{ expanded: open }}
          style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: Math.max(44, control.button.md), paddingVertical: space.sm }}
        >
          <Chevron size={15} color={colors.muted} strokeWidth={2.2} />
          <T variant="subhead" weight="600" style={{ flex: 1 }}>{section.title}</T>
        </Tap>
      </View>
      {open && (
        <View style={{ paddingBottom: space.md }}>
          <TaskText id={id} text={section.text} links={links} />
        </View>
      )}
    </View>
  );
}

export function TaskMessageCard({ id, card, recipient, time, links, hold }: ContentProps & { card: TaskChatCard; recipient?: string; time?: number }) {
  const { colors } = useTheme();
  const people = recipient && recipient !== card.sender ? (card.sender ? `${card.sender} → ${recipient}` : `To ${recipient}`) : card.sender;
  const meta = [people, time && clockTime(time)].filter(Boolean).join(" · ");
  return (
    <View style={{ backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.line, borderRadius: radius.lg, borderCurve: "continuous", padding: space.lg, paddingBottom: card.sections.length ? space.xs : space.lg }}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "space-between", alignItems: "baseline", columnGap: space.sm, rowGap: space.xs }}>
        <T variant="subhead" weight="700" color={card.warning ? "warning" : "muted"}>{card.label}</T>
        {!!meta && (
          <T variant="footnote" color="muted" accessibilityLabel={meta.replace(" → ", " to ")} style={{ flexShrink: 1, fontVariant: ["tabular-nums"] }}>
            {meta}
          </T>
        )}
      </View>
      <T variant="title3" accessibilityRole="header" style={{ marginTop: space.sm }}>{card.title}</T>
      {!!card.stage && <T variant="footnote" color="muted" style={{ marginTop: space.xs }}>{card.stage}</T>}
      {!!card.body && (
        <View style={{ marginTop: space.sm }}>
          <TaskText id={id + ":task"} text={card.body} links={links} />
        </View>
      )}
      {card.sections.length > 0 && (
        <View style={{ marginTop: space.sm }}>
          {card.sections.map((section, index) => (
            <TaskSection key={index} id={id + ":task:" + index} section={section} links={links} hold={hold} />
          ))}
        </View>
      )}
    </View>
  );
}
