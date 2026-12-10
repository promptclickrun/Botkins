// A stand-in for the list library in Node, where nothing is laid out (tests/chat-feed.test.ts). It
// draws the list's header, a bounded window of rows through the list's own `renderItem`,
// `keyExtractor` and `getItemType`, and its footer. Like the library, it draws a row again only
// when the row's item, its place or `extraData` changed.
import { createElement as el, memo, type ReactNode, useImperativeHandle, useState } from "react";

type Props = Record<string, any>;

export function standInList(windowSize = 12) {
  const calls = { toEnd: [] as unknown[], toIndex: [] as Props[], toOffset: [] as Props[], cancelled: 0, renders: 0 };
  const sizes = new Map<string, number>();
  const now = { props: {} as Props, scroll: 0, content: 0, viewport: 0, show: (_first: number | null) => {}, types: new Map<string, string>() };
  const Cell = memo(function Cell({ item, index, list }: { item: unknown; index: number; list: Props; extraData: unknown }) {
    const type = list.getItemType(item, index);
    if (typeof type !== "string" || !type) throw new Error("a row needs a type");
    now.types.set(list.keyExtractor(item, index), type);
    return list.renderItem({ item, index, data: list.data, extraData: list.extraData, type }) as ReactNode;
  }, (before, after) => before.item === after.item && before.index === after.index && before.extraData === after.extraData);
  const part = (value: unknown) => (typeof value === "function" ? el(value as never) : (value as ReactNode) ?? null);
  function LegendList(props: Props) {
    calls.renders++;
    now.props = props;
    const [first, setFirst] = useState<number | null>(null);
    now.show = setFirst;
    useImperativeHandle(props.ref, () => ({
      scrollToEnd: async (options: unknown) => void calls.toEnd.push(options ?? {}),
      scrollToIndex: async (options: Props) => void calls.toIndex.push(options),
      scrollToOffset: async (options: Props) => void calls.toOffset.push(options),
      cancelScroll: () => void calls.cancelled++,
      getState: () => ({ sizes, scroll: now.scroll, contentLength: now.content, scrollLength: now.viewport, isAtEnd: now.content - now.viewport - now.scroll <= 2, distanceFromEnd: Math.max(0, now.content - now.viewport - now.scroll), indexByKey: (key: string) => props.data.findIndex((item: unknown, index: number) => props.keyExtractor(item, index) === key) }),
    }));
    // It opens at its end, as the real list is told to.
    const start = first ?? Math.max(0, props.data.length - windowSize);
    const keys = new Set<string>();
    // The window, and the rows the list was told to keep mounted wherever it is (`alwaysRender.keys`).
    const pinned = new Set<string>(props.alwaysRender?.keys ?? []);
    const rows: ReactNode[] = [];
    props.data.forEach((item: unknown, index: number) => {
      const inWindow = index >= start && index < start + windowSize;
      if (!inWindow && !pinned.size) return;
      const key = props.keyExtractor(item, index);
      if (!inWindow && !pinned.has(key)) return;
      if (keys.has(key)) throw new Error("two rows share the key " + key);
      keys.add(key);
      rows.push(el(Cell, { key, item, index, list: props, extraData: props.extraData }));
    });
    return el("List", { style: props.style, testID: "list" }, part(props.ListHeaderComponent), rows, part(props.ListFooterComponent));
  }
  /** What the list would report for a scroll to `offset` in content `content` tall seen through `viewport`. */
  const scrollTo = (offset: number, content = now.content, viewport = now.viewport) => {
    Object.assign(now, { scroll: offset, content, viewport });
    now.props.onScroll?.({ nativeEvent: { contentOffset: { x: 0, y: offset }, contentSize: { width: 390, height: content }, layoutMeasurement: { width: 390, height: viewport } } });
  };
  return { LegendList, calls, sizes, now, scrollTo };
}
