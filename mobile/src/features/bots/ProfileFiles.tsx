import { useLocalSearchParams, usePreventRemove } from "expo-router";
import { useEffect, useState } from "react";
import { Alert, View, useWindowDimensions } from "react-native";
import type { BotProfileFileName, BotProfileFiles } from "@/link/types";
import { useBot, useHostCapability, useHostMember, useOnline } from "@/state/hooks";
import { useApp } from "@/state/store";
import { api } from "@/state/link";
import { Button, Chip, EmptyState, Field, Loading, Sheet, T, space } from "@/ui";
import { PersonalityPicker } from "./Personalities";
import { clearPrompt } from "../../../../desktop/src/shared/personalities";
import { profileFileLine } from "../../../../desktop/src/shared/profileFiles";
import { EDIT_TITLES } from "./botSpace";
import { isProfileConflict, PROFILE_CONFLICT, PROFILE_FILES_CAPABILITY, PROFILE_TABS, profileTab } from "./profileFileTabs";

/** One profile file, editable: Save sends the text it was opened with, so an edit made meanwhile is never lost. */
export function ProfileFileField({ botId, file, help, minHeight, openLibrary, onDirty }: { botId: string; file: BotProfileFileName; help?: string; minHeight?: number; openLibrary?: (copy?: string) => void; onDirty?: (dirty: boolean) => void }) {
  const { height } = useWindowDimensions();
  const bot = useBot(botId);
  const online = useOnline();
  // undefined: loading. null: it didn't load.
  const [view, setView] = useState<BotProfileFiles | null | undefined>(undefined);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const [conflict, setConflict] = useState(false);
  const held = view ? view.files.find((f) => f.file === file) : undefined;
  const load = async (keepDraft = false) => {
    try {
      const next = await api.botProfile(botId);
      setView(next);
      if (!keepDraft) setText(next.files.find((f) => f.file === file)?.text ?? "");
    } catch (error) {
      setView(null);
      setNote(error instanceof Error ? error.message : "That didn't load.");
    }
  };
  useEffect(() => {
    setView(undefined);
    setNote("");
    setConflict(false);
    void load();
  }, [botId, file]);
  const save = async () => {
    if (!held || !view || busy) return;
    setBusy(true);
    setNote("");
    try {
      const saved = await api.setBotProfile(botId, file, held.text, text);
      setConflict(false);
      setView({ ...view, files: view.files.map(f => f.file === file ? { ...f, text: saved.text } : f) });
      setNote("Saved.");
    } catch (error) {
      const refused = isProfileConflict(error);
      setConflict(refused);
      setNote(refused ? PROFILE_CONFLICT : error instanceof Error ? error.message : "That didn't save. Try again.");
    } finally {
      setBusy(false);
    }
  };
  const dirty = !!held && !held.error && text !== held.text;
  useEffect(() => onDirty?.(dirty), [dirty, onDirty]);
  const submit = () => {
    if (file !== "PERSONALITY.md" || text.trim()) return void save();
    const prompt = clearPrompt(bot?.name ?? "this bot");
    Alert.alert(prompt.title, prompt.body, [{ text: "Cancel", style: "cancel" }, { text: prompt.confirm, style: "destructive", onPress: () => void save() }]);
  };
  usePreventRemove(dirty, ({ repeat }) =>
    Alert.alert("Discard your changes?", undefined, [
      { text: "Keep editing", style: "cancel" },
      { text: "Discard", style: "destructive", onPress: repeat },
    ]),
  );
  if (view === undefined) return <Loading />;
  if (view === null || !held) return <EmptyState title="This file didn't load" text={note || undefined} action="Try again" onAction={() => void load()} />;
  if (held.error) return <EmptyState title="This file can't be read" text={held.error} />;
  return (
    <>
      <Field accessibilityLabel={file} editable={!busy} placeholder="Nothing here yet" value={text} onChangeText={(value) => { setNote(""); setText(value); }} area autoCapitalize="none" autoCorrect={false} style={{ minHeight: minHeight ?? Math.max(220, height * 0.45), maxHeight: Math.max(minHeight ?? 220, height * 0.6) }} />
      <T variant="caption" color="muted">{note || help || profileFileLine(file, bot?.name ?? "This bot")}</T>
      {(dirty || busy) && <Button title={busy ? "Saving…" : "Save"} onPress={submit} disabled={busy || !online} />}
      {openLibrary && !dirty && !busy && <Button title="Switch personality" disabled={!online} variant="secondary" onPress={() => openLibrary()} />}
      {openLibrary && !dirty && !busy && !!text.trim() && <Button title="Save a copy" disabled={!online} variant="secondary" onPress={() => openLibrary(text)} />}
      {(conflict || dirty) && <Button title={conflict ? "Reload, keep my text" : "Discard"} variant="ghost" size="sm" onPress={() => (conflict ? void load(true).then(() => setConflict(false)) : setText(held.text))} style={{ alignSelf: "center" }} />}
    </>
  );
}

/**
 * A bot's profile files (`/bot/[id]/profile`): a tab for each file it reads with each turn. Its
 * personality (`?file=PERSONALITY.md`) is a page of its own. The owner's alone.
 */
export default function ProfileFiles() {
  const { id, file } = useLocalSearchParams<{ id: string; file?: string }>();
  const bot = useBot(id);
  const primary = useApp(state => state.pairing?.serverId);
  const host = bot?.hostId ?? primary;
  const member = useHostMember(host);
  const supported = useHostCapability(PROFILE_FILES_CAPABILITY, host) && !member;
  const personalities = useHostCapability("personalities-v1", host);
  const [library, setLibrary] = useState<{ copy?: string }>();
  const [dirty, setDirty] = useState(false);
  const [tab, setTab] = useState<BotProfileFileName>(profileTab(file));
  const personality = file === "PERSONALITY.md";
  const title = personality ? EDIT_TITLES.personality : EDIT_TITLES.files;
  const select = (next: BotProfileFileName) => {
    if (next === tab) return;
    if (!dirty) return setTab(next);
    Alert.alert("Discard your changes?", undefined, [
      { text: "Keep editing", style: "cancel" },
      { text: "Discard", style: "destructive", onPress: () => { setDirty(false); setTab(next); } },
    ]);
  };
  if (!bot)
    return (
      <Sheet title={title}>
        <EmptyState title="This bot is gone" />
      </Sheet>
    );
  return (
    <Sheet title={library ? "Personalities" : title}>
      {!supported || (personality && !personalities) ? (
        <EmptyState title="Update the app on your computer" />
      ) : library && host ? (
        <PersonalityPicker key={bot.id} host={host} bots={[bot]} copy={library.copy} onDone={() => setLibrary(undefined)} />
      ) : (
        <>
          {!personality && (
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
              {PROFILE_TABS.filter(t => t.value !== "PERSONALITY.md").map(t =>
                <Chip key={t.value} selected={tab === t.value} label={t.label} accessibilityLabel={t.value} onPress={() => select(t.value)} />)}
            </View>
          )}
          <ProfileFileField key={bot.id + tab} botId={bot.id} file={tab} onDirty={setDirty} openLibrary={personality ? copy => setLibrary({ copy }) : undefined} />
        </>
      )}
    </Sheet>
  );
}
