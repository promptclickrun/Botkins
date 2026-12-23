import { usePreventRemove } from "expo-router";
import { useEffect, useState, useSyncExternalStore } from "react";
import { Alert, View } from "react-native";
import { Check, Plus, Store } from "lucide-react-native";
import type { Bot, PersonalityAction } from "@/link/types";
import { useBots, useHostCapability, useHostMember } from "@/state/hooks";
import { api } from "@/state/link";
import { useApp } from "@/state/store";
import { installHost } from "@/state/unified";
import { BotAvatar, Button, EmptyState, Field, Group, Label, Loading, Page, Row, T, space } from "@/ui";
import { useHostView } from "../settings/useFleet";
import { assignmentPrompt, clearPrompt, currentPersonality, personalityCredit, personalityPanel, removePrompt, type PersonalityDraft } from "../../../../desktop/src/shared/personalities";

type Prompt = { title: string; body: string; confirm: string; danger?: boolean };
const discard = (done: () => void) => Alert.alert("Discard your changes?", undefined, [
  { text: "Keep editing", style: "cancel" }, { text: "Discard", style: "destructive", onPress: done },
]);

export default function Personalities() {
  return <LibraryPage market={false} />;
}

export function MarketPersonalities() {
  return <LibraryPage market />;
}

function LibraryPage({ market }: { market: boolean }) {
  const host = useApp(installHost);
  const bots = useBots().filter(bot => !bot.hostId || bot.hostId === host);
  const supported = useHostCapability("personalities-v1", host);
  const member = useHostMember(host);
  return <Page title="Personalities" keyboard>
    {!host || member || !supported ? <EmptyState title="Personalities aren't available on this computer" />
      : <PersonalityPicker key={host} host={host} bots={bots} market={market} />}
  </Page>;
}

type Props = { bots: Bot[]; host: string; market?: boolean; copy?: string; onDone?: () => void };

export function PersonalityPicker({ bots, host, market = false, copy, onDone }: Props) {
  const [chosen, choose] = useState(bots[0]?.id);
  const [choosing, setChoosing] = useState(false);
  const [browse, setBrowse] = useState(market);
  const [initialCopy, setInitialCopy] = useState(copy);
  const bot = bots.find(b => b.id === chosen);
  const { link } = useHostView(host);
  if (choosing || (!bot && bots.length)) return <>
    <Label>Choose a bot</Label>
    <Group>{bots.map(b => <Row key={b.id} title={b.name} leading={<BotAvatar bot={b} size={36} />} trailing={bot === b ? <Check size={18} /> : undefined}
      onPress={() => { choose(b.id); setChoosing(false); }} />)}</Group>
  </>;
  return <PersonalityList key={JSON.stringify([host, bot?.id, browse])} bot={bot} online={link === "online"} market={browse}
    chooseBot={bots.length > 1 ? () => setChoosing(true) : undefined} toggle={() => { setInitialCopy(undefined); setBrowse(!browse); }} copy={initialCopy} onDone={onDone} />;
}

function PersonalityList({ bot, online, market, chooseBot, toggle, copy, onDone }: {
  bot?: Bot; online: boolean; market: boolean; chooseBot?: () => void; toggle: () => void; copy?: string; onDone?: () => void;
}) {
  const [panel] = useState(() => personalityPanel(api, bot?.id ?? null, market));
  const { library, listings, preview, selected, loading, saving, error, warning, notice } = useSyncExternalStore(panel.subscribe, panel.snapshot);
  const [draft, setDraft] = useState<PersonalityDraft | undefined>(copy === undefined ? undefined : { name: "", text: copy });
  const [detail, setDetail] = useState(false);
  const [initial, setInitial] = useState(draft);
  const dirty = !!draft && (initial?.name !== draft.name || initial?.text !== draft.text);
  usePreventRemove(dirty, ({ repeat }) => discard(repeat));
  useEffect(() => { if (online) void panel.load(); }, [panel, online]);
  function edit(value: PersonalityDraft) {
    setDraft(value);
    setInitial(value);
  }
  function change(action: PersonalityAction, message: string, prompt?: Prompt) {
    const apply = async () => {
      if (await panel.change(action, message)) {
        setDraft(undefined);
        setDetail(false);
      }
    };
    if (!prompt) return void apply();
    Alert.alert(prompt.title, prompt.body, [{ text: "Cancel", style: "cancel" },
      { text: prompt.confirm, style: prompt.danger ? "destructive" : "default", onPress: () => void apply() }]);
  }
  const items = market ? listings : library?.items;
  const saved = market ? undefined : library?.items.find(p => p.id === selected);
  const item = preview ?? saved;
  const source = preview ?? saved?.source;
  const locked = !online || saving || loading;
  function useForBot() {
    if (!bot || !item) return;
    const prompt = assignmentPrompt(item.name, bot.name, !!preview);
    const message = `${bot.name} will use ${item.name} on the next reply.`;
    if (preview) change({ op: "install", token: preview.token, previous: preview.current }, message, prompt);
    else if (saved && library) change({ op: "assign", id: saved.id, revision: saved.revision, previous: library.current }, message, prompt);
  }
  return <View style={{ gap: space.lg }}>
    {!online && <T color="muted">Connect to this computer to manage personalities.</T>}
    {error && <><T color="danger">{error}</T><Button title="Reload" variant="secondary" disabled={!online} onPress={() => { setDetail(false); void panel.load(); }} /></>}
    {!!warning && <T color="muted">{warning}</T>}
    {!!notice && !draft && <T color="accentText">{notice}</T>}
    {draft ? <>
      <Field label="Name" value={draft.name} editable={!saving} onChangeText={name => setDraft({ ...draft, name })} />
      <Field area label="Personality" value={draft.text} editable={!saving} style={{ height: 230 }} onChangeText={text => setDraft({ ...draft, text })} />
      <T variant="footnote" color="muted">This saves a library copy. Assign it when you want a bot to use it.</T>
      <Button title="Save personality" disabled={locked || !draft.name.trim() || !draft.text.trim()} onPress={() => change({ op: "save", ...draft }, "Saved to your library.")} />
      <Button title="Cancel" disabled={saving} variant="ghost" onPress={() => dirty ? discard(() => setDraft(undefined)) : setDraft(undefined)} />
    </> : <>
      {bot && <Group><Row title={bot.name} titleLines={0} subtitle={!market && library ? "Using " + currentPersonality(library) : "Install for this bot"}
        leading={<BotAvatar bot={bot} size={42} />} chevron={!!chooseBot} onPress={chooseBot} disabled={saving} /></Group>}
      {detail ? <>
        <Button title={market ? "All personalities" : "Your library"} size="sm" variant="ghost" disabled={saving} onPress={() => { setDetail(false); void panel.select(); }} />
        {loading && online && <Loading />}
        {item && <>
          <T variant="headline">{item.name}</T>
          {source && <T variant="footnote" color="muted">{personalityCredit(source)}</T>}
          {source?.example && <Group><T style={{ padding: space.lg }}>{source.example}</T></Group>}
          <Label>Personality</Label>
          <T selectable>{item.text}</T>
          {bot && <Button wrapLabel title={preview ? `Install for ${bot.name}` : library?.activeId === item.id ? `In use by ${bot.name}` : `Use for ${bot.name}`}
            disabled={locked || (!!saved && library?.activeId === saved.id)} onPress={useForBot} />}
          {preview && <Button title="Save to library" disabled={locked} variant="secondary" onPress={() => change({ op: "install", token: preview.token }, "Saved to your library.")} />}
          {saved && <Group>
            <Row title="Edit" disabled={locked} chevron onPress={() => edit({ id: saved.id, revision: saved.revision, name: saved.name, text: saved.text })} />
            <Row title="Remove" tone="danger" disabled={locked} onPress={() => change({ op: "remove", id: saved.id, revision: saved.revision }, "Removed from your library.", removePrompt(saved.name))} />
          </Group>}
        </>}
      </> : <>
        <Label>{market ? "Marketplace" : "Your library"}</Label>
        {loading && online && <Loading />}
        {!!items?.length && <Group>{items.map(p => <Row key={p.id} title={p.name} subtitle={"summary" in p ? p.summary : undefined} titleLines={0} subtitleLines={0}
          trailing={!market && library?.activeId === p.id ? <Check size={18} /> : undefined} chevron disabled={locked} onPress={() => { setDetail(true); void panel.select(p.id); }} />)}</Group>}
        {!loading && !items?.length && !error && <T color="muted">{market ? "No personalities in this catalog." : "Create a personality or install one from the Marketplace."}</T>}
        {!market && <Button title="New personality" icon={Plus} disabled={locked} onPress={() => edit({ name: "", text: "" })} />}
        <Button title={market ? "Your library" : "Browse Marketplace"} icon={market ? undefined : Store} disabled={saving} variant="secondary" onPress={toggle} />
        {bot && !market && !!library?.current && <Group><Row title="Clear personality" tone="danger" disabled={locked} onPress={() => change({ op: "clear", previous: library.current }, "Personality cleared.", clearPrompt(bot.name))} /></Group>}
      </>}
      {onDone && <Button variant="ghost" title="Back" disabled={saving} onPress={onDone} />}
    </>}
  </View>;
}
