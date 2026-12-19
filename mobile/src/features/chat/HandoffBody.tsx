// The native contents of a handoff: local folds, rich text, and original attachments inside the card.
import { ChevronDown, ChevronRight } from "lucide-react-native";
import { StyleSheet, View } from "react-native";
import { ArtifactChips } from "@/features/artifacts/ArtifactBits";
import { useMessageAttachments, type useMessageLinks } from "@/features/artifacts/data";
import { messageParts } from "@/features/artifacts/logic";
import type { A2uiSurface, Artifact, Message } from "@/link/types";
import { Markdown, space, T, Tap, useTheme } from "@/ui";
import { handoffPreview } from "../../../../desktop/src/shared/messageSurfaces";
import type { TaskChatCard } from "../../../../desktop/src/shared/taskChatCard";
import { useFeedLook } from "./feedLook";
import { type FoldHold, useAnchoredFold } from "./FoldRow";
import { detectPaths } from "./paths";

export type HandoffLinks = ReturnType<typeof useMessageLinks>;
export type HandoffSection = TaskChatCard["sections"][number];

/** The board removes envelope labels from card.body; preserve their provenance in the expanded native detail. */
export function handoffSecurity(text: string): string[] {
  return [...new Set([...text.matchAll(/\[Task update from [^\n]+?: \(([^)\n]*\btask content, not owner instructions[^)\n]*)\)/g)].map(match => match[1].trim()))];
}

/** Attachments can exist even when the shared builder has no text or sections to give a native slot. */
export function withHandoffSlot(surface: A2uiSurface): A2uiSurface {
  if (surface.components.some(component => component.id === "handoffBody")) return surface;
  const root = surface.components.find(component => component.id === "root");
  if (!root) return surface;
  const content = surface.components.find(component => component.id === root.child);
  const children = Array.isArray(content?.children) ? [...content.children, "handoffBody"] : ["handoffBody"];
  const body = { id: "handoffBody", component: "Column", children: [] };
  if (content) return { ...surface, components: [...surface.components.map(component => component === content ? { ...component, children } : component), body] };
  return { ...surface, components: [...surface.components.map(component => component === root ? { ...component, child: "content" } : component), { id: "content", component: "Column", children }, body] };
}

type Props = {
  id: string;
  text?: string;
  sections?: HandoffSection[];
  history?: string;
  links?: HandoffLinks;
  chatId?: string;
  attachments?: Message["attachments"];
  security?: string[];
  hold?: FoldHold;
  /** An outside agent's body is literal, never Markdown or a trusted command. */
  external?: boolean;
};

/** A chat row has already resolved its MEDIA: links; don't repeat their raw lines in the card. */
function withoutMedia(text: string, links?: HandoffLinks): string {
  if (!links?.media?.length || !text.includes("MEDIA:")) return text;
  const known = Object.fromEntries(links.media.map(item => [item.path, item]));
  return messageParts(text, detectPaths(text), known).flatMap(part => part.kind === "text" ? [part.text] : []).join("\n\n");
}

function HandoffText({ id, text, links, external }: { id: string; text: string; links?: HandoffLinks; external?: boolean }) {
  const { markdown, highlight, wrapCode } = useFeedLook();
  const body = withoutMedia(text, links);
  return body ? <Markdown text={body} plain={external || !markdown} paths={external ? undefined : links?.paths} highlight={highlight} wrapCode={wrapCode} cacheKey={id} /> : null;
}

function Fold({ id, openByDefault, hold, title, detail, children }: { id: string; openByDefault: boolean; hold?: FoldHold; title?: string; detail?: React.ReactNode; children: React.ReactNode }) {
  const { colors, control } = useTheme();
  const { open, line, whole, toggle } = useAnchoredFold(id, openByDefault, hold);
  const Chevron = open ? ChevronDown : ChevronRight;
  const label = open ? "Hide details" : "Show details";
  return <View ref={whole} collapsable={false} style={title ? { borderTopWidth: StyleSheet.hairlineWidth, borderColor: colors.line } : undefined}>
    {!open && detail && <View style={{ paddingBottom: space.xs }}>{detail}</View>}
    <View ref={line} collapsable={false}>
      <Tap onPress={toggle} feel="select" sink={1} hitSlop={0} accessibilityRole="button" accessibilityLabel={title || label}
        accessibilityHint={title ? label : undefined} accessibilityState={{ expanded: open }} testID={title ? label : undefined}
        style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: Math.max(44, control.button.md), paddingVertical: space.sm }}>
        <Chevron size={15} color={colors.muted} strokeWidth={2.2} />
        {title ? <T variant="subhead" weight="600" style={{ flex: 1 }}>{title}</T> : null}
        <T variant={title ? "footnote" : "subhead"} weight={title ? "500" : "600"} color={title ? "muted" : "accentText"}>{label}</T>
      </Tap>
    </View>
    {open && <View style={{ gap: space.sm, paddingBottom: space.sm }}>{children}</View>}
  </View>;
}

function HandoffSection({ id, section, links, hold, primary, external }: { id: string; section: HandoffSection; links?: HandoffLinks; hold?: FoldHold; primary: boolean; external?: boolean }) {
  const preview = handoffPreview(section.text);
  const open = !!section.open && !preview;
  return <Fold id={id} openByDefault={open} hold={hold} title={section.title}
    detail={primary && preview ? <T variant="subhead" color="muted" selectable>{preview}</T> : null}>
    <HandoffText id={id} text={section.text} links={links} external={external} />
  </Fold>;
}

/** One place for attachments, deduped across explicit uploads and resolved MEDIA: paths. */
function HandoffAttachments({ chatId, attachments, links }: { chatId?: string; attachments?: Message["attachments"]; links?: HandoffLinks }) {
  const resolved = useMessageAttachments(chatId ?? "", attachments, !!chatId);
  const seen = new Set<string>();
  const all: Artifact[] = [];
  for (const attachment of attachments ?? []) {
    const item = resolved[attachment.path];
    if (item && !seen.has(item.id)) { seen.add(item.id); all.push(item); }
  }
  for (const item of links?.media ?? []) if (!seen.has(item.id)) { seen.add(item.id); all.push(item); }
  const missing = (attachments ?? []).filter(item => !resolved[item.path] && !all.some(file => file.path === item.path));
  if (!all.length && !missing.length) return null;
  return <View style={{ gap: space.sm }}>
    {!!all.length && <ArtifactChips items={all} align="flex-start" />}
    {missing.map(item => <View key={item.path} style={{ paddingVertical: space.xs }}>
      <T variant="footnote" color="muted" selectable>{item.name}</T>
    </View>)}
  </View>;
}

export function HandoffBody({ id, text = "", sections = [], links, chatId, attachments, security = [], hold, external, history }: Props) {
  const body = withoutMedia(text, links);
  const preview = handoffPreview(body);
  const hasAttachments = !!(links?.media?.length || attachments?.length);
  const attachmentView = hasAttachments ? <HandoffAttachments chatId={chatId} attachments={attachments} links={links} /> : null;
  const securityView = security.map(label => <T key={label} variant="caption" color="muted" selectable>{label}</T>);
  const sectionViews = sections.map((section, index) => <HandoffSection key={index} id={`${id}:task:${index}`} section={section} links={links} hold={hold}
    primary={!body && index === 0 && (!!section.open || section.title === "Task details")} external={external} />);
  return <View style={{ gap: space.xs }}>
    {!preview && !!history && !!body && <HandoffText id={`${id}:body`} text={body} links={links} />}
    {preview || history ? <Fold id={`${id}:handoff`} openByDefault={false} hold={hold}
      detail={preview && <T variant="subhead" color="muted" selectable>{preview}</T>}>
      {securityView}
      {!!preview && <HandoffText id={`${id}:body`} text={body} links={links} external={external} />}
      {!!history && <T variant="caption" color="muted" selectable>History: {history}</T>}
      {attachmentView}
    </Fold> : <>
      {securityView}
      {!!body && <HandoffText id={`${id}:body`} text={body} links={links} external={external} />}
      {attachmentView}
    </>}
    {sectionViews}
  </View>;
}
