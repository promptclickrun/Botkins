// A bot's artifacts, newest first: what it made or was given. All · Files · Media at the top (not
// inside a folder), more pages as the person reaches the end, pull to refresh. A folder opens the
// same page for what is in it.
import { useLocalSearchParams } from "expo-router";
import { FolderOpen, Package } from "lucide-react-native";
import { useState } from "react";
import { ActivityIndicator, FlatList, RefreshControl, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { Artifact } from "@/link/types";
import { DuoBrowser } from "@/features/files/DuoBrowser";
import { FileDetail } from "./ArtifactView";
import { useBot, useBots, useCapability, useOnline } from "@/state/hooks";
import { usePrefs } from "@/state/prefs";
import { useApp } from "@/state/store";
import { fixedStart, useHomeId } from "@/state/homeTarget";
import { BackdropLayer, BotAvatar, Chip, CompactHeader, EmptyState, Group, LinkBanner, Loading, space, T, useShape, useTheme } from "@/ui";
import { ArtifactRow } from "./ArtifactBits";
import { useArtifactList } from "./data";
import { artifactsBot, type Filter, FILTERS } from "./logic";

// The rows' text starts after the 40-point picture and the gap beside it.
const LINE_INSET = 40 + space.md;

export default function ArtifactList({ dock = false }: { dock?: boolean } = {}) {
  const server = useApp(state => state.pairing?.serverId);
  return <Library key={server} dock={dock} />;
}

function Library({ dock }: { dock: boolean }) {
  const route = useLocalSearchParams<{ botId?: string; folder?: string; title?: string }>();
  const params = dock ? {} : route;
  const shape = useShape();
  const [selected, select] = useState<string>();
  const left = space.xl + (dock && !shape.duo ? shape.left : 0);
  const right = space.xl + (dock && !shape.duo ? shape.right : 0);
  // All › Files opens without a bot: it shows the first tab's bot, and a row of bots to pick another.
  const bots = useBots();
  const homeBot = useHomeId(usePrefs(fixedStart), usePrefs(prefs => prefs.homeBot));
  const [picked, setPicked] = useState<string>();
  const botId = artifactsBot({ given: params.botId, picked, home: homeBot, bots });
  const choosing = !params.botId && !params.folder && bots.filter((each) => !each.hidden).length > 1;
  const folder = params.folder || undefined;
  const { colors } = useTheme();
  const backdrop = usePrefs((prefs) => prefs.backdrop);
  const hasBackdrop = backdrop !== "clean";
  const insets = useSafeAreaInsets();
  const can = useCapability("artifacts-v1");
  const online = useOnline();
  const bot = useBot(botId);
  const [filter, setFilter] = useState<Filter>("all");
  const shownFilter: Filter = folder ? "all" : filter;
  const list = useArtifactList({ botId, folder, filter: shownFilter, enabled: can });

  const title = folder ? params.title || "Folder" : "Artifacts";
  const header = (
    <View style={{ gap: space.lg, paddingBottom: space.md }}>
      <View style={{ gap: 2 }}>
        {!dock && !shape.duo && <T variant="display" accessibilityRole="header" numberOfLines={2}>
          {title}
        </T>}
        {!folder && !!bot && (
          <T variant="subhead" color="muted" numberOfLines={1}>
            {bot.name}
          </T>
        )}
      </View>
      <LinkBanner />
      {choosing && (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }} accessibilityRole="tablist" accessibilityLabel="Bots">
          {bots.filter((each) => !each.hidden).map((each) => (
            <Chip key={each.id} label={each.name} leading={<BotAvatar bot={each} size={18} badge={false} />} selected={each.id === botId} onPress={() => { select(undefined); setPicked(each.id); }} />
          ))}
        </View>
      )}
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
  ) : !botId ? (
    <EmptyState icon={Package} title="No bots yet" />
  ) : !list.loaded ? (
    online ? <Loading /> : <EmptyState icon={Package} title="Can't reach your computer" />
  ) : list.error && list.items.length === 0 ? (
    <EmptyState icon={Package} title="Couldn't load artifacts" text={list.error} action="Try again" onAction={list.retry} />
  ) : (
    <EmptyState icon={folder ? FolderOpen : Package} title={folder ? "Nothing in this folder" : filter === "media" ? "No media yet" : filter === "files" ? "No files yet" : "No artifacts yet"} />
  );

  const content = (
    <View style={{ flex: 1, backgroundColor: hasBackdrop ? "transparent" : colors.canvas }}>
      {hasBackdrop && <BackdropLayer backdrop={backdrop} />}
      {dock && !shape.duo && <CompactHeader title="Files" top={insets.top} left={left} right={right} />}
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
        contentInsetAdjustmentBehavior={dock || shape.duo ? "never" : "automatic"}
        contentContainerStyle={{ paddingLeft: left, paddingRight: right, paddingTop: space.sm, paddingBottom: shape.duo ? space.xxl : insets.bottom + space.xxl + (dock ? shape.tabRoom : 0) }}
        showsVerticalScrollIndicator={false}
        initialNumToRender={14}
        windowSize={9}
      />
    </View>
  );
  if (!shape.duo) return content;
  const file = can && selected && list.items.some(item => item.id === selected && item.kind !== "folder");
  return (
    <DuoBrowser file title={folder ? title : "Files"} tab={dock} close={() => select(undefined)} detail={file ? <FileDetail id={selected} /> : null}>
      {content}
    </DuoBrowser>
  );
}

function Separator() {
  const { colors } = useTheme();
  return <View style={{ height: StyleSheet.hairlineWidth, backgroundColor: colors.line, marginLeft: LINE_INSET }} />;
}
