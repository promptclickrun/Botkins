// A stand-in for @legendapp/list in Node, where nothing lays out. It is honest about what the real
// list does with its props, so a test here says what a phone would show:
// - only a bounded window of the data is mounted (`window` items from `showFrom`), plus the header and footer;
// - each item is drawn through the real `renderItem`, `keyExtractor` and `getItemType`;
// - a mounted item keeps its container while it stays in the window, wherever it moves in the data;
// - with `recycleItems`, a container whose item left the window draws the next item of the same
//   type (the row inside is reused, not remounted); a container with nothing to draw keeps its last
//   item, out of view (`hidden`), as the real pool does;
// - `renderItem` runs again for a container only when its item is another object that `itemsAreEqual`
//   does not call equal, or when `extraData` changes.
import { createElement as el, isValidElement, memo, type ReactNode, type Ref, useImperativeHandle, useRef, useState } from "react";

export const LIST_WINDOW = 24;

type ListProps = {
  data: readonly unknown[];
  renderItem: (info: { item: unknown; index: number; data: readonly unknown[]; extraData: unknown; type: string | undefined }) => ReactNode;
  keyExtractor?: (item: unknown, index: number) => string;
  getItemType?: (item: unknown, index: number) => string | undefined;
  itemsAreEqual?: (previous: unknown, item: unknown, index: number, data: readonly unknown[]) => boolean;
  recycleItems?: boolean;
  extraData?: unknown;
  ListHeaderComponent?: unknown;
  ListFooterComponent?: unknown;
  ListEmptyComponent?: unknown;
  ref?: Ref<unknown>;
  [prop: string]: unknown;
};

const part = (value: unknown): ReactNode => (value == null ? null : isValidElement(value) ? value : el(value as never));

export function createListStub(window = LIST_WINDOW) {
  const handle = {
    /** The props of the last render: what the screen asked of the list. */
    props: null as ListProps | null,
    /** How many times the real `renderItem` ran. */
    renderItemCalls: 0,
    /** Offsets the screen scrolled the list to. */
    scrolledTo: [] as number[],
    /** Scrolls the window so it starts at this item. Call it inside `act`. */
    showFrom: (_index: number) => {},
  };

  const Cell = memo(function Cell({ item, index, hidden, list }: { item: unknown; index: number; hidden: boolean; list: ListProps }) {
    const keyOf = (one: unknown) => list.keyExtractor?.(one, index) ?? String(index);
    const held = useRef<{ item: unknown; extra: unknown; node: ReactNode } | null>(null);
    const same = held.current && held.current.extra === list.extraData && (held.current.item === item || (keyOf(held.current.item) === keyOf(item) && !!list.itemsAreEqual?.(held.current.item, item, index, list.data)));
    if (!same) {
      handle.renderItemCalls++;
      held.current = { item, extra: list.extraData, node: list.renderItem({ item, index, data: list.data, extraData: list.extraData, type: list.getItemType?.(item, index) }) };
    }
    return el("ListCell", { hidden, index, itemKey: keyOf(item) }, held.current!.node);
  });

  type Slot = { id: number; key: string; type: string; item: unknown; index: number; shown: boolean };

  function LegendListStub(props: ListProps) {
    const [from, setFrom] = useState(0);
    const slots = useRef<Slot[]>([]);
    const nextId = useRef(0);
    handle.props = props;
    handle.showFrom = setFrom;
    const { data } = props;
    useImperativeHandle(props.ref, () => ({
      scrollToOffset: ({ offset }: { offset: number }) => void handle.scrolledTo.push(offset),
      cancelScroll() {},
      getState: () => ({ scroll: 0, scrollLength: 800, contentLength: data.length * 64, data }),
    }));

    const start = Math.max(0, Math.min(from, data.length - 1));
    const end = Math.min(data.length, start + window);
    const wanted = [];
    for (let index = start; index < end; index++) wanted.push({ index, item: data[index], key: props.keyExtractor?.(data[index], index) ?? String(index), type: props.getItemType?.(data[index], index) ?? "" });

    // An item in the window keeps the container it has.
    const before = slots.current;
    for (const slot of before) slot.shown = false;
    const byKey = new Map(before.map((slot) => [slot.key, slot]));
    const waiting = [];
    for (const want of wanted) {
      const slot = byKey.get(want.key);
      if (slot && slot.type === want.type && !slot.shown) Object.assign(slot, { item: want.item, index: want.index, shown: true });
      else waiting.push(want);
    }
    // The rest take a free container of their type (recycling), else a new one.
    let now = props.recycleItems ? before : before.filter((slot) => slot.shown);
    for (const want of waiting) {
      const free = props.recycleItems ? now.find((slot) => !slot.shown && slot.type === want.type) : undefined;
      if (free) Object.assign(free, { key: want.key, item: want.item, index: want.index, shown: true });
      else now = [...now, { id: nextId.current++, key: want.key, type: want.type, item: want.item, index: want.index, shown: true }];
    }
    slots.current = now;

    const { scrollEnabled, keyboardDismissMode, keyboardShouldPersistTaps, drawDistance, estimatedItemSize, recycleItems, contentContainerStyle } = props;
    return el(
      "LegendList",
      { scrollEnabled, keyboardDismissMode, keyboardShouldPersistTaps, drawDistance, estimatedItemSize, recycleItems, contentContainerStyle, count: data.length },
      el("ListHeader", { key: "header" }, part(props.ListHeaderComponent)),
      ...now.map((slot) => el(Cell, { key: props.recycleItems ? "slot" + slot.id : slot.key, item: slot.item, index: slot.index, hidden: !slot.shown, list: props })),
      data.length === 0 ? el("ListEmpty", { key: "empty" }, part(props.ListEmptyComponent)) : null,
      el("ListFooter", { key: "footer" }, part(props.ListFooterComponent)),
    );
  }

  return { handle, module: { AnimatedLegendList: LegendListStub, LegendList: LegendListStub } };
}
