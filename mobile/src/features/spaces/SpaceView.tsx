// What is in a space, on its page: its panels and its cards (Feed, Ideas, Goals). The panels show
// as cards (PanelTile: a title and the one thing each says, nothing running) until the person sets
// the space to Open; then small ones sit two up and an app runs right in its card.
import { Maximize2 } from "lucide-react-native";
import { type ReactNode, useContext, useEffect, useMemo, useRef, useState } from "react";
import { StyleSheet, View } from "react-native";
import { FeedBriefHeader, ItemCard } from "@/features/today/Today";
import { FollowingUp } from "@/features/today/FollowingUp";
import { GoalsList, openGoal } from "@/features/today/GoalWorkspace";
import { rankBoardItems } from "@/features/today/feedRanking";
import type { Bot, PanelView, SpaceSummary } from "@/link/types";
import { myself } from "@/features/chat/people";
import { useBots, useCan, useCapability, usePart } from "@/state/hooks";
import { ago } from "@/state/time";
import { offlineComputersNote } from "@/state/unified";
import { Badge, Blocks, BotAvatar, Button, Dot, EmptyState, lift, Loading, Mascot, PlainRows, radius, Segmented, space, T, Tap, TwoUp, useShape, useTheme } from "@/ui";
import { markItemSeen, markSeen, openNewPanel, openPanel, panelState, setSpaceOpen, usePanelSqliteSupported, useSeenMarks, useSpaceContent, useSpaceOpen } from "./data";
import { changedLine, changedSince, isApp, lastLine, panelRows } from "./logic";
import { PanelTile } from "./PanelTile";

const VIEWS: { value: "cards" | "open"; label: string }[] = [
  { value: "cards", label: "Cards" },
  { value: "open", label: "Open" },
];

function Card({ children, highlighted = false }: { children: ReactNode; highlighted?: boolean }) {
  const theme = useTheme();
  const { colors } = theme;
  if (useContext(PlainRows)) return <View style={{ flex: 1, minWidth: 0, paddingVertical: space.lg, gap: space.md, borderBottomWidth: highlighted ? 2 : StyleSheet.hairlineWidth, borderBottomColor: highlighted ? colors.accent : colors.line }}>{children}</View>;
  return (
    <View
      style={[
        {
          flex: 1,
          minWidth: 0,
          padding: space.lg,
          gap: space.md,
          borderRadius: radius.lg,
          backgroundColor: colors.surface,
          borderWidth: highlighted ? 2 : StyleSheet.hairlineWidth,
          borderColor: highlighted ? colors.accent : colors.line,
        },
        lift(theme),
      ]}
    >
      {children}
    </View>
  );
}

/** A panel in its space. Its heading opens it; an app panel runs right here. `half`: it shares its row with another small panel. */
export function PanelCard({
  panel,
  bot,
  changed,
  half,
  space: summary,
  hostLabel,
  highlighted = false,
}: {
  panel: PanelView;
  bot?: Bot;
  changed: boolean;
  half: boolean;
  space: SpaceSummary;
  hostLabel?: string;
  highlighted?: boolean;
}) {
  const { colors } = useTheme();
  const canUse = useCan("today", "use");
  const panelSqlite = usePanelSqliteSupported();
  const spaceId = summary.id;
  // An app keeps what people do in it: its state, and a way to change it for those who may act here.
  const state = isApp(panel) ? panelState(panel, summary, canUse, panelSqlite) : undefined;
  const last = lastLine(panel.last, ago);
  const open = () => {
    if (changed) markItemSeen(spaceId, panel.id, panel.updatedAt);
    openPanel(spaceId, panel.id);
  };
  const label = panel.title + (hostLabel ? ", on " + hostLabel : "") + (changed ? ", changed" : "") + ", open";
  return (
    <Card highlighted={highlighted}>
      {half ? (
        <Tap onPress={open} feel="select" sink={0.98} accessibilityLabel={label} style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 28 }}>
          <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
            <T variant="footnote" color="muted" numberOfLines={2}>
              {panel.title}
            </T>
            {!!hostLabel && (
              <T variant="caption" color="faint" numberOfLines={1}>
                {hostLabel}
              </T>
            )}
          </View>
          {changed && <Dot size={8} />}
        </Tap>
      ) : (
        <Tap onPress={open} feel="select" sink={0.99} accessibilityLabel={label} style={{ flexDirection: "row", alignItems: "center", gap: space.md }}>
          <BotAvatar bot={bot} size={32} badge={false} />
          <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
            <T variant="headline" numberOfLines={2} accessibilityRole="header">
              {panel.title}
            </T>
            <T variant="footnote" color="muted" numberOfLines={1}>
              {[bot?.name, hostLabel, "Updated " + ago(panel.updatedAt)].filter(Boolean).join(" · ")}
            </T>
          </View>
          {changed && <Dot size={8} />}
          {isApp(panel) && <Badge label="App" />}
          <Maximize2 size={16} color={colors.muted} strokeWidth={2.2} />
        </Tap>
      )}
      <Blocks blocks={panel.blocks} title={panel.title} state={state} />
      {!!last && (
        <T variant="footnote" color="faint" numberOfLines={2}>
          {last}
        </T>
      )}
    </Card>
  );
}

/**
 * A space's content, on its own page: being here counts as seen (its dots clear the next time). A
 * panel opened on its own loses its dot at once.
 */
export function SpaceView({
  space: summary,
  focusPanelKey,
  onFocusPanelY,
}: {
  space: SpaceSummary;
  focusPanelKey?: string;
  onFocusPanelY?: (y: number) => void;
}) {
  const { content, error, loading, retry } = useSpaceContent(summary.id);
  const allBots = useBots();
  const canCreate = useCan("today", "create");
  const bots = useMemo(() => new Map(allBots.map((bot) => [bot.id, bot])), [allBots]);
  const open = useSpaceOpen(summary.id);
  const rev = content?.rev;
  const [highlightedPanelId, setHighlightedPanelId] = useState<string | null>(null);
  const handledFocusRef = useRef("");
  const scrolledFocusRef = useRef("");
  const panelYRef = useRef<Map<string, number>>(new Map());
  useEffect(() => {
    // Seen once its content is on screen; again when it changes while the person is here.
    if (rev !== undefined) markSeen(summary.id);
  }, [rev, summary.id]);

  const panels = useMemo(() => (content?.panels ?? []).filter((panel) => !panel.hidden), [content]);
  useEffect(() => {
    if (!focusPanelKey || !content) return;
    const wanted = focusPanelKey.trim();
    if (!wanted) return;
    const token = `${summary.id}:${wanted}`;
    if (handledFocusRef.current === token) return;
    const target = panels.find((p) => p.key === wanted) ?? panels.find((p) => p.id === wanted);
    if (!target) return;
    handledFocusRef.current = token;
    scrolledFocusRef.current = "";
    setHighlightedPanelId(target.id);
    const knownY = panelYRef.current.get(target.id);
    if (knownY !== undefined && onFocusPanelY) {
      scrolledFocusRef.current = target.id;
      onFocusPanelY(knownY);
    }
    const timer = setTimeout(() => {
      setHighlightedPanelId((cur) => (cur === target.id ? null : cur));
    }, 3500);
    return () => clearTimeout(timer);
  }, [focusPanelKey, content, panels, summary.id, onFocusPanelY]);

  const recordRowLayout = (rowPanels: PanelView[], y: number) => {
    for (const p of rowPanels) {
      panelYRef.current.set(p.id, y);
      if (highlightedPanelId === p.id && scrolledFocusRef.current !== p.id && onFocusPanelY) {
        scrolledFocusRef.current = p.id;
        onFocusPanelY(y);
      }
    }
  };
  const [showFinished, setShowFinished] = useState(false);
  const visitKey = `${summary.id}:${showFinished ? "done" : "open"}`;
  const readSnapshotRef = useRef<{ key: string; map: Map<string, boolean> }>({ key: "", map: new Map() });
  if (readSnapshotRef.current.key !== visitKey) {
    readSnapshotRef.current = { key: visitKey, map: new Map() };
  }
  const doneCards = useMemo(
    () => (content?.cards ?? []).filter((card) => card.status !== "open").sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0)),
    [content],
  );
  const openCards = useMemo(() => {
    const now = Date.now();
    const raw = (content?.cards ?? []).filter((card) => card.status === "open" && !(card.snoozedUntil && card.snoozedUntil > now));
    const snapshot = readSnapshotRef.current.map;
    for (const card of raw) {
      if (!snapshot.has(card.id)) snapshot.set(card.id, Boolean(card.read));
    }
    const hasRankable = raw.some((card) => card.kind === "feed" || card.kind === "idea");
    if (hasRankable) {
      return rankBoardItems(raw, { now, readSnapshot: snapshot });
    }
    return [...raw].sort((a, b) => Number(snapshot.get(a.id) ?? a.read) - Number(snapshot.get(b.id) ?? b.read) || b.createdAt - a.createdAt);
  }, [content, visitKey]);
  const cards = showFinished ? doneCards : openCards;
  const isFeedSpace = summary.builtin === "feed";
  const isGoalsSpace = summary.builtin === "goals";
  const following = usePart("improvement");
  const showFollowing = isGoalsSpace && summary.mine && !summary.merged && !showFinished && !!following;
  const canGoalWorkspaces = useCapability("goal-workspaces-v1");
  const allSpaceGoals = useMemo(() => (content?.cards ?? []).filter((c) => c.kind === "goal"), [content]);
  const hasCardToggle = summary.builtin === "feed" || summary.builtin === "ideas" || summary.builtin === "goals" || doneCards.length > 0;
  // Host labels on panels are shown only when 2+ hosts contribute to this merged space.
  const panelHostCount = useMemo(() => new Set(panels.map((p) => p.hostId).filter(Boolean)).size, [panels]);
  const showPanelHosts = !!summary.merged && panelHostCount >= 2;
  const offlineNote = offlineComputersNote(content?.offlineCount ?? summary.merged?.offlineCount ?? 0);
  // What the read says was seen, and each panel opened on its own since.
  const seenAt = content?.seenAt ?? 0;
  const items = useSeenMarks((marks) => marks.items);
  const opened = useMemo(() => ({ ...content?.seenItems, ...items }), [content?.seenItems, items]);
  const me = myself(usePart("meta"));
  const changed = useMemo(() => changedSince(panels, seenAt, me, opened), [panels, seenAt, me, opened]);
  const line = changedLine(panels, seenAt, Date.now(), me, opened);
  const mayAdd = canCreate && (summary.can === "own" || summary.can === "edit");
  const { wide } = useShape();

  if (loading) return <Loading />;
  if (!content) return <EmptyState title={error ?? "Couldn't open this space."} action="Try again" onAction={retry} />;
  if (!panels.length && !cards.length && !isFeedSpace && !hasCardToggle)
    return (
      <View style={{ gap: space.md }}>
        {!!offlineNote && (
          <T variant="footnote" color="muted">
            {offlineNote}
          </T>
        )}
        <EmptyState art={<Mascot size={96} />} title={summary.builtin && summary.builtin !== "today" ? "Nothing here yet" : "Build your first panel"} action={mayAdd ? "Add panel" : undefined} onAction={mayAdd ? () => openNewPanel(summary.id) : undefined} />
      </View>
    );

  return (
    <View style={{ gap: space.md }}>
      {isFeedSpace && <FeedBriefHeader />}
      {(!!line || !!offlineNote) && (
        <T variant="footnote" color="muted">
          {[line, offlineNote].filter(Boolean).join(" · ")}
        </T>
      )}
      {panels.length > 0 && <Segmented options={VIEWS} value={open ? "open" : "cards"} onChange={(view) => setSpaceOpen(summary.id, view === "open")} />}
      {/* As cards: a small panel shares its row, any other has its own. With room, two rows side by side. */}
      {!open && (
        <TwoUp>
          {panelRows(panels).map((row) => (
            <View
              key={row.map((panel) => panel.id).join("+")}
              onLayout={(e) => recordRowLayout(row, e.nativeEvent.layout.y)}
              style={{ flexDirection: "row", gap: space.md }}
            >
              {row.map((panel) => (
                <PanelTile
                  key={panel.id}
                  panel={panel}
                  spaceId={summary.id}
                  bot={bots.get(panel.botId)}
                  changed={changed.has(panel.id)}
                  wide={row.length === 1 && panel.size !== "small"}
                  hostLabel={showPanelHosts ? panel.hostName : undefined}
                  highlighted={highlightedPanelId === panel.id}
                />
              ))}
              {/* A small panel alone in its row keeps a card's width. */}
              {row.length === 1 && row[0].size === "small" && <View style={{ flex: 1 }} />}
            </View>
          ))}
        </TwoUp>
      )}
      {/* Open, with room: two panels to a row whatever their size (an even split at the Duo's fold); small ones share a row otherwise. */}
      {open && <TwoUp>
        {wide
          ? panels.map((panel) => (
              <View key={panel.id} onLayout={(e) => recordRowLayout([panel], e.nativeEvent.layout.y)}>
                <PanelCard
                  panel={panel}
                  bot={bots.get(panel.botId)}
                  changed={changed.has(panel.id)}
                  half={false}
                  space={summary}
                  hostLabel={showPanelHosts ? panel.hostName : undefined}
                  highlighted={highlightedPanelId === panel.id}
                />
              </View>
            ))
          : panelRows(panels).map((row) => (
              <View
                key={row.map((panel) => panel.id).join("+")}
                onLayout={(e) => recordRowLayout(row, e.nativeEvent.layout.y)}
                style={{ flexDirection: "row", gap: space.md }}
              >
                {row.map((panel) => (
                  <PanelCard
                    key={panel.id}
                    panel={panel}
                    bot={bots.get(panel.botId)}
                    changed={changed.has(panel.id)}
                    half={row.length > 1}
                    space={summary}
                    hostLabel={showPanelHosts ? panel.hostName : undefined}
                    highlighted={highlightedPanelId === panel.id}
                  />
                ))}
              </View>
            ))}
      </TwoUp>}
      {showFollowing && <FollowingUp bots={allBots} goals={allSpaceGoals} openGoal={openGoal} />}
      {!panels.length && !cards.length && !showFollowing && (
        <EmptyState
          art={<Mascot size={96} />}
          title={showFinished ? "Nothing finished yet" : summary.builtin && summary.builtin !== "today" ? "Nothing here yet" : "Build your first panel"}
          action={!showFinished && mayAdd ? "Add panel" : undefined}
          onAction={!showFinished && mayAdd ? () => openNewPanel(summary.id) : undefined}
        />
      )}
      {isGoalsSpace && canGoalWorkspaces ? (
        <GoalsList
          items={cards}
          allGoals={allSpaceGoals}
          bots={bots}
          showFinished={showFinished}
          showHostLabel={Boolean(summary.merged)}
          spaceId={summary.id}
          onGoalSeen={(card) => {
            if (!showFinished && content.seenItems && card.updatedAt > Math.max(seenAt, opened[card.id] ?? 0)) {
              markItemSeen(summary.id, card.id, card.updatedAt);
            }
          }}
        />
      ) : (
        cards.length > 0 && (
          <TwoUp>
            {cards.map((card) => (
              // A computer that keeps single marks (`seenItems`) is told each card the person saw.
              <ItemCard
                key={card.id}
                item={card}
                bot={bots.get(card.botId)}
                hostLabel={summary.merged ? card.hostName : undefined}
                onSeen={!showFinished && content.seenItems && card.updatedAt > Math.max(seenAt, opened[card.id] ?? 0) ? () => markItemSeen(summary.id, card.id, card.updatedAt) : undefined}
              />
            ))}
          </TwoUp>
        )
      )}
      {hasCardToggle && (
        <Button
          title={showFinished ? "Show open" : "Show finished"}
          variant="ghost"
          size="sm"
          onPress={() => setShowFinished(!showFinished)}
          style={{ alignSelf: "center" }}
        />
      )}
    </View>
  );
}
