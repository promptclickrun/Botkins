import { router, useLocalSearchParams, usePreventRemove } from "expo-router";
import { useEffect, useState } from "react";
import { Alert, useWindowDimensions } from "react-native";
import type { BotProfileFileName, BotProfileFiles } from "@/link/types";
import { useBot, useCapability } from "@/state/hooks";
import { api } from "@/state/link";
import { Button, EmptyState, Field, Loading, Segmented, Sheet, T } from "@/ui";
import { isProfileConflict, PROFILE_CONFLICT, PROFILE_FILES_CAPABILITY, PROFILE_TABS, profileTab } from "./profileFileTabs";

/** One profile file, editable: Save sends the text it was opened with, so an edit made meanwhile is never lost. */
export function ProfileFileField({ botId, file, help, minHeight }: { botId: string; file: BotProfileFileName; help?: string; minHeight?: number }) {
  const { height } = useWindowDimensions();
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
    if (!held) return;
    setBusy(true);
    setNote("");
    try {
      await api.setBotProfile(botId, file, held.text, text);
      setConflict(false);
      await load();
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
      <Field accessibilityLabel={file} placeholder="Nothing here yet" value={text} onChangeText={(value) => { setNote(""); setText(value); }} area scrollEnabled={false} autoCapitalize="none" autoCorrect={false} style={{ minHeight: minHeight ?? Math.max(220, height * 0.45) }} />
      <T variant="caption" color="muted">{note || help || held.purpose}</T>
      <Button title={busy ? "Saving…" : "Save"} onPress={() => void save()} disabled={!dirty || busy} />
      {(conflict || dirty) && <Button title={conflict ? "Reload, keep my text" : "Revert"} variant="ghost" size="sm" onPress={() => (conflict ? void load(true).then(() => setConflict(false)) : setText(held.text))} style={{ alignSelf: "center" }} />}
    </>
  );
}

/** A bot's profile files (`/bot/[id]/profile`): a tab for each file it reads with each turn. The owner's alone. */
export default function ProfileFiles() {
  const { id, file } = useLocalSearchParams<{ id: string; file?: string }>();
  const bot = useBot(id);
  const supported = useCapability(PROFILE_FILES_CAPABILITY);
  const [tab, setTab] = useState<BotProfileFileName>(profileTab(file));
  if (!bot)
    return (
      <Sheet title="Profile files">
        <EmptyState title="This bot is gone" />
      </Sheet>
    );
  return (
    <Sheet title="Profile files" action="Done" onAction={() => router.back()}>
      {!supported ? (
        <EmptyState title="Update the app on your computer" />
      ) : (
        <>
          <Segmented options={PROFILE_TABS} value={tab} onChange={setTab} />
          <ProfileFileField key={tab} botId={bot.id} file={tab} />
        </>
      )}
    </Sheet>
  );
}
