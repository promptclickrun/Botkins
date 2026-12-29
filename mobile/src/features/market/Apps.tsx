// Connect apps uses the selected computer's catalog. Account setup and changes still go through
// the tool sheet, including review, consent, sign-in and the older single-account workflow.
import { router, Stack, useIsFocused } from "expo-router";
import { Monitor, Search, X } from "lucide-react-native";
import { useMemo, useState } from "react";
import { ScrollView, View } from "react-native";
import { DuoBar } from "@/features/chat/DuoWork";
import { MEASURE } from "@/features/face/layout/geometry";
import { leaveFacePage } from "@/features/face/navigation";
import type { McpCatalogEntry } from "@/link/types";
import { useCan, useHostMember, usePart } from "@/state/hooks";
import { Button, Chip, Glass, Group, IconButton, IconTile, LiquidSearchField, Page, radius, Row, space, T, Tap, useShape, useTheme } from "@/ui";
import { workSlots } from "@/ui/duoLayout";
import { accountGroups, accountInfo, appConnected } from "../../../../desktop/src/shared/appAccounts";
import { BrandIcon } from "./art";
import { appChips, appsBlocks, entryState, findsComposio } from "./catalog";
import { ComposioRow, FeaturedAppCard, SectionHead, Shelf, toolHref } from "./catalogParts";
import { loadMcpCatalog, useMcpCatalog } from "./data";
import { RowSkeleton } from "./parts";

function AppRow({ entry, owner, canAdd, accounts }: { entry: McpCatalogEntry; owner: boolean; canAdd: boolean; accounts: boolean }) {
  const { colors, control } = useTheme();
  const open = () => router.push(toolHref(entry.id));
  const groups = accounts ? accountGroups(entry.accounts, owner) : [];
  const legacy = !accounts && entryState(entry);
  const add = !entry.added && !groups.length && canAdd;
  const action = add ? "Connect" : canAdd ? "Manage" : "View";
  return (
    <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: space.md, paddingVertical: space.md }}>
      <Tap onPress={open} hitSlop={0} style={{ flexDirection: "row", alignItems: "center", gap: space.md, flexBasis: 190, flexGrow: 1, flexShrink: 1, minHeight: 48 }}>
        <BrandIcon id={entry.id} name={entry.name} size={42} />
        <View style={{ flex: 1, minWidth: 0, gap: space.xs }}>
          <T variant="headline">{entry.name}</T>
          <T variant="subhead" color="muted" numberOfLines={2}>{entry.description}</T>
          {legacy && <T variant="footnote" color={legacy.attention ? "warning" : "muted"}>{legacy.line}</T>}
          {groups.map(group => group.accounts.map(account => {
            const { name, status, attention } = accountInfo(entry, account, owner);
            return <T key={account.serverId} variant="footnote" color={attention ? "warning" : "muted"}>{group.title} · {name} · {status}</T>;
          }))}
        </View>
      </Tap>
      <Tap accessibilityLabel={action + " " + entry.name} hitSlop={0} feel="select"
        onPress={add && accounts ? () => router.push({ pathname: "/market/tool", params: { id: entry.id, add: "1" } }) : open}
        style={{ marginStart: "auto", minHeight: 48, justifyContent: "center", maxWidth: "100%" }}>
        <View style={{ borderRadius: radius.pill, backgroundColor: colors.surface, paddingHorizontal: space.lg, paddingVertical: space.xs, minHeight: control.chip, justifyContent: "center" }}>
          <T variant="subhead" weight="600" center>{action}</T>
        </View>
      </Tap>
    </View>
  );
}

export default function Apps() {
  const [query, setQuery] = useState("");
  const [search, setSearch] = useState(false);
  const [picked, setPicked] = useState("all");
  const [onlyConnected, setOnlyConnected] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [ready, setReady] = useState(false);
  const { supported, allowed, accounts, catalog, error } = useMcpCatalog();
  const member = useHostMember();
  const canUse = useCan("mcp", "use");
  const canManage = useCan("mcp", "manage");
  const mac = usePart("meta")?.platform === "darwin" && !member;
  const direct = supported && allowed;
  const entries = useMemo(() => catalog?.entries ?? [], [catalog]);
  const connected = useMemo(() => entries.filter(appConnected), [entries]);
  const shown = onlyConnected ? connected : entries;
  const chips = useMemo(() => appChips(entries), [entries]);
  const chip = chips.some(item => item.key === picked) ? picked : "all";
  const blocks = useMemo(() => appsBlocks(shown, { mac, query, category: chip, featured: !accounts })
    .filter(block => !onlyConnected || block.kind === "category"), [shown, mac, query, chip, onlyConnected, accounts]);
  const narrowed = !!query.trim() || chip !== "all" || onlyConnected;
  const shape = useShape();
  const focused = useIsFocused();
  const slots = focused && shape.hasWorkRail ? workSlots(shape.viewport.height) : 0;
  const onRail = ready && slots > 0;
  const searchOnRail = onRail && slots > 1;

  const reload = async () => {
    if (!direct) return;
    setRefreshing(true);
    try { await loadMcpCatalog(); } finally { setRefreshing(false); }
  };
  const clear = () => {
    setQuery("");
    setPicked("all");
    setOnlyConnected(false);
  };
  const toggleSearch = () => {
    setQuery("");
    setSearch(!search);
  };
  const searchLabel = search ? "Close search" : "Search apps";
  const count = connected.length + " connected";
  return <>
    {slots > 0 && <DuoBar actions={[
      { key: "close", label: "Close apps", symbol: "xmark", value: "" },
      ...(slots > 1 && direct ? [{ key: "search", label: searchLabel, symbol: "magnifyingglass", value: "", pinned: "yes" as const }] : []),
    ]} pick={key => key === "close" ? leaveFacePage() : toggleSearch()} onReady={setReady} />}
    <Page keyboard contentStyle={{ maxWidth: MEASURE, alignSelf: "center", width: "100%" }} onRefresh={direct ? reload : undefined} refreshing={refreshing}
      viewKey={JSON.stringify([query, chip, onlyConnected])}
      pinned={direct && search && <LiquidSearchField autoFocus value={query} onChangeText={text => setQuery(text.slice(0, 200))} placeholder="Search apps"
        style={{ maxWidth: MEASURE - 2 * space.xl, alignSelf: "center", width: "100%" }} />}>
      <Stack.Screen options={{
        title: "Connect apps",
        headerLeft: onRail ? () => <></> : undefined,
        headerRight: direct ? () => <>
          {!!catalog && <Tap accessibilityLabel={count + (connected.length === 1 ? " app" : " apps")} accessibilityState={{ selected: onlyConnected }}
            accessibilityHint={onlyConnected ? "Show all apps" : "Show connected apps"} feel="select" hitSlop={0}
            onPress={() => setOnlyConnected(!onlyConnected)}>
            <Glass interactive style={{ minHeight: 48, borderRadius: radius.pill, paddingHorizontal: space.lg, flexDirection: "row", alignItems: "center", gap: space.xs }}>
              <T variant="subhead" weight="600">{count}{onlyConnected ? " ×" : ""}</T>
            </Glass>
          </Tap>}
          {!searchOnRail && <IconButton variant="glass" size={48} label={searchLabel} icon={search ? X : Search} onPress={toggleSearch} />}
        </> : undefined,
      }} />
      {direct && chips.length > 1 && (
        <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ marginHorizontal: -space.xl }} contentContainerStyle={{ paddingHorizontal: space.xl, paddingVertical: space.xs, gap: space.sm }}>
          {chips.map(item => <Chip key={item.key} label={item.label} selected={item.key === chip} onPress={() => setPicked(item.key)} />)}
        </ScrollView>
      )}
      {direct && !catalog && !error && <RowSkeleton rows={5} />}
      {direct && !!error && <Group><Row title="The apps didn't load" tone="accent" value="Try again" onPress={() => void loadMcpCatalog()} /></Group>}
      {!direct && <T variant="subhead" color="muted">{!allowed ? "You don’t have access to apps on this computer." : "Update the app on your computer to add apps from here."}</T>}
      {direct && !!catalog && narrowed && !blocks.some(block => block.kind === "category") && (onlyConnected || chip !== "all" || !findsComposio(query)) && (
        <View style={{ alignItems: "center", gap: space.md, paddingVertical: space.huge }}>
          <T variant="subhead" color="muted" center>{onlyConnected && !connected.length ? "No connected apps" : "No apps match"}</T>
          <Button title="Show all apps" variant="secondary" size="sm" onPress={clear} />
        </View>
      )}
      {blocks.map(block => {
        if (block.kind === "mac") return <Group key="mac">
          <Row leading={<IconTile icon={Monitor} size={36} />} title="On your Mac" subtitle="Mail and Messages" chevron onPress={() => router.push("/tools/device")} />
        </Group>;
        if (block.kind === "composio") return <Group key="composio"><ComposioRow /></Group>;
        if (block.kind === "featured") return <View key="featured">
          <SectionHead title="Featured" />
          <Shelf gap={space.md}>{block.entries.map(entry => <FeaturedAppCard key={entry.id} entry={entry} />)}</Shelf>
        </View>;
        return <View key={block.id}>
          <SectionHead title={block.name} />
          {block.entries.map(entry => <AppRow key={entry.id} entry={entry} owner={!member} accounts={accounts} canAdd={accounts ? canUse : !member && canManage} />)}
        </View>;
      })}
    </Page>
  </>;
}
