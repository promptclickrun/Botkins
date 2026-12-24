import { router, useLocalSearchParams } from "expo-router";
import { Shuffle, Sparkles } from "lucide-react-native";
import { useState } from "react";
import { ScrollView, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { type BotkinLook, type LookOptions, cleanLook, hostLook, lookOf, randomLook, sameLook } from "@/data/botLook";
import { useAvatarGenerator } from "@/state/avatarGenerator";
import { useBot } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { Button, EmptyState, Sheet, space, useBackLayer } from "@/ui";
import { GeneratedCaption, generatedArt, GeneratePanel, useGenerateAvatar } from "./GenerateAvatar";
import { LookEditor, useLookOptions } from "./LookEditor";
import { LookStage } from "./LookStage";

const PORTRAIT = 128;

/** Picks a bot's character, eyes and colors, with the bot always in view. */
export default function BotStudio() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const bot = useBot(id);
  const options = useLookOptions();
  const [busy, setBusy] = useState(false);
  if (!bot) return (
      <Sheet title="Bot Studio">
        <EmptyState title="This bot is gone" />
      </Sheet>
    );
  const save = async (look: BotkinLook) => {
    setBusy(true);
    const done = await attempt(api["link.setLook"](bot.id, hostLook(cleanLook(look), options.capabilities)).then(() => true));
    setBusy(false);
    if (done) router.back();
  };
  return <Studio key={bot.id} saved={lookOf(bot)} options={options} busy={busy} save={save} hostId={bot.hostId} />;
}

/** `hostId` is the computer the bot is on, which draws and keeps generated faces. */
export function Studio({ saved, options, busy, save, close, hostId }: {
  saved: BotkinLook;
  options: LookOptions;
  busy?: boolean;
  save: (look: BotkinLook) => void;
  close?: () => void;
  hostId?: string | null;
}) {
  const insets = useSafeAreaInsets();
  const [look, setLook] = useState(saved);
  const [dragging, setDragging] = useState(false);
  const [stageEnd, setStageEnd] = useState(0);
  const avatars = useAvatarGenerator(hostId);
  // A saved face is chosen here and reaches the bot only with the Studio's own Save.
  const flow = useGenerateAvatar({ available: avatars.available, canRefine: avatars.canRefine, scope: avatars.hostId, generate: avatars.generate, save: avatars.save, onSaved: (head) => setLook({ head, palette: "original" }) });
  const changed = !sameLook(look, saved);
  useBackLayer("sheet", () => {
    flow.close();
    return true;
  }, flow.shown);

  return (
    <Sheet
      title="Bot Studio"
      action="Save"
      onAction={() => save(look)}
      onClose={flow.shown ? flow.close : close}
      actionDisabled={!changed || flow.shown}
      actionLoading={busy}
      scroll={false}
      contentStyle={{ paddingHorizontal: 0, paddingBottom: 0, gap: 0 }}
    >
      <View onLayout={(e) => setStageEnd(e.nativeEvent.layout.y + e.nativeEvent.layout.height)} style={{ paddingHorizontal: space.xl, paddingBottom: space.md }}>
        <LookStage look={look} size={PORTRAIT} art={generatedArt(flow, PORTRAIT)}>
          {flow.shown ? (
            <GeneratedCaption flow={flow} />
          ) : (
            <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "center", gap: space.sm }}>
              {avatars.available && <Button title="Generate avatar" icon={Sparkles} variant="secondary" size="sm" disabled={busy} onPress={flow.begin} accessibilityLabel="Generate avatar" />}
              <Button title="Shuffle" icon={Shuffle} variant="secondary" size="sm" disabled={busy} onPress={() => setLook(randomLook(options))} accessibilityLabel="Shuffle look" />
            </View>
          )}
        </LookStage>
      </View>
      <ScrollView
        style={{ flex: 1 }}
        scrollEnabled={!dragging && !flow.shown}
        accessibilityElementsHidden={flow.shown}
        importantForAccessibility={flow.shown ? "no-hide-descendants" : "auto"}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        automaticallyAdjustKeyboardInsets
        contentContainerStyle={{ paddingHorizontal: space.xl, paddingTop: space.sm, paddingBottom: insets.bottom + space.xxl }}
        showsVerticalScrollIndicator={false}
      >
        <LookEditor value={look} onChange={setLook} {...options} onDragging={setDragging} yours={avatars.available ? avatars.yours : undefined} />
      </ScrollView>
      {flow.shown && (
        <View style={StyleSheet.absoluteFill} pointerEvents="box-none" accessibilityViewIsModal onAccessibilityEscape={flow.close}>
          <GeneratePanel flow={flow} top={stageEnd + space.xs} />
        </View>
      )}
    </Sheet>
  );
}
