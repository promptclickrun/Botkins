// A chat's files (route /chat/files?chatId=…, "workspace-files-v1"): a read-only browser of the
// computer's files that opens at the chat's working folder. The path bar, Up and Back to the workspace
// move the folder at the top, as far as the top of the disk; Places jumps to the project's folders and
// home. Folders are read when they open, and a find field finds by name under the folder at the top.
// Hidden and ignored entries are dimmed; a folder the computer refuses says so in its own words. A tap
// on a file opens the artifact preview (/artifacts/view), which colors code. The owner's alone.
//
// The layout and density are after T3 Code's mobile file tree (apps/mobile/src/features/files/
// FileTreeBrowser.tsx, MIT; see THIRD-PARTY-NOTICES.txt): rows of at least 46 points in a recycling list.
import { LegendList } from "@legendapp/list/react-native";
import { MenuView } from "@react-native-menu/menu";
import * as Clipboard from "expo-clipboard";
import { router, Stack, useLocalSearchParams } from "expo-router";
import { ArrowUp, ChevronRight, File, FileCode, FileImage, FileText, Folder, FolderLock, FolderOpen, FolderTree, HardDrive, LocateFixed, Lock, MapPin, Package, RefreshCw, Search, X } from "lucide-react-native";
import { type ComponentRef, type ReactNode, useEffect, useRef, useState } from "react";
import { Platform, ScrollView, TextInput, View } from "react-native";
import { handToChat } from "@/features/pane/inbox";
import { FileDetail } from "@/features/artifacts/ArtifactView";
import { DuoBrowser } from "./DuoBrowser";
import { useCapability, useOnline, usePart } from "@/state/hooks";
import { showToast, useApp } from "@/state/store";
import { usePrefs } from "@/state/prefs";
import { EmptyState, Glass, HoldMenu, IconButton, LoadingGrid, Page, radius, space, T, Tap, tint, useShape, useTheme } from "@/ui";
import { useFileTree, useFind } from "./data";
import { codeLanguage, crumbs, type FindRow, matchRanges, parentOf, scopedFileId, type TreeEntry, type TreeRow } from "./tree";

const ROW = Platform.OS === "android" ? 48 : 46;
const IMAGE = /\.(png|jpe?g|gif|webp|avif|heic|bmp|tiff?|ico)$/i;
const TEXT = /\.(md|markdown|txt|csv|tsv|log|pdf|rtf)$/i;
const iconOf = (entry: Pick<TreeEntry, "name" | "kind">, open: boolean, refused: boolean) =>
  entry.kind === "folder" ? (refused ? FolderLock : open ? FolderOpen : Folder) : IMAGE.test(entry.name) ? FileImage : codeLanguage(entry.name) ? FileCode : TEXT.test(entry.name) ? FileText : File;

type FileSelection = { selected?: string; openFile: (path: string) => void };

function SearchBox({ value, onChange, placeholder }: { value: string; onChange: (text: string) => void; placeholder: string }) {
  const { colors, dark, type, control } = useTheme();
  const glass = usePrefs((prefs) => prefs.backdrop !== "clean");
  const inner = (
    <>
      <Search size={17} color={colors.muted} strokeWidth={2.3} />
      <TextInput
        value={value}
        onChangeText={onChange}
        placeholder={placeholder}
        placeholderTextColor={colors.faint}
        keyboardAppearance={dark ? "dark" : "light"}
        selectionColor={colors.accent}
        autoCorrect={false}
        autoCapitalize="none"
        returnKeyType="search"
        maxFontSizeMultiplier={1.3}
        accessibilityLabel="Find a file by name"
        style={[type.callout, { flex: 1, color: colors.ink, paddingVertical: 0, height: control.field }]}
      />
      {!!value && (
        <Tap onPress={() => onChange("")} accessibilityLabel="Clear" feel="select" sink={0.9} style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}>
          <View style={{ width: 18, height: 18, borderRadius: 9, backgroundColor: colors.faint, alignItems: "center", justifyContent: "center" }}>
            <X size={12} color={colors.sunken} strokeWidth={3} />
          </View>
        </Tap>
      )}
    </>
  );
  const frame = { height: control.field, flexDirection: "row" as const, alignItems: "center" as const, gap: space.sm, paddingLeft: space.md, paddingRight: value ? 0 : space.md, borderRadius: radius.md, overflow: "hidden" as const };
  return glass ? <Glass tintColor={tint(colors.surface, dark ? 0.28 : 0.42)} style={frame}>{inner}</Glass> : <View style={[frame, { backgroundColor: colors.sunken }]}>{inner}</View>;
}

/** The path bar: each folder from the top of the disk to the one at the top of the tree, the last in view. Each is at least 44 points. */
function PathBar({ top, goTo }: { top: string; goTo: (path: string) => void }) {
  const { colors } = useTheme();
  const scroll = useRef<ComponentRef<typeof ScrollView>>(null);
  const list = crumbs(top);
  useEffect(() => {
    const timer = setTimeout(() => scroll.current?.scrollToEnd({ animated: false }), 0);
    return () => clearTimeout(timer);
  }, [top]);
  return (
    <ScrollView ref={scroll} horizontal showsHorizontalScrollIndicator={false} style={{ flexGrow: 0 }} contentContainerStyle={{ alignItems: "center", paddingHorizontal: space.md }} accessibilityLabel="Folder path">
      {list.map((crumb, index) => {
        const last = index === list.length - 1;
        return (
          <View key={crumb.path} style={{ flexDirection: "row", alignItems: "center" }}>
            {index > 0 && <ChevronRight size={12} color={colors.faint} strokeWidth={2.4} />}
            <Tap
              onPress={() => !last && goTo(crumb.path)}
              feel="select"
              sink={0.94}
              accessibilityRole="button"
              accessibilityLabel={crumb.name === "/" ? "Top of the disk" : crumb.name}
              accessibilityState={{ selected: last }}
              style={{ minHeight: 44, minWidth: 44, paddingHorizontal: space.sm, alignItems: "center", justifyContent: "center" }}
            >
              {crumb.name === "/" ? (
                <HardDrive size={16} color={last ? colors.ink : colors.muted} strokeWidth={2.2} />
              ) : (
                <T variant="subhead" weight={last ? "600" : undefined} color={last ? "ink" : "muted"} numberOfLines={1} style={{ maxWidth: 200 }}>
                  {crumb.name}
                </T>
              )}
            </Tap>
          </View>
        );
      })}
    </ScrollView>
  );
}

/** A name with the letters a find matched in bold. */
function Marked({ text, query }: { text: string; query: string }) {
  const ranges = matchRanges(query, text);
  if (!ranges.length) return <>{text}</>;
  const parts: { text: string; on: boolean }[] = [];
  let at = 0;
  for (const [start, end] of ranges) {
    if (start > at) parts.push({ text: text.slice(at, start), on: false });
    parts.push({ text: text.slice(start, end), on: true });
    at = end;
  }
  if (at < text.length) parts.push({ text: text.slice(at), on: false });
  return (
    <>
      {parts.map((part, index) => (
        <T key={index} variant="callout" weight={part.on ? "700" : undefined}>
          {part.text}
        </T>
      ))}
    </>
  );
}

/** What a held row offers: show a folder at the top, copy its whole path, or put it in the chat's message box. */
function RowMenu({ chatId, path, folder, goTo, children }: { chatId: string; path: string; folder: boolean; goTo: (path: string) => void; children: ReactNode }) {
  return (
    <HoldMenu
      actions={[
        ...(folder ? [{ id: "top", title: "Show this folder at the top", image: "folder" }] : []),
        { id: "copy", title: "Copy path", image: "doc.on.doc" },
        { id: "add", title: "Add to chat", image: "text.bubble" },
      ]}
      onPressAction={({ nativeEvent }) => {
        if (nativeEvent.event === "top") goTo(path);
        else if (nativeEvent.event === "copy") void Clipboard.setStringAsync(path).then(() => showToast("Copied", "success"));
        else if (nativeEvent.event === "add") {
          handToChat(chatId, path);
          router.back();
        }
      }}
    >
      {children}
    </HoldMenu>
  );
}

function TreeRowView({ row, chatId, refused, onToggle, onMore, goTo, selected, openFile }: FileSelection & { row: TreeRow; chatId: string; refused: boolean; onToggle: (path: string) => void; onMore: (path: string) => void; goTo: (path: string) => void }) {
  const { colors } = useTheme();
  const indent = space.sm + row.depth * 18;
  if (row.type === "note" && row.more)
    return (
      <Tap
        sink={1}
        feel="select"
        onPress={() => onMore(row.more!)}
        accessibilityRole="button"
        style={{ minHeight: ROW, justifyContent: "center", marginHorizontal: space.sm, paddingLeft: indent + 34 - space.sm, paddingRight: space.lg, borderRadius: 12 }}
      >
        <T variant="footnote" color="accent">
          {row.text}
        </T>
      </Tap>
    );
  if (row.type === "note")
    return (
      <View style={{ minHeight: ROW, justifyContent: "center", paddingLeft: indent + 34, paddingRight: space.lg, paddingVertical: space.xs }}>
        <T variant="footnote" color={row.tone === "error" ? "danger" : "muted"} numberOfLines={3}>
          {row.text}
        </T>
      </View>
    );
  const entry = row.entry;
  const folder = entry.kind === "folder";
  const dim = entry.hidden || entry.ignored;
  const Icon = iconOf(entry, row.expanded, refused);
  const label = row.name + (folder ? ", folder" : "") + (entry.hidden ? ", hidden" : "") + (entry.ignored ? ", ignored by git" : "") + (entry.link ? ", a link" : "");
  return (
    <RowMenu chatId={chatId} path={entry.path} folder={folder} goTo={goTo}>
      <Tap
        sink={1}
        feel="select"
        onPress={() => (folder ? onToggle(entry.path) : openFile(entry.path))}
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityState={folder ? { expanded: row.expanded, busy: row.loading } : { selected: selected === entry.path }}
        style={{ backgroundColor: selected === entry.path ? colors.sunken : undefined, minHeight: ROW, marginHorizontal: space.sm, paddingLeft: indent, paddingRight: space.md, borderRadius: 12, flexDirection: "row", alignItems: "center", gap: space.sm }}
      >
        <View style={{ width: 12, alignItems: "center", transform: [{ rotate: row.expanded ? "90deg" : "0deg" }] }}>{folder && <ChevronRight size={12} color={colors.muted} strokeWidth={2.6} />}</View>
        <Icon size={17} color={dim ? colors.faint : folder ? colors.accent : colors.ink2} strokeWidth={2} />
        <T variant="callout" color={dim ? "faint" : "ink"} numberOfLines={1} ellipsizeMode="middle" style={{ flex: 1, fontStyle: entry.link ? "italic" : undefined }}>
          {row.name}
        </T>
        {row.loading && <LoadingGrid delay={0} cellSize={4} gap={2} label={"Loading " + row.name} />}
      </Tap>
    </RowMenu>
  );
}

function FoundRowView({ row, chatId, query, goTo, selected, openFile }: FileSelection & { row: FindRow; chatId: string; query: string; goTo: (path: string) => void }) {
  const { colors } = useTheme();
  const Icon = iconOf(row, false, false);
  return (
    <RowMenu chatId={chatId} path={row.path} folder={row.kind === "folder"} goTo={goTo}>
      <Tap
        sink={1}
        feel="select"
        onPress={() => (row.kind === "folder" ? goTo(row.path) : openFile(row.path))}
        accessibilityState={{ selected: selected === row.path }}
        accessibilityRole="button"
        accessibilityLabel={row.name + (row.folder ? ", in " + row.folder : "")}
        style={{ backgroundColor: selected === row.path ? colors.sunken : undefined, minHeight: ROW, marginHorizontal: space.sm, paddingHorizontal: space.md, paddingVertical: space.xs, borderRadius: 12, flexDirection: "row", alignItems: "center", gap: space.sm }}
      >
        <Icon size={17} color={row.kind === "folder" ? colors.accent : colors.ink2} strokeWidth={2} />
        <View style={{ flex: 1, minWidth: 0 }}>
          <T variant="callout" numberOfLines={1} ellipsizeMode="middle">
            <Marked text={row.name} query={query} />
          </T>
          {!!row.folder && (
            <T variant="caption" color="muted" numberOfLines={1} ellipsizeMode="head">
              {row.folder}
            </T>
          )}
        </View>
      </Tap>
    </RowMenu>
  );
}

export default function FilesScreen() {
  const { chatId = "" } = useLocalSearchParams<{ chatId: string }>();
  const server = useApp(state => state.pairing?.serverId);
  return <Workspace key={JSON.stringify([server, chatId])} chatId={chatId} />;
}

function Workspace({ chatId }: { chatId: string }) {
  const { duo } = useShape();
  const [selected, select] = useState<string>();
  const openFile = (path: string) => duo ? select(path) : router.push({ pathname: "/artifacts/view", params: { id: scopedFileId(chatId, path) } });
  const { colors } = useTheme();
  const can = useCapability("workspace-files-v1");
  const member = usePart("meta")?.you?.kind === "member";
  const online = useOnline();
  const enabled = can && !member && online && !!chatId;
  const tree = useFileTree(chatId, enabled);
  const [query, setQuery] = useState("");
  const finding = query.trim().length > 0;
  const found = useFind(chatId, enabled ? tree.top : undefined, query);
  const refresh = enabled && tree.top ? <IconButton icon={RefreshCw} label="Refresh" size={44} onPress={tree.refresh} /> : null;
  const title = !duo && <Stack.Screen options={{ title: "Files", headerRight: () => refresh }} />;
  const page = (children: ReactNode) => duo ? (
    <DuoBrowser file title="Files" actions={refresh} close={() => select(undefined)}
      detail={enabled && selected && !tree.problem && tree.top && tree.start ? <FileDetail id={scopedFileId(chatId, selected)} /> : null}>
      {children}
    </DuoBrowser>
  ) : children;
  const goTo = (path: string) => {
    select(undefined);
    setQuery("");
    tree.goTo(path);
  };

  if (!can)
    return page(
      <Page>
        {title}
        <EmptyState icon={Package} title="Update the app on your computer" text="It shows a chat's files once it is up to date." />
      </Page>
    );
  if (member)
    return page(
      <Page>
        {title}
        <EmptyState icon={Lock} title="Only the owner sees the computer's files" />
      </Page>
    );
  if (!online)
    return page(
      <Page>
        {title}
        <EmptyState icon={Package} title="Can't reach your computer" />
      </Page>
    );
  if (tree.problem)
    return page(
      <Page>
        {title}
        <EmptyState icon={FolderTree} title="Couldn't show the files" text={tree.problem} action="Try again" onAction={tree.retry} />
      </Page>
    );
  if (!tree.top || !tree.start)
    return page(
      <Page>
        {title}
        <LoadingGrid label="Loading files" />
      </Page>
    );

  const top = tree.top;
  const start = tree.start;
  const parent = parentOf(top);
  const here = crumbs(top).at(-1)!.name;
  const topState = tree.folders[top];
  return page(
    <Page scroll={false} contentStyle={{ paddingLeft: 0, paddingRight: 0, gap: space.xs, ...(duo && { paddingBottom: 0 }) }}>
      {title}
      <View style={{ flexDirection: "row", alignItems: "center", paddingHorizontal: space.sm }}>
        <IconButton icon={ArrowUp} label="Up one folder" size={44} disabled={!parent} onPress={() => parent && goTo(parent)} />
        <IconButton icon={LocateFixed} label="Back to the workspace" size={44} disabled={top === start} onPress={() => goTo(start)} />
        {tree.places.length > 1 && (
          <MenuView
            title="Places"
            actions={tree.places.map((place) => ({ id: place.path, title: place.kind === "working" ? "Workspace · " + place.name : place.name, image: place.kind === "home" ? "house" : place.kind === "disk" ? "internaldrive" : "folder", state: place.path === top ? ("on" as const) : ("off" as const) }))}
            onPressAction={({ nativeEvent }) => goTo(nativeEvent.event)}
          >
            <View accessible accessibilityRole="button" accessibilityLabel="Places" style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}>
              <MapPin size={20} color={colors.ink} strokeWidth={2.1} />
            </View>
          </MenuView>
        )}
        <View style={{ flex: 1, minWidth: 0 }}>
          <PathBar top={top} goTo={goTo} />
        </View>
      </View>
      <View style={{ paddingHorizontal: space.lg, paddingBottom: space.xs }}>
        <SearchBox value={query} onChange={setQuery} placeholder={"Find in " + (here === "/" ? "the whole disk" : here)} />
      </View>
      {finding ? (
        <LegendList
          key="found"
          style={{ flex: 1 }}
          data={found && "rows" in found ? found.rows : []}
          keyExtractor={(row) => row.key}
          estimatedItemSize={ROW + 8}
          recycleItems
          keyboardDismissMode="on-drag"
          keyboardShouldPersistTaps="handled"
          extraData={selected}
          renderItem={({ item }) => <FoundRowView row={item} chatId={chatId} query={query.trim()} goTo={goTo} selected={selected} openFile={openFile} />}
          ListEmptyComponent={
            <View style={{ padding: space.xl }}>
              {!found ? <LoadingGrid label="Looking" /> : <T variant="callout" color={"error" in found ? "danger" : "muted"}>{"error" in found ? found.error : "Nothing found."}</T>}
            </View>
          }
          ListFooterComponent={
            found && "notes" in found && found.notes.length ? (
              <View style={{ paddingHorizontal: space.xl, paddingVertical: space.md, gap: space.xs }}>
                {found.notes.map((note) => (
                  <T key={note} variant="footnote" color="muted">
                    {note}
                  </T>
                ))}
              </View>
            ) : null
          }
        />
      ) : !topState || topState.status === "loading" ? (
        <LoadingGrid label="Loading files" />
      ) : (
        <LegendList
          key={"tree:" + top}
          style={{ flex: 1 }}
          data={tree.rows}
          extraData={{ folders: tree.folders, selected }}
          keyExtractor={(row) => row.key}
          estimatedItemSize={ROW}
          recycleItems
          keyboardDismissMode="on-drag"
          renderItem={({ item }) => <TreeRowView row={item} chatId={chatId} refused={item.type === "entry" && tree.folders[item.key]?.status === "error"} onToggle={tree.toggle} onMore={tree.more} goTo={goTo} selected={selected} openFile={openFile} />}
        />
      )}
    </Page>
  );
}
