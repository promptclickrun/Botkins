// Threads > More > Sections. The active chat filter never limits the sections shown here.
import { FolderPlus, GripHorizontal, Pencil, Trash2 } from "lucide-react-native";
import { useRef, useState } from "react";
import { StyleSheet, View } from "react-native";
import Animated from "react-native-reanimated";
import { SortArea, SortCell, SortHandle, type SortItem, useSorter } from "@/features/spaces/sortable";
import { useSortScroll } from "@/features/spaces/useSortScroll";
import type { Section } from "@/link/types";
import { useCan, usePart } from "@/state/hooks";
import { attempt, callHost, pooledEntries } from "@/state/link";
import { setPrefs, usePrefs } from "@/state/prefs";
import { type AppState, useApp } from "@/state/store";
import { can } from "@/state/team";
import { hostOfId, unscopeId } from "@/state/unified";
import { IconButton, Label, Loading, radius, Sheet, space, T, Tap, useTheme } from "@/ui";
import { confirmDeleteSection, editSection, newSection } from "./sectionMenus";
import { chatChips, chipOrderForSections, type SectionHost, sectionMoves, type SectionShelf, sectionShelves, sectionsMoved } from "./sections";

const FILING = "chat-sections-v1";

/** Each computer as it is now. A render reads it through `useSectionHosts`; a confirmed delete reads it again. */
function hostsNow(state: AppState): SectionHost[] {
  const primary = state.pairing?.serverId;
  if (!state.unified) {
    if (!primary) return [];
    return [{ id: primary, name: "", live: state.link === "online" && state.synced, filing: !!state.parts.meta?.capabilities.includes(FILING), canView: can(state.parts, "agents", "view") }];
  }
  const entries = pooledEntries();
  return state.unifiedHosts.filter((host) => host.included).map((host) => {
    const entry = entries.find((one) => one.pairing.serverId === host.id);
    return {
      id: host.id,
      name: host.name,
      live: host.state === "online" && entry?.link === "online" && entry.synced,
      filing: !!entry?.parts.meta?.capabilities.includes(FILING),
      canView: !!entry && can(entry.parts, "agents", "view"),
    };
  });
}

function useSectionHosts(): SectionHost[] {
  "use no memo"; // Pooled clients mutate in place. Only their status or permissions matter here.
  useApp(state => state.unifiedHosts);
  useApp(state => state.unified);
  useApp(state => state.link);
  useApp(state => state.synced);
  useApp(state => state.parts.meta);
  useApp(state => state.parts.team);
  return hostsNow(useApp.getState());
}

const idsOf = (sections: readonly Section[]) => sections.map((section) => section.id).join("\n");

export default function ChatSectionsSheet() {
  const { colors, control } = useTheme();
  const sections = usePart("chatSections");
  const primary = useApp((state) => state.pairing?.serverId ?? null);
  const hosts = useSectionHosts();
  const settingsHost = usePrefs((prefs) => prefs.settingsHost);
  const canView = useCan("agents", "view");
  // A dropped section stays where it was put until its computer sends the new order (or says no).
  const [held, setHeld] = useState<{ host: string; base: string; ids: string[] } | null>(null);
  const moving = useRef(false);
  const deleting = useRef(false);

  const stored = sectionShelves(sections, hosts, primary).filter(shelf => shelf.sections.length);
  const pending = held && stored.find(shelf => shelf.host === held.host && shelf.editable && idsOf(shelf.sections) === held.base);
  if (held && !pending) setHeld(null);
  const shelves = stored.map(shelf => held && shelf === pending
    ? { ...shelf, sections: [...shelf.sections].sort((a, b) => held.ids.indexOf(a.id) - held.ids.indexOf(b.id)) }
    : shelf);
  const headed = hosts.length > 1;
  // New section… goes where the section form puts it: the Settings computer, else the first.
  const target = hosts.find((host) => host.id === settingsHost) ?? hosts.find((host) => host.id === primary);
  const canCreate = !!target?.filing && target.live && target.canView;

  const reorder = async (shelf: SectionShelf, next: string[] | null) => {
    if (!next || moving.current || !shelf.editable) return;
    moving.current = true;
    setHeld({ host: shelf.host, base: held?.host === shelf.host ? held.base : idsOf(shelf.sections), ids: next });
    const done = await attempt(callHost(shelf.host, "link.chats.orderSections", next.map(unscopeId)).then(() => true));
    moving.current = false;
    if (!done) return setHeld(null);
    const state = useApp.getState();
    if (state.pairing?.serverId !== primary || !hostsNow(state).some(host => host.id === shelf.host && host.canView)) return;
    const saved = usePrefs.getState().chatChipOrder;
    const order = chipOrderForSections(chatChips(state.parts.chatSections, 0, canView, 0, saved), next, saved);
    if (order) void setPrefs({ chatChipOrder: order });
  };
  const remove = (shelf: SectionShelf, section: Section) =>
    confirmDeleteSection(section.name, () => {
      // The question may stay open while the list changes: delete only a section that is still
      // there, on a computer that can take the change now.
      const state = useApp.getState();
      const host = hostsNow(state).find((one) => one.id === shelf.host);
      const current = state.parts.chatSections?.find(one => one.id === section.id);
      if (deleting.current || !host?.filing || !host.live || !host.canView || current?.name !== section.name ||
        hostOfId(section.id, state.pairing?.serverId ?? null) !== shelf.host) return;
      deleting.current = true;
      void attempt(callHost(shelf.host, "link.chats.deleteSection", unscopeId(section.id))).finally(() => {
        deleting.current = false;
      });
    });

  const { scroll, scrollProps, onDragging } = useSortScroll();
  const { sorter, items } = useSorter({
    build: () => shelves.flatMap((shelf) => [
      { key: "head:" + shelf.host, kind: "head", zone: shelf.host } as SortItem,
      ...shelf.sections.map((section): SortItem => ({ key: section.id, kind: "row", zone: shelf.host })),
    ]),
    scroll,
    onDragging,
    // A section stays on its own computer: a drop among another computer's sections puts it back.
    onDrop: (key, zone, index) => {
      const shelf = shelves.find((one) => one.host === zone);
      if (shelf) void reorder(shelf, sectionsMoved(shelf.sections.map((section) => section.id), key, index));
    },
  });

  const newRow = (
    <Tap onPress={() => newSection()} disabled={!canCreate} accessibilityLabel="New section" feel="select" sink={1} hitSlop={0}
      style={{ minHeight: control.row + 8, flexDirection: "row", alignItems: "center", gap: space.md, paddingHorizontal: space.md }}>
      <FolderPlus size={22} color={colors.ink} strokeWidth={2} />
      <T variant="callout" weight="600" style={{ flex: 1 }}>New section…</T>
    </Tap>
  );
  const locked = hosts.filter(host => host.filing && host.canView && !host.live);
  return (
    <Sheet title="Sections" scroll={false} contentStyle={{ paddingHorizontal: 0, paddingTop: 0, gap: 0 }}>
      <Animated.ScrollView {...scrollProps} contentContainerStyle={{ paddingHorizontal: space.xl, gap: space.md }}>
        {newRow}
        {!sections ? <Loading /> : !shelves.length ? (
          <T variant="footnote" color="muted" style={{ paddingHorizontal: space.md }}>No sections yet.</T>
        ) : (
          <SortArea sorter={sorter}>
            <View style={{ borderRadius: radius.md, backgroundColor: colors.surface }}>
              {items.map((item, at) => {
                if (item.kind !== "row" && item.kind !== "head") return null;
                const shelf = shelves.find((one) => one.host === item.zone);
                if (!shelf) return null;
                if (item.kind === "head")
                  return (
                    <SortCell key={item.key} item={item} style={{ paddingTop: headed && at > 0 ? space.lg : 0 }}>
                      {headed && <Label>{shelf.name}</Label>}
                    </SortCell>
                  );
                const section = shelf.sections.find((one) => one.id === item.key);
                if (!section) return null;
                const place = shelf.sections.indexOf(section);
                const moves = sectionMoves(shelf.sections, section.id);
                const actions = shelf.editable ? [...(moves.up ? [{ name: "up", label: "Move up" }] : []), ...(moves.down ? [{ name: "down", label: "Move down" }] : [])] : [];
                const onAction = (event: { nativeEvent: { actionName: string } }) => {
                  const name = event.nativeEvent.actionName;
                  if (name === "up" || name === "down") void reorder(shelf, moves[name]);
                };
                const previous = items[at - 1];
                return (
                  <SortCell key={item.key} item={item}>
                    {previous?.kind === "row" && <View style={{ height: StyleSheet.hairlineWidth, backgroundColor: colors.line, marginLeft: 44 }} />}
                    <View style={{ minHeight: control.row + 8, flexDirection: "row", alignItems: "center" }}>
                      <SortHandle itemKey={item.key} inset disabled={!shelf.editable}>
                        <View accessible accessibilityLabel={"Reorder " + section.name} accessibilityHint={shelf.editable ? "Hold, then drag to move" : undefined}
                          accessibilityState={{ disabled: !shelf.editable }} accessibilityActions={actions} onAccessibilityAction={onAction}
                          style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center", opacity: shelf.editable ? 1 : 0.45 }}>
                          <GripHorizontal size={20} color={colors.muted} strokeWidth={2} />
                        </View>
                      </SortHandle>
                      <Tap onPress={() => editSection(section.id)} disabled={!shelf.editable} accessibilityLabel={section.name + ", " + (place + 1) + " of " + shelf.sections.length}
                        accessibilityHint="Edits the name, keywords and agents" accessibilityActions={actions} onAccessibilityAction={onAction}
                        feel="select" sink={1} hitSlop={0} style={{ flex: 1, minHeight: 44, paddingVertical: space.sm, justifyContent: "center" }}>
                        <T variant="callout">{section.name}</T>
                      </Tap>
                      <IconButton icon={Pencil} label={"Edit " + section.name} size={44} disabled={!shelf.editable} onPress={() => editSection(section.id)} />
                      <IconButton icon={Trash2} label={"Delete " + section.name} size={44} color={colors.danger} disabled={!shelf.editable} onPress={() => remove(shelf, section)} />
                    </View>
                  </SortCell>
                );
              })}
            </View>
          </SortArea>
        )}
        {locked.length > 0 && (
          <T variant="footnote" color="muted" style={{ paddingHorizontal: space.md }}>
            {"Reconnect to " + (headed ? locked.map(host => host.name).join(", ") : "your computer") + " to manage sections."}
          </T>
        )}
      </Animated.ScrollView>
    </Sheet>
  );
}
