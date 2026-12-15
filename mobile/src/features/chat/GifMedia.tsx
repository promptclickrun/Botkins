import { Image } from "expo-image";
import { Pause, Play } from "lucide-react-native";
import { createContext, useContext, useEffect, useRef, useState } from "react";
import { FlatList, KeyboardAvoidingView, Linking, Modal, Platform, Pressable, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { showToast } from "@/state/store";
import { useAppActive } from "@/state/useAppActive";
import { radius, space, T, useOnShow, useTheme } from "@/ui";
import { useReducedMotion } from "@/ui/liquid-glass/useReducedMotion";
import { giphyLink, type ChatGif } from "../../../../desktop/src/shared/chatGif";
import { gifById, gifPage } from "./giphy";

const key = (Platform.OS === "ios" ? process.env.EXPO_PUBLIC_GIPHY_IOS_KEY : process.env.EXPO_PUBLIC_GIPHY_ANDROID_KEY)?.trim();
export const MediaInView = createContext(true);

export function LocalGif({ uri, size, corner }: { uri: string; size: number; corner: number }) {
  const { play } = useGifMotion();
  return <Image key={String(play)} autoplay={play} source={{ uri }} contentFit="cover" style={{ width: size, height: size, borderRadius: corner }} />;
}

export function useGifMotion(active = true, identity?: string) {
  const shown = useOnShow(active);
  const inView = useContext(MediaInView);
  const visible = useAppActive(active && shown && inView);
  const reduced = useReducedMotion();
  const [requested, request] = useState<boolean>();
  useEffect(() => request(undefined), [identity, reduced]);
  const play = visible && (requested ?? !reduced);
  return { visible, play, toggle: () => request(!play) };
}

export function GifControl({ play, toggle }: { play: boolean; toggle: () => void }) {
  const Icon = play ? Pause : Play;
  return <Pressable accessibilityRole="button" accessibilityLabel={play ? "Pause GIF" : "Play GIF"} onPress={toggle}
    style={{ position: "absolute", left: 4, bottom: 4, width: 44, height: 44, alignItems: "center", justifyContent: "center" }}>
    <View style={{ padding: 8, backgroundColor: "rgba(0,0,0,0.75)", borderRadius: 18 }}><Icon size={16} color="white" /></View>
  </Pressable>;
}

function Rendition({ gif, play }: { gif: ChatGif; play: boolean }) {
  const [failed, setFailed] = useState(false);
  if (failed) return <T variant="caption">GIF unavailable</T>;
  return <Image key={String(play)} source={{ uri: !play && gif.still || gif.url }} cachePolicy="none" autoplay={play} contentFit="contain"
    accessibilityLabel={gif.title || "GIF"} style={{ width: "100%", height: "100%" }} onError={() => setFailed(true)} />;
}

/** The draft and chat keep only the ID. A rendition belongs to this mounted preview. */
export function GifPreview({ id, size }: { id: string; size?: number }) {
  const { colors } = useTheme();
  const { visible, play, toggle } = useGifMotion(true, id);
  const [gif, setGif] = useState<ChatGif>();
  const [error, setError] = useState("");
  useEffect(() => {
    if (!key || !visible || gif?.id === id) return;
    const controller = new AbortController();
    setError("");
    void gifById(key, id, controller.signal).then(item => {
      if (!controller.signal.aborted) setGif(item);
    }, (reason: unknown) => {
      if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : "GIF unavailable");
    });
    return () => controller.abort();
  }, [id, visible, gif?.id]);
  const width = size ?? 250;
  const height = size ?? (gif ? Math.max(80, Math.min(300, width * gif.height / gif.width)) : 180);
  const picture = (
    <View style={{ width, maxWidth: "100%", height, backgroundColor: colors.sunken, alignItems: "center", justifyContent: "center", overflow: "hidden", borderRadius: radius.md }}>
      {gif?.id === id && visible ? <Rendition gif={gif} play={play} /> : <T variant="caption" numberOfLines={3}>{!key ? "GIPHY" : error || "GIF"}</T>}
    </View>
  );
  if (size) return <View accessible accessibilityLabel={`${gif?.title || "GIF"} on GIPHY`}>
    {picture}
    <View style={{ position: "absolute", bottom: 0, alignSelf: "center", backgroundColor: "rgba(0,0,0,0.75)", borderRadius: 5, paddingHorizontal: 4 }}>
      <T variant="caption" weight="600" style={{ color: "white" }}>GIPHY</T>
    </View>
  </View>;
  return (
    <View style={{ maxWidth: "100%" }}>
      <View>{picture}{gif && visible && <GifControl play={play} toggle={toggle} />}</View>
      <Pressable accessibilityRole="link" accessibilityLabel={`Open ${gif?.title || "GIF"} on GIPHY`} style={{ minHeight: 44, justifyContent: "center" }}
        onPress={() => void Linking.openURL(giphyLink(id)).catch(() => showToast("Couldn't open GIPHY.", "error"))}>
        <T variant="caption" color="muted" numberOfLines={1}>{gif?.creator ? `${gif.creator} on GIPHY` : "Open on GIPHY"}</T>
      </Pressable>
    </View>
  );
}

function Results({ query, onPick }: { query: string; onPick: (id: string) => void }) {
  const { colors } = useTheme();
  const { visible, play } = useGifMotion();
  const [items, setItems] = useState<ChatGif[]>([]);
  const [offset, setOffset] = useState(0);
  const [next, setNext] = useState<number | null>(null);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const [shown, setShown] = useState(new Set<string>());
  const viewable = useRef(({ viewableItems }: { viewableItems: { item: ChatGif }[] }) => {
    setShown(new Set(viewableItems.map(token => token.item.id)));
  });
  useEffect(() => {
    if (!key || !visible) return;
    const controller = new AbortController();
    setError("");
    setNext(null);
    const timer = setTimeout(() => {
      void gifPage(key, query, offset, controller.signal).then(page => {
        if (controller.signal.aborted) return;
        setItems(previous => [...new Map([...previous, ...page.items].map(item => [item.id, item])).values()]);
        setNext(page.next ?? -1);
      }, (reason: unknown) => {
        if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : "Couldn't reach GIPHY.");
      });
    }, query && !offset ? 300 : 0);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [query, offset, retry, visible]);
  return (
    <FlatList data={items} numColumns={2} keyExtractor={item => item.id} keyboardShouldPersistTaps="handled"
      onViewableItemsChanged={viewable.current} columnWrapperStyle={{ gap: 6 }} contentContainerStyle={{ gap: 6 }}
      renderItem={({ item }) => (
        <Pressable accessibilityRole="button" accessibilityLabel={`Add ${item.title || "GIF"} to draft`} onPress={() => onPick(item.id)}
          style={{ flex: 1, maxWidth: "49%", aspectRatio: 1.42, overflow: "hidden", borderRadius: radius.md, backgroundColor: colors.sunken, justifyContent: "center" }}>
          {visible && shown.has(item.id) && <Rendition gif={item} play={play} />}
          {!!item.creator && <View style={{ position: "absolute", bottom: 0, paddingHorizontal: 5, backgroundColor: "rgba(0,0,0,0.7)" }}>
            <T variant="caption" numberOfLines={1} style={{ color: "white" }}>{item.creator}</T>
          </View>}
        </Pressable>
      )}
      ListFooterComponent={error ? <View><T>{error}</T><Pressable accessibilityRole="button" style={{ minHeight: 44, justifyContent: "center" }} onPress={() => setRetry(n => n + 1)}><T weight="600">Try again</T></Pressable></View>
        : next === null ? <T color="muted">Loading GIFs…</T>
        : next >= 0 ? <Pressable accessibilityRole="button" style={{ minHeight: 44, alignItems: "center", justifyContent: "center" }} onPress={() => setOffset(next)}><T weight="600">Show more</T></Pressable>
        : !items.length ? <T>No GIFs found. Try another search.</T> : undefined} />
  );
}

export function GifSheet({ onPick, close }: { onPick: (id: string) => void; close: () => void }) {
  const { colors, type } = useTheme();
  const [query, setQuery] = useState("");
  const insets = useSafeAreaInsets();
  return (
    <Modal transparent animationType="none" onRequestClose={close}>
      <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : undefined} style={{ flex: 1, justifyContent: "flex-end", backgroundColor: "rgba(0,0,0,0.3)" }}>
        <Pressable accessibilityLabel="Close GIFs" onPress={close} style={{ flex: 1 }} />
        <View style={{ height: "78%", backgroundColor: colors.raised, borderTopLeftRadius: 26, borderTopRightRadius: 26, padding: space.lg, paddingBottom: insets.bottom + space.sm, gap: space.sm }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, flexWrap: "wrap" }}>
            <T weight="700">Add a GIF</T>
            <View style={{ backgroundColor: "#111", borderRadius: 5, padding: 4, marginRight: "auto" }}>
              <Image source={require("../../../../desktop/src/shared/powered-by-giphy.png")} accessibilityLabel="Powered by GIPHY" style={{ width: 100, height: 27 }} />
            </View>
            <Pressable accessibilityRole="button" onPress={close} style={{ minHeight: 44, justifyContent: "center" }}><T>Cancel</T></Pressable>
          </View>
          {key ? <>
            <TextInput accessibilityLabel="Search GIPHY" placeholder="Search GIPHY" placeholderTextColor={colors.muted} autoCorrect={false} returnKeyType="search" maxLength={50}
              style={{ ...type.body, color: colors.ink, backgroundColor: colors.sunken, minHeight: 44, borderRadius: 22, paddingHorizontal: space.lg }} onChangeText={setQuery} />
            {!query.trim() && <T weight="600">Trending</T>}
            <Results key={query.trim()} query={query.trim()} onPick={onPick} />
          </> : <T>GIPHY search isn't configured in this build. Use Photo library or Choose files to attach a saved GIF.</T>}
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}
