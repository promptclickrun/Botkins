// The open chat's list. It runs oldest to newest and rests at its end; only the rows near the
// screen are mounted, each in a place the list reuses for rows of the same type; it follows its end
// while the reader is there and holds what shows when they are not; earlier pages come in above
// without moving it; and it stays hidden until it has landed, so a chat never opens mid-scroll.
// feedModel.ts has the rules as plain functions, useFeedItems.ts the rows, FeedTouch.tsx the gestures.
//
// The architecture is T3 Code's thread feed (apps/mobile/src/features/threads/ThreadFeed.tsx, MIT;
// see THIRD-PARTY-NOTICES.txt): the same list library and the same settings for it. Two things T3
// Code patches in that library are not in the version here, so this file never asks the list for
// its state while it scrolls (the distance from the end comes from the scroll event itself) and
// keeps the room for the bar as the content's own padding, not as an inset.
import { LegendList, type LegendListRef, type LegendListRenderItemProps } from "@legendapp/list/react-native";
import { type ComponentRef, memo, type ReactNode, type Ref, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, type NativeScrollEvent, type NativeSyntheticEvent, Platform, View } from "react-native";
import { ScrollViewMarker } from "react-native-screens/experimental";
import { createStore } from "zustand/vanilla";
import { space, T, Tap, useTheme } from "@/ui";
import { useScrollGate } from "@/ui/useScrollGate";
import { MEASURE } from "@/features/face/layout/geometry";
import { FeedWidth } from "./feedLook";
import { ChatMotion } from "@/ui/chatMotion";
import { continuesPerson, createFeedLanding, FEED, FEED_FOLLOW, FEED_FOLLOW_THRESHOLD, feedFixedSize, feedItemType, type FeedRow, foldShift, fromEnd, holdsCard, keptCardRows, placeAfterFold, wantsEarlierPage } from "./feedModel";
import { FeedTouch } from "./FeedTouch";
import { Ripple } from "./Ripple";
import { type ChatPosition, type createChatViewport, FOLLOW_LATEST_SLOP, latestMessageKeys, shouldResumeLatest } from "./scroll";

/** Extra clearance above the bottom dock so the latest message rests clear of the progressive frost feather. */
export const FADE_EDGE = 14;
/** Rows are measured again well within this after the width last changed. */
const REFLOW_MS = 180;
const HOLD_BOTH = { data: true, size: true } as const;
const VIEWABILITY = { viewAreaCoveragePercentThreshold: 0 } as const;
const NO_EDGES = { top: "hidden", bottom: "hidden", left: "hidden", right: "hidden" } as const;
const ROW = { paddingBottom: FEED.GAP } as const;
const FOOTER = { paddingBottom: FEED.GAP } as const;
const keyOf = (row: FeedRow) => row.key;
const NONE_TOUCHED: ReadonlySet<string> = new Set();
const NONE_IN_VIEW: readonly string[] = [];

/** A fold that opened or closed: where its line was and is, and where its end is, in the window. */
export type FeedFoldHold = (place: { was: number; top: number; bottom: number }) => void;

/** A reading place that survives lines wrapping again: a row, and how far into it (0 to 1). */
export type FeedPlace = { key: string; into: number };

export type ChatFeedHandle = {
  /** Go to the newest message and follow it from there. */
  toEnd: (animated?: boolean) => void;
  /** Go to a row: `place` 0 puts its top at the top of the list (less `offset`), 0.5 its middle in the middle. False when the row isn't in the list. */
  toRow: (key: string, place: number, options?: { offset?: number; animated?: boolean }) => boolean;
  holdFold: FeedFoldHold;
  /** How far the list is from its end, and where its frame is in the window. */
  where: () => { fromEnd: number; top: number; height: number };
  /** The row at the top of what shows and how far into it, or nothing while the list follows its end. */
  place: () => FeedPlace | undefined;
};

export type ChatFeedProps = {
  ref?: Ref<ChatFeedHandle>;
  rows: readonly FeedRow[];
  /** Present for the turn, independent of which rows the timeline currently has. */
  ripple?: "active" | "still" | "offline";
  /** What goes with Ripple at the end of the list: its log above it, or the words shown while offline (LiveSegment.tsx). */
  work?: (ripple: ReactNode) => ReactNode;
  /** Draws a row. It must be the same function from one render to the next unless what rows are handed changed: then every mounted row is asked again. */
  renderRow: (row: FeedRow, continues: boolean) => ReactNode;
  /** This phone's own person: a message right after another by someone else shows no name again. */
  me: string;
  viewport: ReturnType<typeof createChatViewport>;
  /** What floats over the list's ends: the bar and banners at the top, the message box at the bottom (`dock` at rest, `bottom` with the status line). */
  room: { top: number; dock: number; bottom: number };
  position: ChatPosition;
  onPosition: (position: ChatPosition) => void;
  /** Messages before the ones held: there are some, they are on their way, ask for them. */
  earlier: boolean;
  cleared?: { label: string; show: () => void };
  loadingEarlier: boolean;
  onEarlier: () => void;
  /** The chat was opened on one message: the list lands there, and going there loads its own pages. */
  jumping: boolean;
  /** The reading place of a screen that was made again. The list lands there. */
  resume?: FeedPlace;
  /** The tallest one line of a turn's activity row can be (its type's line height at the phone's text size). */
  activityLine: number;
};

/**
 * The list draws a row again only when its item changed; the row inside draws again only when what
 * it is handed did. A row that holds a card says when a finger lands on it: from then on the list
 * keeps it mounted (`keptCardRows`), so what the person entered there is not lost by scrolling away.
 */
const FeedCell = memo(function FeedCell({ row, continues, renderRow, onTouch }: { row: FeedRow; continues: boolean; renderRow: ChatFeedProps["renderRow"]; onTouch: (key: string) => void }) {
  return (
    <View style={ROW} onTouchStart={holdsCard(row) ? () => onTouch(row.key) : undefined}>
      {renderRow(row, continues)}
    </View>
  );
});

export function ChatFeed({ ref, rows, ripple, work, renderRow, me, viewport, room, position, onPosition, earlier, cleared, loadingEarlier, onEarlier, jumping, resume, activityLine }: ChatFeedProps) {
  const list = useRef<LegendListRef>(null);
  const box = useRef<ComponentRef<typeof View>>(null);
  const [shown, setShown] = useState(false);
  // The list's own width. Lines stop at a comfortable measure, and the rest is its side padding.
  const [outer, setOuter] = useState(0);
  const side = Math.max(space.xl, Math.floor((outer - MEASURE) / 2));
  const width = Math.max(0, Math.floor(outer - 2 * side));
  // A fold is being opened or closed while the list was following its end: it stops following until that settled.
  const [holding, setHolding] = useState(false);
  // Where the list is, from its own scroll events: nothing here draws, so nothing is asked of the list while it scrolls.
  // `footer`: how tall the working footer is (Ripple's row, and the turn's work when it is open above it), kept out of state so a growing trail never draws the list.
  const [now] = useState(() => ({ offset: 0, viewport: 0, content: 0, at: 0, speed: 0, top: 0, height: 0, shown: false, unmeasured: [] as string[], footer: FEED.RIPPLE_HEIGHT as number }));
  // The first show (feedModel.ts). Made with the mounted list, so its time limit runs for as long as the list is there.
  const landing = useRef<ReturnType<typeof createFeedLanding> | null>(null);
  const settle = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => {
    const made = createFeedLanding(() => {
      now.shown = true;
      setShown(true);
    });
    landing.current = made;
    return () => {
      made.dispose();
      landing.current = null;
      clearTimeout(settle.current);
    };
  }, [now]);
  const held = useRef({ rows, room, position, onPosition, earlier, loadingEarlier, onEarlier, jumping });
  useEffect(() => {
    held.current = { rows, room, position, onPosition, earlier, loadingEarlier, onEarlier, jumping };
  });
  const { latest } = viewport;
  // The chat cache and the boot cache don't write while this list scrolls (scrollGate.ts).
  const scrollGate = useScrollGate();

  const far = () => fromEnd(now);
  // The footer can be inside the list but behind the floating composer. Only ChatMotion subscribes,
  // and only crossing the visible boundary publishes anything. No measurement while scrolling.
  const [rippleInView] = useState(() => createStore<boolean>(() => false));
  const bottomPadding = Math.max(0, FADE_EDGE + room.dock - FEED.GAP);
  const checkRipple = useCallback((distance: number) => {
    const bottom = now.viewport + distance - bottomPadding - FEED.GAP;
    const visible = now.content > 0 && bottom - FEED.RIPPLE_HEIGHT >= room.top && bottom <= now.viewport - room.bottom;
    if (rippleInView.getState() !== visible) rippleInView.setState(visible, true);
  }, [now, bottomPadding, room.top, room.bottom, rippleInView]);
  useLayoutEffect(() => {
    if (!ripple || !shown) return;
    checkRipple(fromEnd(now));
  }, [ripple, shown, now, checkRipple]);
  const read = ({ contentOffset, contentSize, layoutMeasurement }: NativeScrollEvent) => {
    const at = Date.now();
    const elapsed = at - now.at;
    // Points a second toward the top: a fast scroll asks for the page before sooner.
    now.speed = elapsed > 0 && elapsed < 400 && contentSize.height === now.content ? Math.max(0, ((now.offset - contentOffset.y) / elapsed) * 1000) : 0;
    Object.assign(now, { at, offset: contentOffset.y, content: contentSize.height, viewport: layoutMeasurement.height });
    const distance = far();
    if (ripple) checkRipple(distance);
    return distance;
  };
  const askEarlier = useCallback(() => {
    const props = held.current;
    if (wantsEarlierPage({ offset: now.offset, viewport: now.viewport, content: now.content, speed: now.speed, hasEarlier: props.earlier, loading: props.loadingEarlier, settling: !now.shown, jumping: props.jumping })) props.onEarlier();
  }, [now]);
  const finishDrag = (distance: number, coasting = false) => {
    if (!shouldResumeLatest({ position: held.current.position, offset: distance, coasting })) return;
    held.current.onPosition("latest");
    // The list follows from its end itself: it is taken the last few points there.
    void list.current?.scrollToEnd({ animated: distance > FEED.LANDED_WITHIN });
  };

  // The newest message and what is under it: once the reader has scrolled all of it behind the
  // message box, the way back shows (scroll.ts). Their heights are the list's own measurements.
  const last = rows.at(-1);
  const newest = useMemo(() => latestMessageKeys(rows, last?.kind === "pending" ? last.message.clientMessageId : undefined), [rows, last]);
  const newestKey = newest.join("\n");
  // The list says a row's height only when it differs from what it had guessed (`onItemSizeChanged`):
  // a new row exactly as tall as the guess, such as one more one-line message, is never announced.
  // So the newest rows not measured yet are read from the list's own measurements, here and then as
  // the list draws and scrolls, until each is known. (Only while one is missing: the list is not
  // asked for its state on every scroll event.)
  const measureNewest = useCallback(() => {
    if (!now.unmeasured.length) return;
    const sizes = list.current?.getState().sizes;
    if (!sizes) return;
    now.unmeasured = now.unmeasured.filter((key) => {
      const size = sizes.get(key);
      if (size === undefined) return true;
      latest.measure(key, Math.max(0, size - FEED.GAP));
      return false;
    });
  }, [now, latest]);
  const trackNewest = useCallback(() => {
    const keys = newestKey ? newestKey.split("\n") : [];
    latest.track(keys, FADE_EDGE + Math.max(0, keys.length - 1) * FEED.GAP + (ripple ? now.footer + FEED.GAP : 0));
    return keys;
  }, [latest, newestKey, now, ripple]);
  useLayoutEffect(() => {
    now.unmeasured = trackNewest();
    measureNewest();
  }, [now, trackNewest, measureNewest]);

  // A turn that closes folds its updates. If they were all the reader could see, go to their line.
  const drawn = useRef({ rows, inView: NONE_IN_VIEW });
  useLayoutEffect(() => {
    const { rows: before, inView } = drawn.current;
    drawn.current.rows = rows;
    if (before === rows || held.current.position === "latest" || !now.shown) return;
    const key = placeAfterFold(before, rows, inView);
    const index = key ? rows.findIndex((row) => row.key === key) : -1;
    if (index >= 0) void list.current?.scrollToIndex({ index, viewPosition: 0, viewOffset: held.current.room.top, animated: false });
  }, [rows, now]);

  // Earlier messages: asked for once the list has landed, as the reader nears the top, and again a
  // moment after a page arrived if they are still near it.
  useEffect(() => {
    if (!shown) return;
    const timer = setTimeout(askEarlier, 160);
    return () => clearTimeout(timer);
  }, [shown, earlier, loadingEarlier, rows.length, askEarlier]);
  // The message box grew or shrank under a list that follows its end: the end stays in view.
  useEffect(() => {
    if (now.shown && held.current.position === "latest") void list.current?.scrollToEnd({ animated: false });
  }, [room.dock, now]);

  const holdFold = useCallback<FeedFoldHold>(({ was, top, bottom }) => {
    const props = held.current;
    const shift = foldShift({ was, top, bottom, box: { top: now.top + props.room.top, height: now.height - props.room.top - props.room.bottom } });
    const following = props.position === "latest";
    if (Math.abs(shift) < 1 && !following) return;
    // A list following its end would take the fold's line with it as the row grows. It stops for a
    // moment, the line is put where it was tapped, and then the list follows again if that left it
    // at its end, or the reader's place is theirs.
    if (following) setHolding(true);
    void list.current?.scrollToOffset({ offset: Math.max(0, now.offset - shift), animated: false });
    if (!following) return;
    clearTimeout(settle.current);
    settle.current = setTimeout(() => {
      setHolding(false);
      const state = list.current?.getState();
      if (!state) return;
      if (Math.max(0, state.contentLength - state.scrollLength - state.scroll) <= FOLLOW_LATEST_SLOP) void list.current?.scrollToEnd({ animated: false });
      else held.current.onPosition("history");
    }, 240);
  }, [now]);

  // A fold or a turn wraps every line again. The reader's place is the row at the top of what shows and
  // how far into it they are: the first change remembers it, and it is put back once the rows have settled.
  const place = useRef<{ key: string; into: number; timer?: ReturnType<typeof setTimeout> } | null>(null);
  const dropPlace = useCallback(() => {
    clearTimeout(place.current?.timer);
    place.current = null;
  }, []);
  useEffect(() => dropPlace, [dropPlace]);
  const readPlace = (): FeedPlace | undefined => {
    const state = list.current?.getState();
    if (!state || held.current.position === "latest") return undefined;
    const line = state.scroll + held.current.room.top;
    const key = held.current.rows.find((row) => (state.positionByKey(row.key) ?? 0) + (state.sizes.get(row.key) ?? 0) > line)?.key;
    if (key === undefined) return undefined;
    return { key, into: Math.max(0, line - (state.positionByKey(key) ?? 0)) / Math.max(1, state.sizes.get(key) ?? 1) };
  };
  const goToPlace = ({ key, into }: FeedPlace) => {
    const state = list.current?.getState();
    const top = state?.positionByKey(key);
    if (!state || top === undefined) return;
    void list.current?.scrollToOffset({ offset: Math.max(0, top + into * (state.sizes.get(key) ?? 0) - held.current.room.top), animated: false });
  };
  const keepPlace = () => {
    const state = list.current?.getState();
    if (!state || !now.shown) return;
    if (!place.current) place.current = readPlace() ?? { key: "", into: 0 };
    const mine = place.current;
    clearTimeout(mine.timer);
    mine.timer = setTimeout(() => {
      place.current = null;
      if (mine.key) goToPlace(mine);
      else void list.current?.scrollToEnd({ animated: false });
    }, REFLOW_MS);
  };

  useImperativeHandle(ref, () => ({
    toEnd: (animated = false) => void list.current?.scrollToEnd({ animated }),
    toRow(key, place, options) {
      const index = held.current.rows.findIndex((row) => row.key === key);
      if (index < 0) return false;
      landing.current?.elsewhere();
      void list.current?.scrollToIndex({ index, viewPosition: place, viewOffset: options?.offset ?? 0, animated: options?.animated ?? false });
      return true;
    },
    holdFold,
    place: readPlace,
    where: () => ({ fromEnd: far(), top: now.top, height: now.height }),
  }));

  // Rows with a card that stay mounted out of view: the newest few, and any the person touched
  // (feedModel.ts). The list is keyed by its chat, so this starts empty for each chat.
  const [touched, setTouched] = useState(NONE_TOUCHED);
  const touch = useCallback((key: string) => setTouched((held) => (held.has(key) ? held : new Set(held).add(key))), []);
  const keptKey = useMemo(() => keptCardRows(rows, touched).join("\n"), [rows, touched]);
  const always = useMemo(() => (keptKey ? { keys: keptKey.split("\n") } : undefined), [keptKey]);

  const extra = useMemo(() => ({ renderRow, activityLine }), [renderRow, activityLine]);
  const renderItem = useCallback(
    // Reading the row's place has the list ask again when the place changes (an earlier page arrived): who came before it may have, too.
    ({ item, index, data, extraData }: LegendListRenderItemProps<FeedRow>) => <FeedCell row={item} continues={continuesPerson(index > 0 ? data[index - 1] : undefined, item, me)} renderRow={(extraData as typeof extra).renderRow} onTouch={touch} />,
    [me, touch],
  );
  const fixed = useCallback((row: FeedRow) => feedFixedSize(row, activityLine), [activityLine]);
  const padding = useMemo(() => ({
    paddingHorizontal: side,
    // The room for the bar and the message box is the content's own padding. A row's own space
    // under it (FEED.GAP) is part of the clearance over the message box.
    paddingTop: space.lg + room.top,
    paddingBottom: bottomPadding,
  }), [room.top, bottomPadding, side]);

  return (
    <View
      ref={box}
      collapsable={false}
      style={{ flex: 1 }}
      onLayout={(event) => {
        now.viewport = event.nativeEvent.layout.height;
        if (ripple) checkRipple(far());
        const across = Math.floor(event.nativeEvent.layout.width);
        if (across !== outer) {
          if (outer) keepPlace();
          setOuter(across);
        }
        box.current?.measureInWindow((_x, top, _width, height) => Object.assign(now, { top, height }));
      }}
    >
      <ChatMotion active={shown && ripple === "active"} inView={rippleInView}>
      <FeedWidth.Provider value={width}>
        <FeedTouch>
          <EdgeFree>
            <LegendList<FeedRow>
              ref={list}
              // UIKit treats empty navigation-bar space as a scroll-to-top target too.
              // Opt out on the transcript itself, including sheets and split panes.
              scrollsToTop={false}
              data={rows}
              extraData={extra}
              renderItem={renderItem}
              keyExtractor={keyOf}
              getItemType={feedItemType}
              getFixedItemSize={fixed}
              estimatedItemSize={FEED.ESTIMATED_ROW}
              drawDistance={FEED.DRAW_DISTANCE}
              alwaysRender={always}
              alignItemsAtEnd
              initialScrollAtEnd
              // A reply shown from its beginning stays there until the next turn; a fold being held stays where it was tapped.
              maintainScrollAtEnd={position === "completion" || holding ? false : FEED_FOLLOW}
              maintainScrollAtEndThreshold={FEED_FOLLOW_THRESHOLD}
              // Earlier pages and rows that grow above the reader don't move what is on screen.
              maintainVisibleContentPosition={HOLD_BOTH}
              viewabilityConfig={VIEWABILITY}
              onViewableItemsChanged={(info) => {
                measureNewest();
                drawn.current.inView = info.viewableItems.map(({ key }) => key);
                viewport.onViewableItemsChanged(info);
              }}
              onItemSizeChanged={({ itemKey, size }) => latest.measure(itemKey, Math.max(0, size - FEED.GAP))}
              onContentSizeChange={ripple ? (_width, height) => {
                // Content can grow below a stationary reader without a scroll event. Retain the
                // new size across a sheet or fold, even if the turn was hidden at the time.
                now.content = height;
                checkRipple(far());
              } : undefined}
              onReady={() => {
                const state = list.current?.getState();
                if (state) Object.assign(now, { offset: state.scroll, content: state.contentLength, viewport: state.scrollLength });
                if (ripple) checkRipple(far());
                landing.current?.ready(state ? far() : undefined);
                if (held.current.jumping) landing.current?.elsewhere();
                else if (resume) {
                  // Its row is drawn first, then measured, then put where it was.
                  const index = held.current.rows.findIndex((row) => row.key === resume.key);
                  if (index < 0) return;
                  landing.current?.elsewhere();
                  void list.current?.scrollToIndex({ index, animated: false });
                  place.current = { ...resume, timer: setTimeout(() => {
                    place.current = null;
                    goToPlace(resume);
                  }, REFLOW_MS) };
                }
              }}
              onScroll={(event: NativeSyntheticEvent<NativeScrollEvent>) => {
                measureNewest();
                const distance = read(event.nativeEvent);
                viewport.scrolled(distance);
                landing.current?.moved(distance);
                askEarlier();
                scrollGate.renew();
              }}
              scrollEventThrottle={16}
              onScrollBeginDrag={({ nativeEvent }) => {
                scrollGate.onScrollBeginDrag();
                dropPlace();
                latest.beginDrag(read(nativeEvent));
                viewport.timeline.beginDrag();
                held.current.onPosition("history");
              }}
              onScrollEndDrag={({ nativeEvent }) => {
                scrollGate.onScrollEndDrag();
                const distance = read(nativeEvent);
                const target = nativeEvent.targetContentOffset;
                const coasts = target ? Math.abs(target.y - nativeEvent.contentOffset.y) > 0.5 : !!nativeEvent.velocity?.y;
                latest.endDrag(distance, coasts);
                viewport.timeline.endDrag(coasts);
                finishDrag(distance, coasts);
              }}
              onMomentumScrollBegin={() => {
                scrollGate.onMomentumScrollBegin();
                viewport.timeline.beginMomentum();
              }}
              onMomentumScrollEnd={({ nativeEvent }) => {
                scrollGate.onMomentumScrollEnd();
                const distance = read(nativeEvent);
                latest.scrolled(distance);
                latest.endMomentum();
                viewport.timeline.endMomentum();
                finishDrag(distance);
              }}
              // Hidden until it has landed at its end (feedModel.ts): a chat never opens mid-scroll.
              style={{ flex: 1, opacity: shown ? 1 : 0 }}
              // Nobody can see it yet: it takes no touch and VoiceOver finds nothing in it.
              pointerEvents={shown ? "auto" : "none"}
              accessibilityElementsHidden={!shown}
              importantForAccessibility={shown ? "auto" : "no-hide-descendants"}
              contentContainerStyle={padding}
              keyboardShouldPersistTaps="handled"
              keyboardDismissMode="interactive"
              contentInsetAdjustmentBehavior="never"
              showsVerticalScrollIndicator={false}
              ListFooterComponent={ripple ? (
                <View style={FOOTER} onLayout={(event) => {
                  const height = Math.round(event.nativeEvent.layout.height) - FEED.GAP;
                  if (height <= 0 || height === now.footer) return;
                  now.footer = height;
                  trackNewest();
                }}>
                  {work ? work(<Ripple />) : <Ripple />}
                </View>
              ) : null}
              ListHeaderComponent={cleared ? <ClearDivider {...cleared} /> : earlier || loadingEarlier ? <EarlierMessages loading={loadingEarlier} onPress={onEarlier} /> : null}
            />
          </EdgeFree>
        </FeedTouch>
      </FeedWidth.Provider>
      </ChatMotion>
    </View>
  );
}

function ClearDivider({ label, show }: { label: string; show: () => void }) {
  const { colors } = useTheme();
  return <View style={{ alignItems: "center", borderTopWidth: 1, borderTopColor: colors.sunken, paddingTop: space.sm }}>
    <T variant="footnote" color="muted">{label}</T>
    <Tap onPress={show} accessibilityLabel="Show earlier messages" style={{ justifyContent: "center", minHeight: 44 }}>
      <T variant="footnote" weight="600">Show earlier messages</T>
    </Tap>
  </View>;
}

/**
 * The top of a chat with messages before the ones held. They load by themselves as the reader
 * nears them; this says so while they do, and is the way to ask again when that didn't happen
 * (the computer was out of reach). One height either way, so the rows under it never move.
 */
function EarlierMessages({ loading, onPress }: { loading: boolean; onPress: () => void }) {
  const { colors } = useTheme();
  return (
    <View style={{ height: 44, marginBottom: space.sm, alignItems: "center", justifyContent: "center" }}>
      {loading ? (
        <ActivityIndicator color={colors.muted} accessibilityLabel="Loading earlier messages" />
      ) : (
        <Tap onPress={onPress} feel="select" sink={1} hitSlop={{ top: 6, bottom: 6, left: 12, right: 12 }} accessibilityLabel="Load earlier messages" style={{ minHeight: 32, paddingVertical: space.xs, paddingHorizontal: space.md, borderRadius: 16, justifyContent: "center", backgroundColor: colors.sunken }}>
          <T variant="footnote" weight="600" color="muted">
            Earlier messages
          </T>
        </Tap>
      )}
    </View>
  );
}

/**
 * Turns iOS 26's scroll edge effect off for the list inside. The list rests under two things the
 * screen draws itself: a see-through bar with its own soft edge at the top, and the message box on
 * glass at the bottom (`Frost` in ChatScreen.tsx). The system's effect knows neither: it would add
 * its own blur at the bar on top of the screen's, and none at the message box, which is no bar of
 * the system's. (It was first turned off because the list was inverted and the blur covered the
 * whole chat; the list no longer is, and the reason above is what remains.) The marker holds
 * exactly one child, and it must be the list itself.
 */
function EdgeFree({ children }: { children: ReactNode & {} }) {
  if (Platform.OS !== "ios") return children;
  return (
    <ScrollViewMarker style={{ flex: 1 }} scrollEdgeEffects={NO_EDGES}>
      {children}
    </ScrollViewMarker>
  );
}
