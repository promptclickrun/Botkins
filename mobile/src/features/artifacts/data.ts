// Artifacts ("artifacts-v1") as the phone reads them: pages of a bot's list, thumbnails, files
// downloaded in pieces into the phone's cache, and which paths in a chat the computer knows. Nothing
// here is kept past the computer in use: `onComputerChange` empties all of it.
import { Directory, File, Paths } from "expo-file-system";
import { type Href, router } from "expo-router";
import { useEffect, useMemo, useRef, useState } from "react";
import { create } from "zustand";
import { mediaModule } from "@/device/native";
import { detectPaths, type PathSpan } from "@/features/chat/paths";
import { fileIntent } from "@/features/market/recipeIntent";
import { fromUtf8, unb64u } from "@/link/crypto";
import { nextTransferChunkBytes, relayPressure, transferYieldMs } from "@/link/relay";
import type { Artifact, ArtifactPage } from "@/link/types";
import { cleanFileName } from "@/state/fileText";
import { useCapability, useHostCapability, useOnline, usePart } from "@/state/hooks";
import { hostOfId } from "@/state/unified";
import { api } from "@/state/link";
import { onComputerChange, showToast, useApp } from "@/state/store";
import type { PathLinks } from "@/ui";
import { openPageBeside } from "@/features/face/layout/beside";
import { FolderCache } from "../files/folderCache";
import { readWholePage } from "../../../../desktop/src/shared/htmlFile";
import { PAGE_PREVIEW, type PageScreen, type PageVersion, readVersions } from "../../../../desktop/src/shared/pagePreview";
import { artifactKey, artifactSlot, artifactVersion } from "../../../../desktop/src/shared/artifactVersion";
import { type Filter, inFilter, inlineOriginal, type Known, kindOf, linkKey, mediaOf, type MessagePart, messageParts, PathResolver, TEXT_LIMIT, textView, uniquePaths } from "./logic";
import { isGif } from "../../../../desktop/src/shared/chatGif";

const errorText = (error: unknown, fallback: string) => (error instanceof Error && error.message ? error.message : fallback);

/** FIFO concurrency limiter so gallery thumbnails and downloads never saturate the relay's request slots. */
function createGate(limit: () => number) {
  let active = 0;
  const waiting: Array<() => void> = [];
  const pump = () => {
    while (active < Math.max(1, limit()) && waiting.length > 0) {
      active++;
      waiting.shift()!();
    }
  };
  return async <T>(work: () => Promise<T>): Promise<T> => {
    await new Promise<void>((resolve) => {
      waiting.push(resolve);
      pump();
    });
    try {
      return await work();
    } finally {
      active = Math.max(0, active - 1);
      pump();
    }
  };
}

const thumbGate = createGate(() => (useApp.getState().route === "relay" ? 2 : 4));
const downloadGate = createGate(() => (useApp.getState().route === "relay" ? 1 : 2));
const pause = (ms: number) => (ms > 0 ? new Promise<void>((resolve) => setTimeout(resolve, ms)) : Promise.resolve());

// ---- Artifacts the phone has seen, so a preview can show its name at once

const seen = new Map<string, Artifact>();
export function remember(artifact: Artifact) {
  seen.delete(artifact.id);
  seen.set(artifact.id, artifact);
  if (seen.size > 300) seen.delete(seen.keys().next().value as string);
}
export const remembered = (id: string) => seen.get(id);

type GallerySession = { items: Artifact[]; index: number };
const galleries = new Map<string, GallerySession>();
let gallerySeq = 0;

/** Opens the fullscreen swipeable media gallery starting at `initialIndex`. */
export function openMediaGallery(items: readonly Artifact[], initialIndex = 0) {
  if (!items.length) return;
  items.forEach(remember);
  const key = String(++gallerySeq);
  const index = Math.max(0, Math.min(initialIndex, items.length - 1));
  galleries.set(key, { items: [...items], index });
  if (galleries.size > 12) galleries.delete(galleries.keys().next().value as string);
  router.push(("/artifacts/gallery?key=" + encodeURIComponent(key)) as unknown as Href);
}

export const readMediaGallery = (key: string): GallerySession | undefined => galleries.get(key);

/** A folder's own list. (The routes are new: typed routes learn them the next time Metro starts.) */
export const folderHref = (artifact: Artifact) => ("/artifacts?botId=" + encodeURIComponent(artifact.botId) + "&folder=" + encodeURIComponent(artifact.id) + "&title=" + encodeURIComponent(artifact.name)) as unknown as Href;

/** Opens an artifact: a folder as its list, anything else as its preview. On iPhone Duo a page opens in the chat in front, which stays mounted. */
export function openArtifact(artifact: Artifact) {
  remember(artifact);
  const page = textView(artifact) === "page";
  if (page && openPageBeside(artifact.id)) return;
  if (artifact.kind === "folder") router.push(folderHref(artifact));
  else router.push(("/artifacts/view?id=" + encodeURIComponent(artifact.id) + (page ? "&page=1" : "")) as unknown as Href);
}

export async function reviewRecipeAttachment(artifact: Artifact) {
  try {
    const { text, cut } = await readText(artifact.id);
    if (cut) throw new Error("This recipe is too large.");
    router.push(fileIntent(artifact.name, text));
  } catch (error) {
    showToast(errorText(error, "Couldn't open this recipe."), "error");
  }
}

// ---- Lists

type ListState = { items: Artifact[]; cursor: string | null; loaded: boolean; error?: string; loadingMore: boolean };
const EMPTY: ListState = { items: [], cursor: null, loaded: false, loadingMore: false };
/**
 * The first page of each list opened (a bot's, a folder's), so a folder opened again shows at once and is
 * read again behind it. Emptied when the index changes (revs.artifacts), on pull to refresh, when the
 * link comes back and when the computer changes.
 */
const firstPages = new FolderCache<ArtifactPage>(100);
onComputerChange(() => firstPages.clear());
let firstPagesFor = "";

/**
 * A bot's artifacts, newest first, a page at a time. Read again when the index changes on the computer
 * (revs.artifacts), and kept on screen while that happens (a fresh read starts again at the first page).
 * Nothing is asked while `enabled` is false (no "artifacts-v1").
 */
export function useArtifactList({ botId, folder, filter = "all", enabled = true }: { botId: string; folder?: string; filter?: Filter; enabled?: boolean }) {
  const revision = usePart("revs")?.artifacts;
  const online = useOnline();
  const [state, setState] = useState<ListState>(EMPTY);
  const [refreshing, setRefreshing] = useState(false);
  const [tries, setTries] = useState(0);
  // Each first page asked for has a number; an answer to an older one is dropped.
  const asked = useRef(0);
  // Pull to refresh waits for the answer.
  const waiting = useRef<(() => void)[]>([]);
  const key = botId + "\u0000" + (folder ?? "") + "\u0000" + filter;
  const held = useRef(key);

  useEffect(() => {
    // The index moved, or the link came back or went: what is kept may be old.
    const freshness = String(revision ?? 0) + ":" + String(online);
    if (firstPagesFor !== freshness) {
      firstPagesFor = freshness;
      firstPages.clear();
    }
    if (!enabled || !online || !botId) return;
    const number = ++asked.current;
    const kept = firstPages.peek(key);
    if (held.current !== key) {
      // Another list: what is kept for it shows at once (then is read again); else what was shown for the
      // last one goes, except what still fits the filter, and the loading grid stands in for the rest.
      const sameFolder = held.current.split("\u0000").slice(0, 2).join("\u0000") === key.split("\u0000").slice(0, 2).join("\u0000");
      held.current = key;
      setState((now) => (kept ? { items: kept.value.items, cursor: kept.value.nextCursor, loaded: true, loadingMore: false } : sameFolder ? { ...now, items: now.items.filter((item) => inFilter(filter, item)), cursor: null, error: undefined, loaded: false } : EMPTY));
    }
    if (kept) firstPages.drop(key);
    firstPages.load(key, () => api["artifacts.list"]({ botId, ...(folder && { folder }), ...(kindOf(filter) && { kind: kindOf(filter) }) })).then(
      (page: ArtifactPage) => {
        if (number !== asked.current) return;
        page.items.forEach(remember);
        setState({ items: page.items, cursor: page.nextCursor, loaded: true, loadingMore: false });
        for (const done of waiting.current.splice(0)) done();
      },
      (error: unknown) => {
        if (number !== asked.current) return;
        setState((now) => ({ ...now, loaded: true, loadingMore: false, error: errorText(error, "Couldn't load the artifacts.") }));
        for (const done of waiting.current.splice(0)) done();
      },
    );
  }, [enabled, online, botId, folder, filter, key, revision, tries]);

  const more = () => {
    const cursor = state.cursor;
    if (!cursor || state.loadingMore || !online) return;
    const number = asked.current;
    setState((now) => ({ ...now, loadingMore: true }));
    api["artifacts.list"]({ botId, ...(folder && { folder }), ...(kindOf(filter) && { kind: kindOf(filter) }), cursor }).then(
      (page: ArtifactPage) => {
        if (number !== asked.current) return;
        page.items.forEach(remember);
        setState((now) => {
          const have = new Set(now.items.map((item) => item.id));
          return { ...now, items: [...now.items, ...page.items.filter((item) => !have.has(item.id))], cursor: page.nextCursor, loadingMore: false };
        });
      },
      () => number === asked.current && setState((now) => ({ ...now, loadingMore: false })),
    );
  };

  const refresh = async () => {
    if (!online) return;
    firstPages.clear();
    setRefreshing(true);
    // Done when the answer comes, or after a while if it doesn't.
    await new Promise<void>((done) => {
      waiting.current.push(done);
      setTimeout(done, 15_000);
      setTries((n) => n + 1);
    });
    setRefreshing(false);
  };

  // While the filter's answer is on its way, what is shown already fits it.
  const items = useMemo(() => state.items.filter((item) => inFilter(filter, item)), [state.items, filter]);
  return { items, loaded: state.loaded, error: state.error, end: state.cursor === null, loadingMore: state.loadingMore, more, refresh, refreshing, retry: () => setTries((n) => n + 1) };
}

// ---- Thumbnails, kept in memory (a bounded number)

const THUMBS = 120;
let computerGeneration = 0;
type Thumb = { version: string; uri: string | null; result: Promise<string | null> };
const thumbs = new Map<string, Thumb>();

/** The size of a list's small picture, and of the one a message draws in place (the largest the computer makes). */
const THUMB = 160;
const THUMB_LARGE = 512;
const thumbSlot = (item: Artifact, size: number) => size + "\u0000" + artifactSlot(item);

/** The small picture as a data URI, or null when the computer has none. */
export function loadThumbnail(item: Artifact, size = THUMB, screen?: PageScreen): Promise<string | null> {
  const slot = thumbSlot(item, size);
  const version = artifactVersion(item);
  const held = thumbs.get(slot);
  if (held?.version === version) return held.result;
  const computer = computerGeneration;
  // A late response can only update its own entry, never the replacement's.
  const entry: Thumb = {
    version, uri: null,
    result: thumbGate(async () => computer === computerGeneration ? api["artifacts.thumbnail"](item.id, { size, ...(screen && { screen }) }) : null)
      .then((thumb) => {
        if (thumb && typeof thumb.data === "string" && /^image\/[\w.+-]+$/.test(thumb.mime)) entry.uri = "data:" + thumb.mime + ";base64," + thumb.data;
        return entry.uri;
      })
      .catch(() => {
        if (thumbs.get(slot) === entry) thumbs.delete(slot);
        return null;
      }),
  };
  thumbs.delete(slot);
  thumbs.set(slot, entry);
  if (thumbs.size > THUMBS) thumbs.delete(thumbs.keys().next().value!);
  return entry.result;
}

/**
 * A picture to draw in a message, where its MEDIA: line was. The computer's small picture comes
 * first when it makes one. The file itself is read when it is small enough to be worth a sharp
 * picture, or when there is no small picture at all (a server host has nothing to make one with).
 * `settled` says nothing more is coming: with no `uri` then, the picture can only be opened.
 */
export function useInlinePicture(artifact: Artifact, visible = true) {
  const can = useCapability("artifacts-v1");
  const [state, setState] = useState<{ key: string; uri: string | null; settled: boolean; original?: boolean }>();
  const key = artifactKey(artifact);
  const { kind } = artifact;
  const size = artifact.size ?? 0;
  const gif = isGif(artifact);
  const load = !gif || visible;
  useEffect(() => {
    if (!can || (kind !== "image" && !gif) || !load) return;
    let live = true;
    const computer = computerGeneration;
    void loadThumbnail(artifact, THUMB_LARGE).then(async (thumb) => {
      if (!live || computer !== computerGeneration) return;
      const whole = inlineOriginal(size, !!thumb, gif);
      setState({ key, uri: thumb, settled: !whole });
      if (!whole) return;
      const file = await download(artifact).catch(() => null);
      if (live) setState({ key, uri: file ?? thumb, settled: true, original: !!file });
    });
    return () => {
      live = false;
    };
  }, [can, key, kind, size, gif, load]);
  if (!can || (kind !== "image" && !gif)) return { uri: null, settled: true, original: false };
  return state?.key === key ? state : { uri: null, settled: false, original: false };
}

/** The thumbnail for an image, video or PDF, once loaded. */
export function useThumbnail(artifact: Artifact, size = THUMB): string | null {
  const can = useCapability("artifacts-v1");
  const wanted = can && (artifact.kind === "image" || artifact.kind === "video" || artifact.mime === "application/pdf");
  const slot = thumbSlot(artifact, size);
  const version = artifactVersion(artifact);
  const key = slot + "\u0000" + version;
  const [loaded, setLoaded] = useState<{ key: string; uri: string | null }>();
  useEffect(() => {
    if (!wanted) return;
    let live = true;
    void loadThumbnail(artifact, size).then((uri) => live && setLoaded({ key, uri }));
    return () => {
      live = false;
    };
  }, [wanted, artifact.id, size, key]);
  if (!wanted) return null;
  const held = thumbs.get(slot);
  return loaded?.key === key ? loaded.uri : held?.version === version ? held.uri : null;
}

// ---- Pages: HTML files shown full size ("page-preview-v1")

/** Whether the computer a file is on keeps versions of its pages and draws their pictures. */
export const usePagePreview = (id: string) => useHostCapability(PAGE_PREVIEW, useApp((state) => hostOfId(id, state.pairing?.serverId ?? null)));

/** The computer's picture of the top of a page. `settled` with no `uri`: it has none (an older computer, or nothing to draw it with). */
export function usePagePicture(artifact: Artifact, screen?: PageScreen): { uri: string | null; settled: boolean } {
  const can = usePagePreview(artifact.id);
  const online = useOnline();
  const slot = thumbSlot(artifact, THUMB_LARGE);
  const version = artifactVersion(artifact);
  const key = slot + "\u0000" + version;
  const [loaded, setLoaded] = useState<{ key: string; uri: string | null }>();
  useEffect(() => {
    if (!can || !online) return;
    let live = true;
    void loadThumbnail(artifact, THUMB_LARGE, screen).then((uri) => live && setLoaded({ key, uri }));
    return () => {
      live = false;
    };
  }, [can, online, key]);
  if (!can) return { uri: null, settled: true };
  const held = thumbs.get(slot);
  if (held?.version === version && held.uri) return { uri: held.uri, settled: true };
  return loaded?.key === key ? { uri: loaded.uri, settled: true } : { uri: null, settled: false };
}

/** A page short enough to draw live on its card, kept by its version: a row that comes back into view asks for nothing. */
const cardPages = new Map<string, Promise<string | null>>();
onComputerChange(() => cardPages.clear());
export function cardPage(item: Artifact): Promise<string | null> {
  const key = artifactKey(item);
  const held = cardPages.get(key);
  if (held) return held;
  const text = readText(item.id).then((read) => (read.cut ? null : read.text));
  cardPages.set(key, text);
  text.catch(() => cardPages.delete(key));
  if (cardPages.size > 8) cardPages.delete(cardPages.keys().next().value!);
  return text;
}

/** The saved version each open page shows instead of the newest, by the file's id. The Versions sheet sets it. */
export const usePickedVersions = create<Record<string, number | undefined>>(() => ({}));
export const pickVersion = (id: string, version?: number) => usePickedVersions.setState({ [id]: version });

export const readPageVersions = async (id: string): Promise<PageVersion[]> => readVersions(await api["artifacts.read"](id, { versions: true }));

/** Tells the computer the box a page is drawn in here, so a bot can check its page at this size. */
export const notePageScreen = (id: string, screen: PageScreen) => void api["artifacts.read"](id, { offset: 0, length: 1, screen }).catch(() => {});

/**
 * A file's own description, read when it opens and again when the computer's index changes. When online,
 * wait for that read before showing or sharing a cached file.
 */
export function useArtifactFile(id: string) {
  const can = useCapability("artifacts-v1");
  const online = useOnline();
  const revision = usePart("revs")?.artifacts;
  const [checked, setChecked] = useState<Artifact>();
  const [failed, setFailed] = useState<string>();
  const [tries, setTries] = useState(0);
  useEffect(() => {
    if (!can || !online || !id) return;
    let live = true;
    readArtifact(id).then(
      (found) => {
        if (!live) return;
        setChecked(found);
        setFailed(undefined);
      },
      (error: unknown) => live && setFailed(errorText(error, "Couldn't open that file.")),
    );
    return () => {
      live = false;
    };
  }, [can, online, id, tries, revision]);
  return { can, online, checked, current: checked ?? (!online ? remembered(id) : undefined), failed, retry: () => setTries((n) => n + 1) };
}

// ---- Reading

/** The artifact itself, by a first small read. */
export async function readArtifact(id: string): Promise<Artifact> {
  const chunk = await api["artifacts.read"](id, { length: 1 });
  remember(chunk.artifact);
  return chunk.artifact;
}

/** The first 512 KB of a file as text, and whether there is more. */
export async function readText(id: string): Promise<{ text: string; cut: boolean }> {
  const chunk = await api["artifacts.read"](id, { offset: 0, length: TEXT_LIMIT });
  return { text: chunk.data ? fromUtf8(unb64u(chunk.data)) : "", cut: chunk.nextOffset !== null };
}

/** An HTML file whole, for its rendered preview (the rule is shared with the computer's window), or its saved version `at`. */
export async function readPage(item: Artifact, at?: number): Promise<{ text: string; whole: boolean }> {
  const partSize = nextTransferChunkBytes({
    route: useApp.getState().route,
    direction: "download",
    pressure: useApp.getState().route === "relay" ? relayPressure().level : 0,
    cap: TEXT_LIMIT,
  });
  const { bytes, whole } = await readWholePage(async (offset, length) => {
    const chunk = await api["artifacts.read"](item.id, { offset, length, ...(at && { at }) });
    if (!at && item.version && chunk.artifact.version !== item.version) throw new Error("The file changed. Open it again.");
    return { data: chunk.data ? unb64u(chunk.data) : new Uint8Array(), nextOffset: chunk.nextOffset };
  }, partSize);
  return { text: fromUtf8(bytes), whole };
}

// ---- Downloads into the phone's cache

type Download = { version: string; progress: number; uri?: string; error?: string };
const useDownloads = create<Record<string, Download>>(() => ({}));
type Transfer = { version: string; stop: boolean; result: Promise<string> };
const running = new Map<string, Transfer>();

/** Never render the previous file (or reuse its large-download consent) while effects catch up. */
export function useDownload(item: Artifact) {
  const slot = artifactSlot(item);
  const version = artifactVersion(item);
  return useDownloads((all) => all[slot]?.version === version ? all[slot] : undefined);
}

export function cachedUri(item: Artifact) {
  const done = useDownloads.getState()[artifactSlot(item)];
  if (done?.uri && done.version === artifactVersion(item)) {
    try {
      if (new File(done.uri).exists) return done.uri;
    } catch {
      // The OS may have evicted this file.
    }
  }
  return undefined;
}

// The newest downloads are kept on the phone; older ones are deleted.
const KEEP_FILES = 16;
const kept = new Map<string, Directory>();
const root = () => new Directory(Paths.cache, "botkins-artifacts");
let transferSeq = 0;

function discard(folder: Directory | undefined) {
  try {
    if (folder?.exists) folder.delete();
  } catch {
    // Already gone.
  }
}

function evict(slot: string) {
  discard(kept.get(slot));
  kept.delete(slot);
  setDownload(slot, undefined);
}

const setDownload = (id: string, next: Download | undefined) =>
  useDownloads.setState((all) => {
    if (next) return { ...all, [id]: next };
    const { [id]: _, ...rest } = all;
    return rest;
  }, true);

/**
 * Downloads a whole file in pieces into the phone's cache, appending each piece as it comes (a big
 * file is never held in memory). Resolves to its `file://` uri. Asked twice, it downloads once.
 */
export function download(artifact: Artifact): Promise<string> {
  const uri = cachedUri(artifact);
  if (uri) return Promise.resolve(uri);
  const slot = artifactSlot(artifact);
  const version = artifactVersion(artifact);
  const previous = running.get(slot);
  if (previous && !previous.stop && previous.version === version) return previous.result;
  if (previous) previous.stop = true;
  if (kept.has(slot)) evict(slot);

  // Each transfer owns its folder. A replacement gets a fresh native viewer URI and an
  // older write finishing late cannot delete or append to the replacement's file.
  const folder = new Directory(root(), `${Date.now()}-${++transferSeq}`);
  const result = downloadGate(async () => {
    try {
      if (job.stop) throw new Error("Stopped.");
      const file = new File(folder, cleanFileName(artifact.name, "file"));
      folder.create({ intermediates: true });
      file.create({ overwrite: true });
      let offset: number | null = 0;
      const startRoute = useApp.getState().route;
      let chunkSize = nextTransferChunkBytes({
        route: startRoute,
        direction: "download",
        pressure: startRoute === "relay" ? relayPressure().level : 0,
        cap: TEXT_LIMIT,
      });
      while (offset !== null) {
        if (job.stop) throw new Error("Stopped.");
        const started = Date.now();
        const chunk = await api["artifacts.read"](artifact.id, { offset, length: chunkSize });
        const rttMs = Math.max(0, Date.now() - started);
        if (job.stop) throw new Error("Stopped.");
        if (chunk.artifact.version !== artifact.version || chunk.artifact.size !== artifact.size) throw new Error("The file changed. Open it again.");
        // Check the decoded length without holding a second copy of each chunk in memory.
        const count = Math.floor(chunk.data.replace(/=+$/, "").length * 3 / 4);
        const end: number = offset + count;
        const validEnd = chunk.nextOffset === null ? artifact.size === null || end === artifact.size : count > 0 && chunk.nextOffset === end;
        if (chunk.offset !== offset || !validEnd) throw new Error("The file couldn't be read.");
        if (chunk.data) await file.write(chunk.data, { encoding: "base64", append: true });
        if (job.stop) throw new Error("Stopped.");
        offset = chunk.nextOffset;
        const size = artifact.size ?? 0;
        setDownload(slot, { version, progress: size > 0 ? Math.min(1, end / size) : 0 });
        if (offset !== null) {
          const route = useApp.getState().route;
          const pressure = route === "relay" ? relayPressure().level : 0;
          chunkSize = nextTransferChunkBytes({ current: chunkSize, route, direction: "download", rttMs, pressure, cap: TEXT_LIMIT });
          await pause(transferYieldMs({ route, rttMs, pressure }));
        }
      }
      kept.set(slot, folder);
      while (kept.size > KEEP_FILES) evict(kept.keys().next().value!);
      setDownload(slot, { version, progress: 1, uri: file.uri });
      return file.uri;
    } catch (error) {
      discard(folder);
      const text = errorText(error, "Couldn't download that file.");
      if (running.get(slot) === job) setDownload(slot, job.stop ? undefined : { version, progress: 0, error: text });
      throw new Error(text);
    } finally {
      if (running.get(slot) === job) running.delete(slot);
    }
  });
  const job: Transfer = { stop: false, version, result };
  running.set(slot, job);
  setDownload(slot, { version, progress: 0 });
  return result;
}

/** Stops a download that is under way (leaving the preview). */
export function stopDownload(item: Artifact) {
  const job = running.get(artifactSlot(item));
  if (job?.version === artifactVersion(item)) job.stop = true;
}

/** Puts a picture or a video in the photo library, asking only to add. */
export async function saveToPhotos(uri: string): Promise<void> {
  const Media = mediaModule();
  if (!Media) throw new Error("This needs the newest Botkins app.");
  const answer = await Media.requestPermissionsAsync(true);
  if (!answer.granted) throw new Error("Allow Botkins to add photos in Settings.");
  await Media.Asset.create(uri);
}

// ---- Paths in a chat

type Links = { byChat: Record<string, Known> };
export const useArtifactPaths = create<Links>(() => ({ byChat: {} }));
const resolver = new PathResolver(
  (chatId, paths) => api["artifacts.resolve"]({ chatId, paths }).then((answer) => (Array.isArray(answer?.items) ? answer.items : [])),
  (chatId, known) => useArtifactPaths.setState((links) => ({ byChat: { ...links.byChat, [chatId]: known } })),
);

// An already resolved MEDIA: path can now point at new bytes, even under the same ID.
useApp.subscribe((state, before) => {
  const now = state.parts.revs?.artifacts;
  const was = before.parts.revs?.artifacts;
  if (now !== undefined && now !== was) resolver.refresh();
});

// Another computer: nothing of the last one is shown.
onComputerChange(() => {
  computerGeneration++;
  resolver.reset();
  useArtifactPaths.setState({ byChat: {} });
  seen.clear();
  galleries.clear();
  thumbs.clear();
  for (const flag of running.values()) flag.stop = true;
  running.clear();
  kept.clear();
  useDownloads.setState({}, true);
  discard(root());
});

const NO_SPANS: PathSpan[] = [];
// A chat's list mounts a message's row again each time it scrolls back into view. The paths in a
// text are found once and kept by the text (the last SPAN_TEXTS texts), not looked for at every mount.
const SPAN_TEXTS = 300;
/** The texts themselves are the keys, so the cache is also bounded by how much text it holds. */
const SPAN_CHARS = 600_000;
const spansByText = new Map<string, PathSpan[]>();
let spanChars = 0;
function spansOf(text: string): PathSpan[] {
  const held = spansByText.get(text);
  if (held) return held;
  let spans = NO_SPANS;
  try {
    spans = detectPaths(text);
  } catch {
    // Whatever the text, a message is still shown.
  }
  // A text too long to keep is looked through each time; it is rare, and it must not empty the cache.
  if (text.length > SPAN_CHARS / 4) return spans;
  spansByText.set(text, spans);
  spanChars += text.length;
  while (spansByText.size > SPAN_TEXTS || spanChars > SPAN_CHARS) {
    const oldest = spansByText.keys().next().value!;
    spansByText.delete(oldest);
    spanChars -= oldest.length;
  }
  return spans;
}

/**
 * The paths in a message that the computer knows, as links for `Markdown`, and its MEDIA:
 * attachments. Nothing is asked without "artifacts-v1", or while `active` is false (a reply still
 * being written).
 */
export function useMessageLinks(chatId: string, text: string, active: boolean): { paths?: PathLinks; media: Artifact[]; /** The message in order, each attachment where it was written; undefined while it has none. */ parts?: MessagePart[] } {
  const can = useCapability("artifacts-v1");
  const on = can && active && !!chatId && !!text;
  const spans = useMemo(() => (on ? spansOf(text) : NO_SPANS), [on, text]);
  const wanted = useMemo(() => uniquePaths(spans), [spans]);
  const wantedKey = wanted.join("\u0000");
  useEffect(() => {
    if (wantedKey) return resolver.watch(chatId, wantedKey.split("\u0000"));
  }, [chatId, wantedKey]);
  // Only a change to what this message's links point at draws it again.
  const key = useArtifactPaths((links) => (spans.length ? linkKey(spans, links.byChat[chatId]) : ""));
  return useMemo(() => {
    if (!key) return { media: [] };
    const known = useArtifactPaths.getState().byChat[chatId];
    const byPath = new Map<string, Artifact>();
    for (const span of spans) {
      const artifact = known?.[span.path];
      if (artifact) byPath.set(span.path, artifact);
    }
    const paths: PathLinks = {
      has: (path) => byPath.has(path),
      find: (part) => spansOf(part).filter((span) => byPath.has(span.path)),
      open: (path) => {
        const artifact = byPath.get(path);
        if (artifact) openArtifact(artifact);
      },
    };
    const media = mediaOf(spans, known);
    return { paths, media, ...(media.length > 0 && { parts: messageParts(text, spans, known) }) };
  }, [key, chatId, spans, text]);
}

const NO_ATTACHMENTS: Record<string, Artifact> = {};

/** Resolves `message.attachments` paths via the chat's artifact resolver so user-sent photos/videos render inline. */
export function useMessageAttachments(
  chatId: string,
  attachments: readonly { path: string; name: string }[] | undefined,
  active: boolean,
): Record<string, Artifact> {
  const can = useCapability("artifacts-v1");
  const on = can && active && !!chatId && !!attachments?.length;
  const pathsKey = useMemo(() => {
    if (!on || !attachments) return "";
    const unique: string[] = [];
    const seenPath = new Set<string>();
    for (const att of attachments) {
      if (!att.path || seenPath.has(att.path)) continue;
      seenPath.add(att.path);
      unique.push(att.path);
    }
    return unique.join("\u0000");
  }, [on, attachments]);

  useEffect(() => {
    if (pathsKey) return resolver.watch(chatId, pathsKey.split("\u0000"));
  }, [chatId, pathsKey]);

  const matchKey = useArtifactPaths((links) => {
    if (!pathsKey) return "";
    const known = links.byChat[chatId];
    if (!known) return "";
    return pathsKey
      .split("\u0000")
      .map((p) => {
        const hit = known[p];
        return hit ? p + "\u0000" + artifactKey(hit) : "";
      })
      .filter(Boolean)
      .join("\u0001");
  });

  return useMemo(() => {
    if (!matchKey) return NO_ATTACHMENTS;
    const known = useArtifactPaths.getState().byChat[chatId];
    if (!known) return NO_ATTACHMENTS;
    const out: Record<string, Artifact> = {};
    for (const p of pathsKey.split("\u0000")) {
      const hit = known[p];
      if (hit) out[p] = hit;
    }
    return out;
  }, [matchKey, chatId, pathsKey]);
}
