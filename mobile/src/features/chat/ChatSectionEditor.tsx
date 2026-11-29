import { useLocalSearchParams, useNavigation } from "expo-router";
import { Check, ChevronDown, ChevronUp, Trash2 } from "lucide-react-native";
import { type ComponentRef, useRef, useState } from "react";
import { Keyboard, ScrollView, useWindowDimensions, View } from "react-native";
import type { Bot, ChatSection, ChatSectionFilters } from "@/link/types";
import { useBots, usePart } from "@/state/hooks";
import { attempt, callHost, pooledEntries } from "@/state/link";
import { usePrefs } from "@/state/prefs";
import { useApp } from "@/state/store";
import { hostOfId, unscopeId } from "@/state/unified";
import { Button, EmptyState, Field, Group, Loading, Sheet, space, T, Tap, useTheme } from "@/ui";
import { confirmDeleteSection } from "./sectionMenus";
import { SECTION_NAME_MAX } from "./sections";

export default function ChatSectionEditor() {
  const { id, chatId } = useLocalSearchParams<{ id?: string; chatId?: string }>();
  const sections = usePart("chatSections");
  const primary = useApp(state => state.pairing?.serverId ?? null);
  const hosts = useApp(state => state.unifiedHosts);
  const settingsHost = usePrefs(prefs => prefs.settingsHost);
  const host = id || chatId ? hostOfId(id ?? chatId, primary) : hosts.find(h => h.included && h.id === settingsHost)?.id ?? primary;
  const section = sections?.find(s => s.id === id);
  if (!host || (id && !section)) return (
    <Sheet title={id ? "Edit section" : "New section"}>
      {sections ? <EmptyState title="This section is no longer available" /> : <Loading />}
    </Sheet>
  );
  return <SectionForm key={id ?? host} section={section} chatId={chatId} host={host} primary={primary} />;
}

function AgentPicker({ bots, selected, onChange }: { bots: Bot[]; selected: string[]; onChange: (ids: string[]) => void }) {
  const [expanded, setExpanded] = useState(false);
  const list = useRef<ComponentRef<typeof ScrollView>>(null);
  const { height: windowHeight } = useWindowDimensions();
  const { colors, control } = useTheme();
  const names = new Map(bots.map(bot => [bot.id, bot.name]));
  for (const id of selected) if (!names.has(id)) names.set(id, "Unavailable agent");
  const summary = selected.length === 0 ? "Any agent" : selected.length <= 2 ? selected.map(id => names.get(id)).join(", ") : selected.length + " selected";
  const Arrow = expanded ? ChevronUp : ChevronDown;
  const rowHeight = Math.max(44, control.field);
  const row = { height: rowHeight, flexDirection: "row", alignItems: "center", paddingHorizontal: space.lg, gap: space.sm } as const;
  const choices = [{ id: null, name: "Any agent" }, ...Array.from(names, ([id, name]) => ({ id, name }))];
  // Leave part of the next row visible when there are more choices below.
  const contentHeight = choices.length * rowHeight;
  const listHeight = Math.min(contentHeight, rowHeight * 4.5, windowHeight * 0.3);
  const scrollable = contentHeight > listHeight;
  return (
    <View style={{ gap: 6 }}>
      <T variant="label" color="muted" style={{ paddingHorizontal: space.xs }}>Agents</T>
      <Group>
        <Tap
          accessibilityRole="combobox"
          accessibilityLabel={"Agents, " + summary}
          accessibilityState={{ expanded }}
          onPress={() => { Keyboard.dismiss(); setExpanded(open => !open); }}
          hitSlop={0} sink={1} feel="select" style={row}
        >
          <T variant="callout" numberOfLines={1} style={{ flex: 1 }}>{summary}</T>
          <Arrow size={18} color={colors.muted} />
        </Tap>
        {expanded && (
          <ScrollView
            ref={list}
            style={{ height: listHeight, flexGrow: 0 }}
            accessibilityLabel="Agent choices"
            scrollEnabled={scrollable}
            nestedScrollEnabled
            scrollsToTop={false}
            bounces={false}
            overScrollMode="never"
            persistentScrollbar={scrollable}
            onContentSizeChange={() => { if (scrollable) list.current?.flashScrollIndicators(); }}
            keyboardShouldPersistTaps="handled"
          >
            {choices.map(({ id, name }) => {
              const checked = id === null ? !selected.length : selected.includes(id);
              return (
                <Tap
                  key={id === null ? "all" : "bot:" + id}
                  accessibilityRole="checkbox" accessibilityLabel={name} accessibilityState={{ checked }}
                  onPress={() => onChange(id === null ? [] : checked ? selected.filter(value => value !== id) : [...selected, id])}
                  feel="select" sink={1} hitSlop={0} style={row}
                >
                  <T variant="callout" numberOfLines={1} style={{ flex: 1 }}>{name}</T>
                  {checked && <Check size={18} strokeWidth={2.5} color={colors.accentText} />}
                </Tap>
              );
            })}
          </ScrollView>
        )}
      </Group>
    </View>
  );
}

function SectionForm({ section, chatId, host, primary }: { section?: ChatSection; chatId?: string; host: string; primary: string | null }) {
  const navigation = useNavigation();
  const bots = useBots().filter(bot => hostOfId(bot.id, primary) === host);
  const online = useApp(state => (state.unified ? state.unifiedHosts.find(h => h.id === host)?.state : state.link) === "online");
  const supportsFilters = useApp(state => {
    const meta = state.unified ? pooledEntries().find(entry => entry.pairing.serverId === host)?.parts.meta : state.parts.meta;
    return !!meta?.capabilities.includes("chat-section-filters-v1");
  });
  const [name, setName] = useState(section?.name ?? "");
  const [words, setWords] = useState(section?.filters?.keywords?.join("\n") ?? "");
  const [agents, setAgents] = useState(section?.filters?.botIds ?? []);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const keywords = words.split("\n").map(word => word.trim()).filter(Boolean);
  const invalid = keywords.length > 40 ? "Use up to 40 keywords or phrases." : keywords.some(word => word.length > 160) ? "Use up to 160 characters per keyword or phrase." : undefined;
  const perform = async (work: () => Promise<unknown>) => {
    if (pending.current || !online) return;
    pending.current = true;
    setBusy(true);
    const done = await attempt(work().then(() => true));
    pending.current = false;
    setBusy(false);
    if (done && navigation.isFocused() && navigation.canGoBack()) navigation.goBack();
  };
  // Older hosts create and file separately. Remember the new ID if filing needs a retry.
  const created = useRef<string | null>(null);
  const save = () => perform(async () => {
    const filters: ChatSectionFilters = { keywords, botIds: agents.map(unscopeId) };
    const optional = supportsFilters ? [filters] : [];
    if (section) {
      await callHost(host, "link.chats.renameSection", unscopeId(section.id), name.trim(), ...optional);
    } else if (supportsFilters || !chatId) {
      await callHost(host, "link.chats.addSection", name.trim(), ...optional, ...(chatId ? [unscopeId(chatId)] : []));
    } else {
      if (created.current) await callHost(host, "link.chats.renameSection", created.current, name.trim());
      else created.current = await callHost<string>(host, "link.chats.addSection", name.trim());
      await callHost(host, "link.chats.setSection", unscopeId(chatId), created.current);
    }
  });
  return (
    <Sheet title={section ? "Edit section" : "New section"} action={section ? "Save" : "Create"} actionDisabled={!online || !name.trim() || !!invalid} actionLoading={busy} onAction={save}>
      <Field label="Section name" placeholder="Name" value={name} onChangeText={setName} maxLength={SECTION_NAME_MAX} returnKeyType="done" />
      {supportsFilters ? (
        <>
          <Field label="Keywords" placeholder="One word or phrase per line" multiline style={{ minHeight: 78 }} value={words} onChangeText={setWords} error={invalid} hint="Includes chats with any of these in the title or messages." />
          <View style={{ gap: space.sm }}>
            <AgentPicker bots={bots} selected={agents} onChange={setAgents} />
            {!!keywords.length && !!agents.length && <T variant="footnote" color="muted">Chats must include a selected agent and match a keyword.</T>}
          </View>
        </>
      ) : <T variant="footnote" color="muted">Update Botkins on your computer to add section filters.</T>}
      {section && <Button title="Delete section" icon={Trash2} variant="danger" disabled={!online || busy} onPress={() => confirmDeleteSection(section.name, () => void perform(() => callHost(host, "link.chats.deleteSection", unscopeId(section.id))))} />}
    </Sheet>
  );
}
