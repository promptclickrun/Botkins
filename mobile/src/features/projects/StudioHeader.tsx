import { router, useNavigation } from "expo-router";
import { Activity, Clock3, FolderOpen, MessageCircle, SquarePen } from "lucide-react-native";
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

export function StudioHeader({ project, crew, onCrew, onFolders }: { project: Project; crew: Bot[]; onCrew: () => void; onFolders: () => void }) {
  const { colors } = useTheme();
  const progress = projectProgress(project);
  const folders = project.folders?.length ? project.folders : project.folder ? [project.folder] : [];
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
        {folders.length > 0 && (
          <Tap onPress={onFolders} accessibilityLabel={"Folders: " + folders[0]} hitSlop={0} style={{ minHeight: 44, minWidth: 44, maxWidth: "100%", flexShrink: 1, flexDirection: "row", gap: space.xs, alignItems: "center" }}>
            <FolderOpen size={16} color={colors.accentText} />
            <T variant="footnote" weight="500" color="accentText" numberOfLines={1} ellipsizeMode="middle" style={{ flexShrink: 1 }}>{folders[0].split(/[\\/]/).filter(Boolean).at(-1) || folders[0]}</T>
            {folders.length > 1 && <T variant="footnote" color="accentText">{"+" + (folders.length - 1)}</T>}
          </Tap>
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

type ChatProps = { project: Project; crew: Bot[]; chatOn: boolean; bottom: number; synced: boolean; onHeight: (height: number) => void; embedded?: boolean };

export function StudioChat({ project, crew, chatOn, bottom, synced, onHeight, embedded }: ChatProps) {
  const { colors } = useTheme();
  const shape = useShape();
  // A single-page project already ends at the fold; only split hosts need a second-page offset.
  const left = !embedded && shape.pose === "book" && shape.fold && !shape.margins?.marginRight ? shape.fold.x + shape.fold.width - shape.left + space.sm : space.xl;
  const navigation = useNavigation();
  const [opening, setOpening] = useState(false);
  const title = chatOn ? "Project chat" : "New chat";
  const Icon = chatOn ? MessageCircle : SquarePen;
  const open = async () => {
    if (!chatOn) return router.push({ pathname: "/chat/new", params: { project: project.id } });
    setOpening(true);
    const id = await attempt(api.projectChat(project.id));
    setOpening(false);
    // projectChat returns a bare id even when the project lives on a secondary computer.
    if (id && navigation.isFocused()) openChat(scopeId(parseScopedId(project.id)?.hostId ?? "", id));
  };
  return (
    <View pointerEvents="box-none" onLayout={(event) => onHeight(event.nativeEvent.layout.height)} style={{ position: "absolute", left, right: space.xl, bottom, alignItems: "center" }}>
      <Tap onPress={() => void open()} disabled={!synced || opening} accessibilityLabel={title} accessibilityState={{ busy: opening }} style={{ width: "100%", maxWidth: 520 }}>
        <Glass interactive style={{ borderRadius: radius.lg, borderCurve: "continuous", overflow: "hidden", minHeight: 54, flexDirection: "row", alignItems: "center", paddingHorizontal: space.lg, paddingVertical: space.sm, gap: space.sm }}>
          {chatOn && !!crew.length && <Crew bots={crew} size={30} />}
          <T variant="headline" style={{ flex: 1 }}>{title}</T>
          {opening ? <LoadingGrid cellSize={6} gap={2} /> : <Icon size={21} color={colors.accentText} strokeWidth={2.2} />}
        </Glass>
      </Tap>
    </View>
  );
}
