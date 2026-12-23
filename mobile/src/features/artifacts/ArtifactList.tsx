// A bot's files, newest first: what it made or was given. All · Files · Media at the top (not
// inside a folder), more pages as the person reaches the end, pull to refresh. A folder opens the
// same page for what is in it.
import { type Href, router, useLocalSearchParams } from "expo-router";
import { FolderOpen, Package } from "lucide-react-native";
import { type ComponentProps, useEffect, useRef, useState } from "react";
import { ActivityIndicator, FlatList, RefreshControl, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { Artifact } from "@/link/types";
import { DuoBrowser } from "@/features/files/DuoBrowser";
import { FileDetail } from "./ArtifactView";
import { useBot, useCapability, useOnline } from "@/state/hooks";
import { useApp } from "@/state/store";
import { OldLink } from "@/features/bots/OldLink";
import { FacePage } from "@/features/face/FacePage";
import { Chip, EmptyState, Group, LinkBanner, Loading, space, useShape, useTheme } from "@/ui";
import { ArtifactRow } from "./ArtifactBits";
import { useArtifactList } from "./data";
import { type Filter, FILTERS } from "./logic";

// The rows' text starts after the 40-point picture and the gap beside it.
const LINE_INSET = 40 + space.md;

/** `/artifacts`: a folder of a bot's files. The files themselves are on the bot's page (view=files). */
export default function ArtifactList() {
  const { botId, folder, title } = useLocalSearchParams<{ botId?: string; folder?: string; title?: string }>();
  const known = !!useBot(botId);
  if (!botId) return <OldLink title="Files" link={{ kind: "files" }} />;
  return <BotFiles key={botId + (folder ?? "")} botId={botId} folder={folder} title={folder ? title || "Folder" : "Files"} gone={!known} />;
}

/** One bot's files, newest first. `item`: a file a link names opens over them. */
export function BotFiles({ botId, folder, title, accent, item, gone = false }: { botId: string; folder?: string; title: string; accent?: string; item?: string; gone?: boolean }) {
  // Another computer's files share nothing with these.
  const server = useApp(state => state.pairing?.serverId);
  return <Library key={server} {...{ botId, folder, title, accent, item, gone }} />;
}

function Library({ botId, folder, title, accent, item, gone }: ComponentProps<typeof BotFiles>) {
  const shape = useShape();
  const [selected, select] = useState<string>();
  const left = space.xl + (!shape.duo ? shape.left : 0);
  const right = space.xl + (!shape.duo ? shape.right : 0);
  const synced = useApp((state) => state.synced);
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const can = useCapability("artifacts-v1");
  const online = useOnline();
  const [filter, setFilter] = useState<Filter>("all");
  const shownFilter: Filter = folder ? "all" : filter;
  const list = useArtifactList({ botId, folder, filter: shownFilter, enabled: can });

  const opened = useRef(false);
  useEffect(() => {
    if (!item || !can || opened.current) return;
    opened.current = true;
    router.push(("/artifacts/view?id=" + encodeURIComponent(item)) as unknown as Href);
  }, [item, can]);
  const header = (
    <View style={{ gap: space.lg, paddingBottom: space.md }}>
      <LinkBanner />
      {can && !folder && (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }} accessibilityRole="tablist">
          {FILTERS.map((each) => (
            <Chip key={each.id} label={each.label} selected={filter === each.id} onPress={() => { select(undefined); setFilter(each.id); }} />
          ))}
        </View>
      )}
    </View>
  );

  const empty = !can ? (
    <EmptyState icon={Package} title="Update the app on your computer" />
  ) : gone && synced ? (
    <EmptyState icon={Package} title="This bot isn’t here" text="It was deleted, or it isn’t shared with you." />
  ) : !list.loaded ? (
    online ? <Loading /> : <EmptyState icon={Package} title="Can't reach your computer" />
  ) : list.error && list.items.length === 0 ? (
    <EmptyState icon={Package} title="Couldn't load the files" text={list.error} action="Try again" onAction={list.retry} />
  ) : (
    <EmptyState icon={folder ? FolderOpen : Package} title={folder ? "Nothing in this folder" : filter === "media" ? "No media yet" : "No files yet"} />
  );

  const content = (
    <View style={{ flex: 1 }}>
      <FlatList<Artifact>
        style={{ backgroundColor: "transparent" }}
        data={can ? list.items : []}
        keyExtractor={(item) => item.id}
        renderItem={({ item }) => (
          <Group flat>
            <ArtifactRow artifact={item} selected={selected === item.id} onPress={shape.duo && item.kind !== "folder" ? () => select(item.id) : undefined} />
          </Group>
        )}
        ItemSeparatorComponent={Separator}
        ListHeaderComponent={header}
        ListEmptyComponent={empty}
        ListFooterComponent={list.loadingMore ? <ActivityIndicator color={colors.muted} style={{ paddingVertical: space.lg }} /> : undefined}
        onEndReached={() => !list.end && list.more()}
        onEndReachedThreshold={0.5}
        refreshControl={can ? <RefreshControl refreshing={list.refreshing} onRefresh={() => void list.refresh()} tintColor={colors.muted} /> : undefined}
        contentInsetAdjustmentBehavior="never"
        contentContainerStyle={{ paddingLeft: left, paddingRight: right, paddingTop: space.sm, paddingBottom: shape.duo ? space.xxl : insets.bottom + space.xxl }}
        showsVerticalScrollIndicator={false}
        initialNumToRender={14}
        windowSize={9}
      />
    </View>
  );
  if (!shape.duo) return <FacePage title={title} accent={accent} scroll={false}>{content}</FacePage>;
  const file = can && selected && list.items.some(item => item.id === selected && item.kind !== "folder");
  return (
    <DuoBrowser file title={title} close={() => select(undefined)} detail={file ? <FileDetail id={selected} /> : null}>
      {content}
    </DuoBrowser>
  );
}

function Separator() {
  const { colors } = useTheme();
  return <View style={{ height: StyleSheet.hairlineWidth, backgroundColor: colors.line, marginLeft: LINE_INSET }} />;
}
