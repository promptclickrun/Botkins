// One artifact, shown by its type: a picture to pinch and zoom, video and sound in a player, text
// and code (the first 512 KB), Markdown in the Plan reader (whole, editable, saved back to the
// file), an HTML page at full size (PageView.tsx), a PDF, or its name and size with Share. Share, Save to
// Photos (pictures and video) and Open chat sit beside the name.
import { Directory, File, Paths } from "expo-file-system";
import { Image } from "expo-image";
import { router, useLocalSearchParams } from "expo-router";
import { MenuView } from "@react-native-menu/menu";
import { CircleAlert, Download, ExternalLink, FolderPlus, ImageDown, MessageCircle, Package, Share } from "lucide-react-native";
import { useEffect, useMemo, useState } from "react";
import { MarkdownReader, type ReaderSource } from "@/features/chat/PlanReview";
import { ScrollView, Text, View } from "react-native";
import { WebView } from "react-native-webview";
import { openLink } from "@/ui/LinkHold";
import { useGifMotion } from "@/features/chat/GifMedia";
import type { Artifact } from "@/link/types";
import { useHostCapability, useHostMember, useOnline } from "@/state/hooks";
import { markdownTarget, readMarkdownArtifact, saveMarkdownArtifact } from "@/state/markdownFiles";
import { showToast, useApp } from "@/state/store";
import { hostOfId } from "@/state/unified";
import { Button, EmptyState, IconButton, Loading, Page, radius, space, T, useTheme } from "@/ui";
import { useFaceInsets } from "@/features/bots/FaceScroll";
import { FacePage } from "@/features/face/FacePage";
import { ArtifactThumb } from "./ArtifactBits";
// Code with line numbers and colors (a chat's files open here too, "workspace-files-v1").
import { CodeView } from "@/features/files/CodeView";
import { cutNote } from "@/features/files/tree";
import { cachedUri, download, folderHref, readText, remembered, saveToPhotos, stopDownload, useArtifactFile, useDownload, useThumbnail } from "./data";
import { errorText, fetchFile, openChat, shareArtifact, useProjectChoices } from "./fileActions";
import { artifactKey } from "../../../../desktop/src/shared/artifactVersion";
import { MARKDOWN_LIMIT } from "../../../../desktop/src/shared/markdownFile";
import { canSaveToPhotos, isBig, isTextPreview, type PreviewKind, previewKind, rowLine, sizeWords, TEXT_LIMIT, textView } from "./logic";
import { NativeVideo } from "./NativeVideo";
import { PageRoute } from "./PageView";
import { PdfEditor } from "./PdfEditor";

async function saveArtifact(artifact: Artifact) {
  try {
    const uri = await fetchFile(artifact);
    if (!uri) return;
    await saveToPhotos(uri);
    showToast("Saved to Photos", "success");
  } catch (error) {
    showToast(errorText(error, "Couldn't save that to Photos."), "error");
  }
}

/** "Add to a project…" in the bar ("project-artifacts-v1"): a menu of the projects; one that has it is checked. */
function AddToProject({ artifact }: { artifact: Artifact }) {
  const { colors } = useTheme();
  const choices = useProjectChoices(artifact);
  if (!choices) return null;
  return (
    <MenuView
      title="Add to a project…"
      actions={choices.items}
      onPressAction={({ nativeEvent }) => choices.pick(nativeEvent.event)}
    >
      <View accessible accessibilityRole="button" accessibilityLabel="Add to a project…" style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}>
        <FolderPlus size={22} color={colors.ink} strokeWidth={2.1} />
      </View>
    </MenuView>
  );
}

/** The room under a Face page's title, for a preview that fills it. */
function useFaceRoom() {
  return { ...useFaceInsets(), flex: 1, gap: space.md };
}

export default function ArtifactView() {
  const { id = "" } = useLocalSearchParams<{ id: string }>();
  const [known] = useState(() => remembered(id));
  if (known && textView(known) === "page") return <PageRoute key={id} id={id} />;
  return <FileDetail id={id} embedded={false} />;
}

export function FileDetail({ id, embedded = true }: { id: string; embedded?: boolean }) {
  const serverId = useApp(state => hostOfId(id, state.pairing?.serverId ?? null));
  // A Files path can resolve to an indexed ID or a canonical path. Own the draft by route and computer.
  return <ArtifactRoute key={JSON.stringify([serverId, id])} id={id} embedded={embedded} />;
}

function ArtifactRoute({ id, embedded }: { id: string; embedded: boolean }) {
  const room = useFaceRoom();
  const { can, online, current, failed, retry } = useArtifactFile(id);
  // A refresh of a re-sent file must not remount a dirty editor under the person's hands.
  const [pinned, setDraft] = useState<Artifact>();
  const artifact = pinned ?? current;
  const key = artifact && artifactKey(artifact);

  const kind = artifact ? previewKind(artifact) : undefined;
  // A folder is a list.
  useEffect(() => {
    if (!embedded && artifact && kind === "folder") router.replace(folderHref(artifact));
  }, [artifact, kind, embedded]);
  // Leaving stops a download that only this screen wanted.
  useEffect(() => () => { if (artifact) stopDownload(artifact); }, [key]);

  if (!embedded && artifact && textView(artifact) === "page") return <PageRoute id={id} />;
  if (!embedded && artifact && kind === "pdf" && (pinned || (can && !failed))) {
    const changed = !!pinned && (!!failed || (!!current && artifactKey(current) !== key));
    return <FileViewer key={key} artifact={artifact} kind={kind} pdf={{ changed, onDirty: dirty => setDraft(dirty ? artifact : undefined) }} />;
  }
  // Beside a list the preview is a part of that page; opened by itself it is a page.
  const Frame = embedded ? Page : FacePage;
  const title = artifact?.name ?? "File";
  const markdown = kind === "markdown";
  if (!can && !(pinned && markdown))
    return (
      <Frame title={title}>
        <EmptyState icon={Package} title="Update the app on your computer" />
      </Frame>
    );
  if (failed && !(pinned && markdown))
    return (
      <Frame title={title}>
        <EmptyState icon={CircleAlert} title="Couldn't open this file" text={failed} action="Try again" onAction={retry} />
      </Frame>
    );
  if (!artifact || !kind || (!embedded && kind === "folder"))
    return <Frame title={title}>{online ? <Loading /> : <EmptyState icon={Package} title="Can't reach your computer" />}</Frame>;

  // Switching rows must never discard an editor draft. Keep editing and full actions on the route.
  if (embedded) {
    const media = kind === "image" || kind === "video" || kind === "audio";
    return (
      <Page quietLink scroll={!media} contentStyle={{ paddingBottom: space.sm, gap: space.sm }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
          <View style={{ flex: 1 }}>
            <T variant="headline" accessibilityRole="header" numberOfLines={2}>{artifact.name}</T>
            <T variant="footnote" color="muted" numberOfLines={1}>{rowLine(artifact)}</T>
          </View>
          <Button title="Open" size="sm" onPress={() => router.push(kind === "folder" ? folderHref(artifact) : { pathname: "/artifacts/view", params: { id } })} />
        </View>
        {isTextPreview(kind) ? <TextPreview key={key} artifact={artifact} kind={kind} />
          : media ? <FileViewer key={key} artifact={artifact} kind={kind} />
          : <ArtifactThumb artifact={artifact} size={72} />}
      </Page>
    );
  }

  const actions = (
    <>
      {!!artifact.url && <IconButton icon={ExternalLink} label="Open on claude.ai" size={44} onPress={() => openLink(artifact.url!)} />}
      {!!artifact.chatId && <IconButton icon={MessageCircle} label="Open chat" size={44} onPress={() => openChat(artifact)} />}
      <AddToProject artifact={artifact} />
      {canSaveToPhotos(kind) && <IconButton icon={ImageDown} label="Save to Photos" size={44} onPress={() => void saveArtifact(artifact)} />}
      {!markdown && <IconButton icon={Share} label="Share" size={44} onPress={() => void shareArtifact(artifact)} />}
    </>
  );
  const head = <T variant="footnote" color="muted" numberOfLines={1}>{rowLine(artifact)}</T>;

  if (markdown)
    return (
      <FacePage title={title} actions={actions}>
        {head}
        <MarkdownFile artifact={artifact} pin={setDraft} />
      </FacePage>
    );
  if (isTextPreview(kind))
    return (
      <FacePage title={title} actions={actions}>
        {head}
        <TextPreview key={key} artifact={artifact} kind={kind} />
      </FacePage>
    );
  if (kind === "other")
    return (
      <FacePage title={title} actions={actions}>
        <View style={{ alignItems: "center", gap: space.md, paddingTop: space.huge }}>
          <ArtifactThumb artifact={artifact} size={72} />
          <T variant="subhead" color="muted" center>
            {sizeWords(artifact.size) || "Size unknown"}
          </T>
          <Button title="Share" icon={Share} onPress={() => void shareArtifact(artifact)} style={{ alignSelf: "stretch", marginTop: space.md }} />
        </View>
      </FacePage>
    );
  return (
    <FacePage title={title} actions={actions} scroll={false}><View style={room}>
      {head}
      <FileViewer key={key} artifact={artifact} kind={kind} />
    </View></FacePage>
  );
}

// ---- Markdown: the Plan reader, on the whole file

/** Opens at once; closing leaves the file's page, which keeps its other actions. */
function MarkdownFile({ artifact, pin }: { artifact: Artifact; pin: (file?: Artifact) => void }) {
  const [open, setOpen] = useState(true);
  const host = useMemo(() => markdownTarget(artifact.id), [artifact.id]);
  const capable = useHostCapability("markdown-files-v1", host?.serverId);
  const member = useHostMember(host?.serverId);
  const online = useApp(s => !!host && s.synced && !s.pendingBaselines?.includes(host.serverId) && (s.unified
    ? s.unifiedHosts.some(h => h.id === host.serverId && h.state === "online")
    : s.pairing?.serverId === host.serverId && s.link === "online"));
  const big = (artifact.size ?? 0) > MARKDOWN_LIMIT;
  useEffect(() => { if (open && host && !big) pin(artifact); }, [open, host, big, pin, artifact]);
  const origin = useMemo<ReaderSource | undefined>(() => host && {
    noun: "file", title: artifact.name, serverId: host.serverId, scope: "file", id: host.rawId, revision: artifact.version ?? "", allowEmpty: true,
    async read(active) {
      const { markdown, version } = await readMarkdownArtifact(host, active);
      return { markdown, revision: version ?? "", surfaceId: host.rawId, editable: !!version };
    },
    async save(markdown, doc) {
      if (typeof doc.revision !== "string" || !doc.revision) throw new Error("This computer can't save this file.");
      const saved = await saveMarkdownArtifact(host, doc.revision, markdown);
      return { surfaceId: host.rawId, markdown, revision: saved.version };
    },
    subtitle: (doc, editing) => editing ? "Editing" : doc.editable === false ? "Read only" : rowLine(artifact),
    saveLabel: () => "Save",
    fileName: () => artifact.name,
    downloadOriginal: () => shareArtifact(artifact),
  }, [artifact, host]);
  if (!host) return <EmptyState icon={CircleAlert} title="Reconnect to open this file" />;
  if (open && origin && !big) return <MarkdownReader origin={origin} online={online} writable={capable && !member}
    note={!capable && !member ? "Update the app on your computer to edit Markdown here." : undefined}
    close={() => { setOpen(false); pin(undefined); }} />;
  return (
    <View style={{ gap: space.md, paddingTop: space.lg }}>
      {big && (
        <T variant="footnote" color="muted">
          This file is larger than 2 MB, so it opens only as a download.
        </T>
      )}
      {big ? <Button title="Download" icon={Download} onPress={() => void shareArtifact(artifact)} /> : <Button title="Open" onPress={() => setOpen(true)} />}
    </View>
  );
}

// ---- Text and code: the first 512 KB, read as one piece

function useFileText(artifact: Artifact) {
  const online = useOnline();
  const [read, setRead] = useState<{ id: string; text?: string; cut?: boolean; error?: string }>();
  const [tries, setTries] = useState(0);
  useEffect(() => {
    if (!online) return;
    let live = true;
    readText(artifact.id).then(
      ({ text, cut }) => live && setRead({ id: artifact.id, text, cut }),
      (error: unknown) => live && setRead({ id: artifact.id, error: errorText(error, "Couldn't read that file.") }),
    );
    return () => {
      live = false;
    };
  }, [online, artifact.id, tries]);
  return { now: read?.id === artifact.id ? read : undefined, retry: () => setTries((n) => n + 1) };
}

function TextPreview({ artifact, kind }: { artifact: Artifact; kind: PreviewKind }) {
  const { now, retry } = useFileText(artifact);
  if (!now) return <Loading />;
  if (now.error || now.text === undefined) return <EmptyState icon={CircleAlert} title="Couldn't read this file" text={now.error} action="Try again" onAction={retry} />;
  return <TextBody text={now.text} cut={now.cut} kind={kind} name={artifact.name} size={artifact.size} />;
}

function TextBody({ text, cut, kind, name, size }: { text: string; cut?: boolean; kind: PreviewKind; name: string; size?: number | null }) {
  const { colors, type } = useTheme();
  const now = { text, cut };
  const note = now.cut && (
    <T variant="footnote" color="muted" center>
      {cutNote(TEXT_LIMIT, size) ?? "Showing the first 512 KB"}
    </T>
  );
  if (!now.text.trim())
    return (
      <T variant="callout" color="muted">
        Empty file
      </T>
    );
  if (kind === "code")
    return (
      <View style={{ gap: space.md }}>
        <CodeView text={now.text} name={name} />
        {note}
      </View>
    );
  return (
    <View style={{ gap: space.md }}>
      <Text selectable style={[type.callout, { color: colors.ink }]}>
        {now.text}
      </Text>
      {note}
    </View>
  );
}

// ---- Pictures, video, sound and PDF: the whole file, downloaded to the phone first

function FileViewer({ artifact, kind, pdf }: { artifact: Artifact; kind: PreviewKind; pdf?: { changed: boolean; onDirty: (dirty: boolean) => void } }) {
  const room = useFaceRoom();
  const state = useDownload(artifact);
  const [opened, setOpened] = useState<string>();
  const big = isBig(artifact);
  const [asked, setAsked] = useState(!big);
  const [tries, setTries] = useState(0);
  const wanted = asked || !!state?.uri;
  useEffect(() => {
    if (!wanted || opened) return;
    let live = true;
    void download(artifact).then(uri => { if (live && kind === "pdf") setOpened(uri); }, () => { /* useDownload reports the failure below. */ });
    return () => { live = false; };
  }, [wanted, artifact, tries, kind, opened]);

  if (pdf && opened) return (
    <PdfEditor artifact={artifact} uri={opened} {...pdf} actions={<>
      {!!artifact.chatId && <IconButton icon={MessageCircle} label="Open chat" size={44} onPress={() => openChat(artifact)} />}
      <AddToProject artifact={artifact} />
    </>} />
  );

  if (!wanted || state?.error || !state?.uri || pdf) {
    const pending = !wanted || state?.error ? (
      <View style={{ flex: 1, justifyContent: "center" }}>
        {!wanted
          ? <EmptyState icon={Download} title={sizeWords(artifact.size)} action="Download" onAction={() => setAsked(true)} />
          : <EmptyState icon={CircleAlert} title="Couldn't download this file" text={state?.error} action="Try again" onAction={() => setTries((n) => n + 1)} />}
      </View>
    ) : <Fetching artifact={artifact} progress={state?.progress ?? 0} />;
    return pdf ? <FacePage title={artifact.name} scroll={false}><View style={room}>{pending}</View></FacePage> : pending;
  }
  if (kind === "image") return <Zoomable uri={state.uri} name={artifact.name} />;
  if (kind === "video") {
    return <NativeVideo id={artifact.id} uri={state.uri} name={artifact.name} active autoPlay={false} inline={false} contentFit="contain" style={{ flex: 1, borderRadius: radius.md }} />;
  }
  return <MediaFrame uri={state.uri} kind={kind} name={artifact.name} />;
}

function Fetching({ artifact, progress }: { artifact: Artifact; progress: number }) {
  const { colors } = useTheme();
  const thumb = useThumbnail(artifact);
  const percent = Math.round(progress * 100);
  return (
    <View style={{ flex: 1, justifyContent: "center", alignItems: "center", gap: space.lg }}>
      {thumb && <Image source={{ uri: thumb }} style={{ width: "100%", height: 240, borderRadius: radius.md, opacity: 0.5 }} contentFit="contain" accessibilityIgnoresInvertColors />}
      <View accessibilityRole="progressbar" accessibilityValue={{ min: 0, max: 100, now: percent }} accessibilityLabel="Downloading" style={{ width: "60%", height: 4, borderRadius: 2, backgroundColor: colors.sunken, overflow: "hidden" }}>
        <View style={{ width: `${Math.max(4, percent)}%`, height: 4, backgroundColor: colors.accent }} />
      </View>
      <T variant="footnote" color="muted">
        {"Downloading " + percent + "%"}
      </T>
    </View>
  );
}

/** A picture to pinch and zoom (the scroll view's own zoom). */
function Zoomable({ uri, name }: { uri: string; name: string }) {
  const { play } = useGifMotion();
  const [room, setRoom] = useState<{ width: number; height: number }>();
  return (
    <View style={{ flex: 1, marginHorizontal: -space.xl }} onLayout={(event) => setRoom({ width: event.nativeEvent.layout.width, height: event.nativeEvent.layout.height })}>
      {room && (
        <ScrollView maximumZoomScale={6} minimumZoomScale={1} centerContent bouncesZoom showsHorizontalScrollIndicator={false} showsVerticalScrollIndicator={false} contentContainerStyle={{ width: room.width, height: room.height }}>
          <Image key={String(play)} autoplay={play} source={{ uri }} style={{ width: room.width, height: room.height }} contentFit="contain" accessible accessibilityLabel={name} accessibilityIgnoresInvertColors />
        </ScrollView>
      )}
    </View>
  );
}

const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!);
const shelf = () => new Directory(Paths.cache, "botkins-artifacts");

/**
 * Video and sound in a web view, from the downloaded file. The page runs no script, may load
 * only the file, and every navigation away is refused.
 */
function MediaFrame({ uri, kind, name }: { uri: string; kind: PreviewKind; name: string }) {
  const { colors } = useTheme();
  const [page, setPage] = useState<{ uri: string; for: string }>();
  const root = shelf().uri;
  useEffect(() => {
    // A small page around the player, next to the file.
    try {
      const html = new File(new File(uri).parentDirectory, "player.html");
      const tag = kind === "video" ? '<video controls playsinline preload="metadata" src="' + escapeHtml(uri) + '"></video>' : '<audio controls preload="metadata" src="' + escapeHtml(uri) + '"></audio>';
      html.create({ overwrite: true });
      void html
        .write(
          '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
            "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; media-src file:; style-src 'unsafe-inline'\">" +
            "<style>html,body{margin:0;height:100%;background:" + colors.canvas + ";display:flex;align-items:center;justify-content:center}video{width:100%;max-height:100%}audio{width:92%}</style>" +
            tag,
        )
        .then(() => setPage({ uri: html.uri, for: uri }));
    } catch {
      setPage({ uri, for: uri });
    }
  }, [uri, kind, colors.canvas]);
  const source = page?.for === uri ? page.uri : undefined;
  if (!source) return <Loading />;
  return (
    <View style={{ flex: 1, borderRadius: radius.md, overflow: "hidden", backgroundColor: colors.surface }} accessibilityLabel={name}>
      <WebView
        source={{ uri: source }}
        allowingReadAccessToURL={root}
        allowFileAccess
        // Everything passes the library's own list (one that fails it is handed to the phone's
        // browser); the check below refuses every load but the file's.
        originWhitelist={["*"]}
        javaScriptEnabled={false}
        allowsInlineMediaPlayback
        mediaPlaybackRequiresUserAction
        allowsLinkPreview={false}
        onShouldStartLoadWithRequest={(request) => request.url.startsWith(root) || request.url === source}
        style={{ flex: 1, backgroundColor: colors.surface }}
      />
    </View>
  );
}
