import { router, useNavigation } from "expo-router";
import { Activity, Clock3, MessageCircle, SquarePen } from "lucide-react-native";
import { useState } from "react";
import { ScrollView, View } from "react-native";
import { openChat } from "@/features/chat/navigate";
import { projectProgress } from "@/features/work/overview";
import type { Bot, Project } from "@/link/types";
import { api, attempt } from "@/state/link";
import { ago } from "@/state/time";
import { parseScopedId, scopeId } from "@/state/unified";
import { BotAvatar, Glass, LoadingGrid, radius, space, T, Tap, useShape, useTheme } from "@/ui";
import { StudioCover } from "./StudioCover";

const VIEWS = ["Plan", "Threads", "Tasks", "Notebook", "Files", "Activity"] as const;
export type StudioView = (typeof VIEWS)[number];

function Crew({ bots, size }: { bots: Bot[]; size: number }) {
  return (
    <View style={{ flexDirection: "row", alignItems: "center" }}>
      {bots.map((bot, i) => <BotAvatar key={bot.id} bot={bot} size={size} still style={{ marginStart: i ? -space.sm : 0 }} />)}
    </View>
  );
}

export function StudioHeader({ project, crew, onCrew }: { project: Project; crew: Bot[]; onCrew: () => void }) {
  const { colors } = useTheme();
  const progress = projectProgress(project);
  return (
    <View style={{ gap: space.xs }}>
      <StudioCover project={project} />
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: space.sm, marginTop: space.sm }}>
        <T variant="title1" accessibilityRole="header" style={{ flexGrow: 1, flexShrink: 1, flexBasis: 176, letterSpacing: -0.7 }}>{project.name}</T>
        {!!crew.length && (
          <Tap onPress={onCrew} accessibilityLabel={"Who can use it. Project crew: " + crew.map((bot) => bot.name).join(", ")} style={{ minHeight: 44, minWidth: 44, justifyContent: "center" }}>
            <Crew bots={crew} size={36} />
          </Tap>
        )}
      </View>
      {!!project.description && <T variant="subhead" color="ink2" numberOfLines={3}>{project.description}</T>}
      <View style={{ flexDirection: "row", alignItems: "center", columnGap: space.md, rowGap: space.xs, flexWrap: "wrap" }}>
        {!!project.lastUsed && (
          <View style={{ flexDirection: "row", gap: space.xs, alignItems: "center" }}>
            <Clock3 size={15} color={colors.muted} />
            <T variant="footnote" color="muted" accessibilityLabel={"Last used: " + ago(project.lastUsed)}>{ago(project.lastUsed)}</T>
          </View>
        )}
        {!!progress.total && (
          <View style={{ flexDirection: "row", gap: space.sm, alignItems: "center", maxWidth: "100%" }}>
            <View style={{ width: 44, height: 5, overflow: "hidden", borderRadius: radius.pill, backgroundColor: colors.line }}>
              <View style={{ width: `${progress.share * 100}%`, height: 5, backgroundColor: colors.accent }} />
            </View>
            <T variant="footnote" color="muted" style={{ flexShrink: 1 }}>{progress.line}</T>
          </View>
        )}
      </View>
    </View>
  );
}

/** `notebook`: the project's computer keeps a Notebook ("project-notebook-v1") and the person owns it. */
export function StudioTabs({ view, select, notebook = false }: { view: StudioView; select: (view: StudioView) => void; notebook?: boolean }) {
  const { colors } = useTheme();
  return (
    <ScrollView
      horizontal showsHorizontalScrollIndicator={false} accessibilityRole="tablist"
      style={{ flexGrow: 0, borderBottomWidth: 1, borderColor: colors.line }}
      contentContainerStyle={{ flexGrow: 1, justifyContent: "space-between", gap: space.sm }}
    >
      {VIEWS.filter((name) => notebook || name !== "Notebook").map((name) => {
        const active = name === view;
        const color = active ? colors.accentText : colors.muted;
        return (
          <Tap
            key={name} accessibilityRole="tab" accessibilityLabel={name} accessibilityState={{ selected: active }}
            onPress={() => select(name)} feel="select" hitSlop={0} sink={1}
            style={{ minHeight: 48, minWidth: 44, justifyContent: "center", alignItems: "center", borderBottomWidth: 2, borderColor: active ? color : "transparent" }}
          >
            {name === "Activity" ? <Activity size={20} color={color} strokeWidth={2.2} /> : <T variant="subhead" color={color} weight={active ? "700" : "500"}>{name}</T>}
          </Tap>
        );
      })}
    </ScrollView>
  );
}

type ChatProps = { project: Project; chatOn: boolean; bottom: number; synced: boolean; onHeight: (height: number) => void; embedded?: boolean };

export function StudioChat({ project, chatOn, bottom, synced, onHeight, embedded }: ChatProps) {
  const { colors } = useTheme();
  const shape = useShape();
  // A single-page project already ends at the fold; only split hosts need a second-page offset.
  const left = !embedded && shape.pose === "book" && shape.fold && !shape.margins?.marginRight ? shape.fold.x + shape.fold.width - shape.left + space.sm : space.xl;
  const navigation = useNavigation();
  const [opening, setOpening] = useState(false);
  const newThread = () => router.push({ pathname: "/chat/new", params: { project: project.id } });
  const open = async () => {
    setOpening(true);
    const id = await attempt(api.projectChat(project.id));
    setOpening(false);
    // projectChat returns a bare id even when the project lives on a secondary computer.
    if (id && navigation.isFocused()) openChat(scopeId(parseScopedId(project.id)?.hostId ?? "", id));
  };
  const action = (title: string, Icon: typeof SquarePen, onPress: () => void, busy = false) => (
    <Tap onPress={onPress} disabled={!synced || opening} accessibilityLabel={title} accessibilityState={{ busy }} hitSlop={0} style={{ flex: 1, minWidth: 0 }}>
      <Glass interactive style={{ flexGrow: 1, borderRadius: radius.lg, borderCurve: "continuous", overflow: "hidden", minHeight: 54, flexDirection: "row", alignItems: "center", justifyContent: "center", padding: space.sm, gap: space.sm }}>
        {busy ? <LoadingGrid cellSize={6} gap={2} /> : <Icon size={19} color={colors.accentText} strokeWidth={2.2} />}
        <T variant="headline" style={{ flexShrink: 1 }}>{title}</T>
      </Glass>
    </Tap>
  );
  return (
    <View pointerEvents="box-none" onLayout={(event) => onHeight(event.nativeEvent.layout.height)} style={{ position: "absolute", left, right: space.xl, bottom, alignItems: "center" }}>
      <View style={{ width: "100%", maxWidth: 520, flexDirection: "row", gap: space.sm }}>
        {chatOn && action("Project chat", MessageCircle, open, opening)}
        {action("New thread", SquarePen, newThread)}
      </View>
    </View>
  );
}
