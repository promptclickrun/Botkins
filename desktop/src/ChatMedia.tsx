// MEDIA: attachments and user-uploaded media drawn inline in a chat message:
// single photo/video preview, swipeable carousel for 2+ items, and chips for other files
// (grouping rules: src/mediaParts.ts).
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, Download, ExternalLink, File as FileIcon, FileAudio, FileImage, FileVideo, Folder, Maximize2, Play } from "lucide-react";
import { claimActiveMedia, releaseActiveMedia } from "./activeMedia";
import { isGif } from "./shared/chatGif";
import { GifPlayer } from "./GifPlayer";
import { ChatFileContext, type ChatFiles, type MediaGalleryItem } from "./ChatFileLink";
import { isPicture, isVisualMedia, readsWhole, visualMediaFromFound } from "./mediaParts";
import type { Artifact, Message } from "./types";

export const formatMediaSize = (size: number | null) =>
  size == null ? "" : size < 1024 ? `${size} B` : size < 1024 * 1024 ? `${Math.round(size / 102.4) / 10} KB` : `${Math.round(size / 104857.6) / 10} MB`;

/** Reads an image file in parts (indexed artifact or local path) into a blob URL. */
async function wholePicture(item: Artifact, local = false) {
  const chunks: Uint8Array[] = [];
  let offset = 0;
  let total = 0;
  const limit = item.size ?? 0;
  while (total < limit) {
    const length = Math.min(512 * 1024, limit - total);
    const reply = local
      ? await window.botkins.previewChatPath(item.path, { offset, length })
      : await window.botkins["artifacts.read"](item.id, { offset, length });
    const bytes = Uint8Array.from(atob(reply.data), (character) => character.charCodeAt(0));
    chunks.push(bytes);
    total += bytes.byteLength;
    if (!bytes.byteLength || reply.nextOffset == null || reply.nextOffset <= offset) break;
    offset = reply.nextOffset;
  }
  if (!total) throw new Error("Empty picture.");
  return URL.createObjectURL(new Blob(chunks as BlobPart[], { type: item.mime }));
}

/** Reads a thumbnail data URL for an image or video (indexed artifact or local path). */
async function smallPicture(item: Artifact, local = false, size = 512) {
  const image = local
    ? await window.botkins.thumbnailChatPath(item.path, size)
    : await window.botkins["artifacts.thumbnail"](item.id, { size });
  return image ? `data:${image.mime};base64,${image.data}` : null;
}

// Keep recently loaded media URLs cached so re-renders and swiping don't re-read files.
const KEPT = 64;
const held = new Map<string, Promise<string | null>>();
function cachedUrl(key: string, read: () => Promise<string | null>) {
  let wait = held.get(key);
  if (wait) held.delete(key);
  else {
    wait = read().catch(() => null);
    void wait.then((url) => { if (!url && held.get(key) === wait) held.delete(key); });
  }
  held.set(key, wait);
  for (const [old, gone] of held) {
    if (held.size <= KEPT) break;
    held.delete(old);
    void gone.then((url) => { if (url?.startsWith("blob:")) URL.revokeObjectURL(url); });
  }
  return wait;
}

export function loadPictureUrl(item: Artifact, host: string, local = false, whole = true) {
  const key = [host, local ? "local" : "art", item.id, item.size, item.time, whole ? "whole" : "small"].join("\u0000");
  return cachedUrl(key, () => whole ? wholePicture(item, local) : smallPicture(item, local, 512));
}

export function loadThumbnailUrl(item: Artifact, host: string, local = false, size = 512) {
  const key = [host, local ? "local" : "art", item.id, item.size, item.time, "thumb", size].join("\u0000");
  return cachedUrl(key, () => smallPicture(item, local, size));
}

function Chip({ item, open }: { item: Artifact; open: () => void }) {
  const Icon = item.kind === "image" ? FileImage : item.kind === "video" ? FileVideo : item.kind === "audio" ? FileAudio : FileIcon;
  const size = formatMediaSize(item.size);
  return (
    <span className="chat-media">
      <button type="button" className="chat-media-chip" title={item.path} onClick={open}>
        <Icon size={15} aria-hidden="true" />
        <span className="chat-media-name">{item.name}</span>
        {size && <small>{size}</small>}
      </button>
    </span>
  );
}

function PictureIn({ item, host, local = false, open }: { item: Artifact; host: string; local?: boolean; open: () => void }) {
  const key = [host, local ? "local" : "art", item.id, item.size, item.time].join("\u0000");
  const [step, setStep] = useState<"whole" | "small">(readsWhole(item) ? "whole" : "small");
  const [shown, setShown] = useState<{ key: string; url: string | null }>();
  useEffect(() => {
    setStep(readsWhole(item) ? "whole" : "small");
  }, [key]);
  useEffect(() => {
    let current = true;
    void loadPictureUrl(item, host, local, step === "whole").then((url) => {
      if (!current) return;
      if (!url && step === "whole") setStep("small");
      else setShown({ key: key + step, url });
    });
    return () => { current = false; };
  }, [key, step, item, host, local]);
  const mine = shown?.key === key + step ? shown : undefined;
  if (mine && !mine.url) return <Chip item={item} open={open} />;
  if (mine?.url && step === "whole" && isGif(item)) {
    return <span className="chat-media"><GifPlayer key={key} src={mine.url} alt={item.name} open={open} onError={() => setStep("small")} /></span>;
  }
  return (
    <span className="chat-media">
      <button type="button" className="chat-media-picture" title={item.name} aria-label={"Open " + item.name} aria-busy={!mine} onClick={open}>
        {mine?.url && <img src={mine.url} alt={item.name} draggable={false} onError={() => step === "whole" ? setStep("small") : setShown({ key: key + step, url: null })} />}
      </button>
    </span>
  );
}

/** Opens a byte-range media stream handle (`botkins-app://media-*`) for an inline video when requested. */
function useInlineVideoStream(item: Artifact, host: string, local: boolean, enabled: boolean) {
  const key = [host, local ? "local" : "art", item.id, item.size, item.time].join("\u0000");
  const [state, setState] = useState<{ key: string; url: string | null; loading: boolean; error: string }>({
    key: "",
    url: null,
    loading: false,
    error: "",
  });

  useEffect(() => {
    if (!enabled || typeof window === "undefined" || !window.botkins?.artifactMedia) return;
    let current = true;
    let openedUrl: string | null = null;
    setState({ key, url: null, loading: true, error: "" });
    void window.botkins.artifactMedia(item.id, local ? item.path : undefined)
      .then((url) => {
        if (!current) {
          void window.botkins.closeArtifactMedia(url).catch(() => {});
          return;
        }
        openedUrl = url;
        setState({ key, url, loading: false, error: "" });
      })
      .catch((err) => {
        if (!current) return;
        setState({ key, url: null, loading: false, error: err instanceof Error ? err.message : "Could not load video." });
      });
    return () => {
      current = false;
      if (openedUrl) void window.botkins.closeArtifactMedia(openedUrl).catch(() => {});
    };
  }, [enabled, key, item.id, item.path, local]);

  if (!enabled) return { url: null, loading: false, error: "" };
  return state.key === key ? { url: state.url, loading: state.loading, error: state.error } : { url: null, loading: true, error: "" };
}

function VideoDecodeFallback({
  item,
  local,
  message,
  open,
}: {
  item: Artifact;
  local: boolean;
  message: string;
  open: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const size = formatMediaSize(item.size);
  const openExternal = async () => {
    if (busy || typeof window === "undefined") return;
    setBusy(true);
    try {
      if (local) await window.botkins.openChatPath(item.path, "open");
      else await window.botkins.artifactCopy(item.id, "open");
    } catch {
      open();
    } finally {
      setBusy(false);
    }
  };
  const saveCopy = async () => {
    if (busy || typeof window === "undefined") return;
    setBusy(true);
    try {
      await window.botkins.artifactCopy(item.id, "save", local ? item.path : undefined);
    } catch {
      open();
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="chat-media-video-error" role="group" aria-label={item.name}>
      <div className="chat-media-video-error-head">
        <FileVideo size={18} aria-hidden="true" />
        <span className="chat-media-name" title={item.path}>{item.name}</span>
        {size && <small>{size}</small>}
      </div>
      <p className="chat-media-video-error-note">{message}</p>
      <div className="chat-media-video-error-actions">
        <button type="button" className="chat-media-video-action" disabled={busy} onClick={() => void openExternal()}>
          <ExternalLink size={13} aria-hidden="true" />
          <span>Open in app</span>
        </button>
        <button type="button" className="chat-media-video-action" disabled={busy} onClick={() => void saveCopy()}>
          <Download size={13} aria-hidden="true" />
          <span>Save</span>
        </button>
      </div>
    </div>
  );
}

function VideoIn({
  item,
  host,
  local = false,
  remote = false,
  open,
}: {
  item: Artifact;
  host: string;
  local?: boolean;
  remote?: boolean;
  open: () => void;
}) {
  const key = [host, local ? "local" : "art", item.id, item.size, item.time].join("\u0000");
  const shellRef = useRef<HTMLSpanElement>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [poster, setPoster] = useState<{ key: string; url: string | null }>();
  const [inView, setInView] = useState(false);
  const [requested, setRequested] = useState(false);
  const [decodeFailed, setDecodeFailed] = useState(false);

  useEffect(() => {
    setRequested(false);
    setDecodeFailed(false);
  }, [key]);

  useEffect(() => {
    let current = true;
    void loadThumbnailUrl(item, host, local, 512).then((url) => {
      if (current) setPoster({ key, url });
    });
    return () => { current = false; };
  }, [key, item, host, local]);

  // Local videos mount their native <video preload="metadata"> lazily once scrolled near the viewport.
  // Remote videos wait for a click so scrolling past old messages doesn't pull chunks over Link.
  useEffect(() => {
    if (remote || inView || typeof IntersectionObserver === "undefined") return;
    const node = shellRef.current;
    if (!node) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setInView(true);
          observer.disconnect();
        }
      },
      { rootMargin: "240px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [remote, inView]);

  useEffect(() => () => releaseActiveMedia(videoRef.current), [key]);

  const shouldStream = !decodeFailed && (requested || (!remote && inView));
  const stream = useInlineVideoStream(item, host, local, shouldStream);
  const posterUrl = poster?.key === key ? poster.url : null;
  const size = formatMediaSize(item.size);

  const openLightbox = () => {
    try {
      videoRef.current?.pause();
    } catch {
      // ignore
    }
    releaseActiveMedia(videoRef.current);
    open();
  };

  if (decodeFailed || stream.error) {
    return (
      <span className="chat-media" ref={shellRef}>
        <VideoDecodeFallback
          item={item}
          local={local}
          message={stream.error || "This video format can't play inline."}
          open={openLightbox}
        />
      </span>
    );
  }

  if (stream.url) {
    return (
      <span className="chat-media" ref={shellRef}>
        <span className="chat-media-video-shell">
          <video
            ref={videoRef}
            key={stream.url}
            className="chat-media-video-el"
            src={stream.url}
            poster={posterUrl ?? undefined}
            controls
            playsInline
            autoPlay={requested}
            preload={requested ? "auto" : "metadata"}
            aria-label={item.name}
            onPlay={(e) => claimActiveMedia(e.currentTarget)}
            onEnded={(e) => releaseActiveMedia(e.currentTarget)}
            onError={() => setDecodeFailed(true)}
          />
          <button
            type="button"
            className="chat-media-video-expand"
            title={"Expand " + item.name}
            aria-label={"Expand " + item.name}
            onClick={openLightbox}
          >
            <Maximize2 size={14} aria-hidden="true" />
          </button>
        </span>
      </span>
    );
  }

  return (
    <span className="chat-media" ref={shellRef}>
      <span className="chat-media-video-shell is-poster">
        <button
          type="button"
          className="chat-media-video"
          title={item.name}
          aria-label={"Play " + item.name}
          aria-busy={stream.loading}
          onClick={() => setRequested(true)}
        >
          {posterUrl ? <img src={posterUrl} alt={item.name} draggable={false} /> : <span className="chat-media-video-fallback" aria-hidden="true"><FileVideo size={30} /></span>}
          <span className="chat-media-play" aria-hidden="true">
            {stream.loading ? <span className="chat-media-spinner" /> : <Play size={20} fill="currentColor" />}
          </span>
          <span className="chat-media-video-meta">
            <span className="chat-media-name">{item.name}</span>
            {size && <small>{size}</small>}
          </span>
        </button>
        <button
          type="button"
          className="chat-media-video-expand"
          title={"Open " + item.name + " in gallery"}
          aria-label={"Open " + item.name + " in gallery"}
          onClick={(e) => { e.stopPropagation(); openLightbox(); }}
        >
          <Maximize2 size={14} aria-hidden="true" />
        </button>
      </span>
    </span>
  );
}

function CarouselSlide({
  entry,
  host,
  active,
  open,
}: {
  entry: MediaGalleryItem;
  host: string;
  active: boolean;
  open: () => void;
}) {
  const { item, local = false } = entry;
  const key = [host, local ? "local" : "art", item.id, item.size, item.time].join("\u0000");
  const isVideo = item.kind === "video";
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [step, setStep] = useState<"whole" | "small">(!isVideo && readsWhole(item) ? "whole" : "small");
  const [shown, setShown] = useState<{ key: string; url: string | null }>();
  const [playingInline, setPlayingInline] = useState(false);
  const [decodeFailed, setDecodeFailed] = useState(false);

  useEffect(() => {
    setStep(!isVideo && readsWhole(item) ? "whole" : "small");
    setPlayingInline(false);
    setDecodeFailed(false);
  }, [key, isVideo]);

  useEffect(() => {
    if (!active && playingInline) {
      try { videoRef.current?.pause(); } catch {}
      releaseActiveMedia(videoRef.current);
      setPlayingInline(false);
    }
  }, [active, playingInline]);

  useEffect(() => () => releaseActiveMedia(videoRef.current), [key]);

  useEffect(() => {
    let current = true;
    const req = isVideo ? loadThumbnailUrl(item, host, local, 512) : loadPictureUrl(item, host, local, step === "whole");
    void req.then((url) => {
      if (!current) return;
      if (!url && !isVideo && step === "whole") setStep("small");
      else setShown({ key: key + step, url });
    });
    return () => { current = false; };
  }, [key, step, isVideo, item, host, local]);

  const stream = useInlineVideoStream(item, host, local, isVideo && active && playingInline && !decodeFailed);
  const mine = shown?.key === key + step ? shown : undefined;
  const size = formatMediaSize(item.size);

  const openLightbox = () => {
    try { videoRef.current?.pause(); } catch {}
    releaseActiveMedia(videoRef.current);
    setPlayingInline(false);
    open();
  };

  if (!isVideo && mine?.url && step === "whole" && isGif(item)) {
    return <div className="chat-carousel-slide">
      <GifPlayer key={key} className="chat-carousel-item" active={active} src={mine.url} alt={item.name} open={open} onError={() => setStep("small")} />
    </div>;
  }
  if (isVideo && playingInline && (decodeFailed || stream.error)) {
    return (
      <div className="chat-carousel-slide">
        <div className="chat-carousel-item is-video is-playing">
          <VideoDecodeFallback
            item={item}
            local={local}
            message={stream.error || "This video format can't play inline."}
            open={openLightbox}
          />
        </div>
      </div>
    );
  }

  if (isVideo && stream.url) {
    return (
      <div className="chat-carousel-slide">
        <div className="chat-carousel-item is-video is-playing">
          <video
            ref={videoRef}
            key={stream.url}
            className="chat-carousel-video"
            src={stream.url}
            poster={mine?.url ?? undefined}
            controls
            autoPlay
            playsInline
            aria-label={item.name}
            onPlay={(e) => claimActiveMedia(e.currentTarget)}
            onEnded={(e) => releaseActiveMedia(e.currentTarget)}
            onError={() => setDecodeFailed(true)}
          />
          <button
            type="button"
            className="chat-media-video-expand is-left"
            title={"Expand " + item.name}
            aria-label={"Expand " + item.name}
            onClick={openLightbox}
          >
            <Maximize2 size={14} aria-hidden="true" />
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="chat-carousel-slide">
      <div className="chat-carousel-slide-wrap">
        <button
          type="button"
          className={"chat-carousel-item" + (isVideo ? " is-video" : "")}
          title={item.name}
          aria-label={(isVideo ? "Play " : "Open ") + item.name}
          aria-busy={!mine || stream.loading}
          onClick={() => {
            if (isVideo) setPlayingInline(true);
            else open();
          }}
        >
          {mine?.url ? (
            <img
              src={mine.url}
              alt={item.name}
              draggable={false}
              onError={() => !isVideo && step === "whole" ? setStep("small") : setShown({ key: key + step, url: null })}
            />
          ) : mine ? (
            <span className="chat-carousel-fallback" aria-hidden="true">
              {isVideo ? <FileVideo size={32} /> : <FileImage size={32} />}
              <span className="chat-media-name">{item.name}</span>
            </span>
          ) : null}
          {isVideo && (
            <>
              <span className="chat-media-play" aria-hidden="true">
                {stream.loading ? <span className="chat-media-spinner" /> : <Play size={22} fill="currentColor" />}
              </span>
              <span className="chat-media-video-meta">
                <span className="chat-media-name">{item.name}</span>
                {size && <small>{size}</small>}
              </span>
            </>
          )}
        </button>
        {isVideo && (
          <button
            type="button"
            className="chat-media-video-expand is-left"
            title={"Open " + item.name + " in gallery"}
            aria-label={"Open " + item.name + " in gallery"}
            onClick={(e) => { e.stopPropagation(); openLightbox(); }}
          >
            <Maximize2 size={14} aria-hidden="true" />
          </button>
        )}
      </div>
    </div>
  );
}

/** Inline swipeable carousel for 2+ photos and/or videos in a chat message. */
export function MediaCarousel({
  items,
  host,
  onOpen,
  compact = false,
}: {
  items: readonly MediaGalleryItem[];
  host: string;
  onOpen: (index: number) => void;
  compact?: boolean;
}) {
  const trackRef = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState(0);
  const count = items.length;

  useEffect(() => {
    setActive((prev) => Math.min(prev, Math.max(0, count - 1)));
  }, [count]);

  const scrollTo = useCallback((index: number) => {
    const track = trackRef.current;
    if (!track) return;
    const clamped = Math.max(0, Math.min(index, count - 1));
    setActive(clamped);
    track.scrollTo({ left: clamped * track.clientWidth, behavior: "smooth" });
  }, [count]);

  const onScroll = useCallback(() => {
    const track = trackRef.current;
    if (!track || !track.clientWidth) return;
    const idx = Math.round(track.scrollLeft / track.clientWidth);
    setActive(Math.max(0, Math.min(idx, count - 1)));
  }, [count]);

  if (!count) return null;

  return (
    <div
      className={"chat-carousel" + (compact ? " is-compact" : "")}
      role="region"
      aria-roledescription="carousel"
      aria-label={`Media gallery, ${count} items`}
    >
      <div className="chat-carousel-viewport">
        <div className="chat-carousel-track" ref={trackRef} onScroll={onScroll}>
          {items.map((entry, idx) => (
            <CarouselSlide key={entry.item.id + ":" + idx} entry={entry} host={host} active={idx === active} open={() => onOpen(idx)} />
          ))}
        </div>
        <span className="chat-carousel-count" aria-live="polite">{active + 1} / {count}</span>
        {active > 0 && (
          <button
            type="button"
            className="chat-carousel-nav prev"
            aria-label="Previous media"
            onClick={(e) => { e.stopPropagation(); scrollTo(active - 1); }}
          >
            <ChevronLeft size={16} />
          </button>
        )}
        {active < count - 1 && (
          <button
            type="button"
            className="chat-carousel-nav next"
            aria-label="Next media"
            onClick={(e) => { e.stopPropagation(); scrollTo(active + 1); }}
          >
            <ChevronRight size={16} />
          </button>
        )}
      </div>
      {count > 1 && (
        <div className="chat-carousel-dots" role="tablist" aria-label="Media slides">
          {items.map((entry, idx) => (
            <button
              key={entry.item.id + ":" + idx}
              type="button"
              role="tab"
              aria-selected={idx === active}
              aria-label={`Item ${idx + 1} of ${count}: ${entry.item.name}`}
              className={"chat-carousel-dot" + (idx === active ? " active" : "")}
              onClick={() => scrollTo(idx)}
            />
          ))}
        </div>
      )}
    </div>
  );
}

/** The attachment at place `index` of the reply's found paths. Visual media opens the gallery lightbox; other files open Artifacts. */
export function ChatMedia({ index }: { index: number }) {
  const { files, found } = useContext(ChatFileContext);
  const item = found[index]?.media;
  const allVisual = useMemo(() => visualMediaFromFound(found), [found]);
  if (!files || !item) return null;
  const open = () => {
    if (isVisualMedia(item) && files.openGallery) {
      const idx = allVisual.indexBySpan.get(index) ?? 0;
      const galleryItems = allVisual.items.length ? allVisual.items : [item];
      files.openGallery({ items: galleryItems.map((it) => ({ item: it, local: false })), index: idx });
    } else {
      files.preview({ item, local: false });
    }
  };
  if (isPicture(item)) return <PictureIn item={item} host={files.hostId ?? ""} open={open} />;
  if (item.kind === "video") return <VideoIn item={item} host={files.hostId ?? ""} remote={files.remote} open={open} />;
  return <Chip item={item} open={open} />;
}

/** A group of 2+ consecutive visual MEDIA: attachments rendered as an inline carousel. */
export function ChatMediaGallery({ indices }: { indices: number[] }) {
  const { files, found } = useContext(ChatFileContext);
  const allVisual = useMemo(() => visualMediaFromFound(found), [found]);
  const entries = useMemo<MediaGalleryItem[]>(() => {
    const out: MediaGalleryItem[] = [];
    for (const idx of indices) {
      const media = found[idx]?.media;
      if (media && isVisualMedia(media)) out.push({ item: media, local: false });
    }
    return out;
  }, [indices, found]);
  if (!files || !entries.length) return null;
  const openAt = (slideIdx: number) => {
    const spanIdx = indices[slideIdx];
    const target = entries[slideIdx];
    if (!target) return;
    if (files.openGallery) {
      const fullIdx = spanIdx != null ? allVisual.indexBySpan.get(spanIdx) : undefined;
      if (fullIdx != null && allVisual.items.length >= entries.length) {
        files.openGallery({ items: allVisual.items.map((it) => ({ item: it, local: false })), index: fullIdx });
      } else {
        files.openGallery({ items: entries, index: slideIdx });
      }
    } else {
      files.preview({ item: target.item, local: false });
    }
  };
  if (entries.length === 1) {
    const only = entries[0].item;
    return isPicture(only)
      ? <PictureIn item={only} host={files.hostId ?? ""} open={() => openAt(0)} />
      : <VideoIn item={only} host={files.hostId ?? ""} remote={files.remote} open={() => openAt(0)} />;
  }
  return <MediaCarousel items={entries} host={files.hostId ?? ""} onOpen={openAt} />;
}

const VISUAL_EXT = /\.(png|jpe?g|gif|webp|avif|bmp|heic|heif|svg|mp4|mov|m4v|webm|mkv|avi|ogv|3gp)$/i;

/**
 * Renders `message.attachments`: photos and videos resolve into an inline preview (1 item) or
 * swipeable carousel (2+ items) that opens the fullscreen gallery; other files stay as pills.
 */
export function ChatAttachments({ list, files }: { list: Message["attachments"]; files?: ChatFiles }) {
  const paths = useMemo(() => (list ?? []).map((a) => a.path).filter(Boolean), [list]);
  const hasVisualHint = useMemo(
    () => (list ?? []).some((a) => a.kind !== "directory" && VISUAL_EXT.test(a.name || a.path)),
    [list],
  );
  const key = JSON.stringify([paths, files?.chatId, files?.botId, files?.hostId, files?.remote, files?.revision]);
  const [resolved, setResolved] = useState<{ key: string; map: Map<string, MediaGalleryItem> }>();

  useEffect(() => {
    if (!files || !paths.length || !hasVisualHint) return;
    let current = true;
    async function load(scope: ChatFiles) {
      const map = new Map<string, MediaGalleryItem>();
      const unique = [...new Set(paths)];
      for (let i = 0; i < unique.length && current; i += 20) {
        const batch = unique.slice(i, i + 20);
        const items = await window.botkins["artifacts.resolve"]({ chatId: scope.chatId, paths: batch })
          .then((reply) => reply.items, () => batch.map(() => null));
        items.forEach((item, idx) => {
          if (item) map.set(batch[idx], { item, local: false });
        });
      }
      if (!scope.remote && current) {
        const missing = unique.filter((p) => !map.has(p));
        for (let i = 0; i < missing.length && current; i += 20) {
          const batch = missing.slice(i, i + 20);
          const localItems = await window.botkins.inspectChatPaths(batch).catch(() => batch.map(() => null));
          localItems.forEach((info, idx) => {
            if (info) {
              map.set(batch[idx], {
                item: { ...info, id: info.path, botId: scope.botId, time: 0, source: "upload" },
                local: true,
              });
            }
          });
        }
      }
      if (current) setResolved({ key, map });
    }
    void load(files).catch(() => {});
    return () => { current = false; };
  }, [key, paths, hasVisualHint, files]);

  if (!list?.length) return null;

  const map = resolved?.key === key ? resolved.map : undefined;
  const visual: MediaGalleryItem[] = [];
  const seenVisual = new Set<string>();
  const other: NonNullable<Message["attachments"]> = [];

  for (const att of list) {
    const hit = map?.get(att.path);
    if (hit && isVisualMedia(hit.item)) {
      if (!seenVisual.has(hit.item.id)) {
        seenVisual.add(hit.item.id);
        visual.push(hit);
      }
    } else {
      other.push(att);
    }
  }

  const host = files?.hostId ?? "";
  const openGalleryAt = (idx: number) => {
    const entry = visual[idx];
    if (!entry || !files) return;
    if (files.openGallery) files.openGallery({ items: visual, index: idx });
    else files.preview({ item: entry.item, local: !!entry.local });
  };

  return (
    <>
      {visual.length >= 2 && <MediaCarousel items={visual} host={host} onOpen={openGalleryAt} compact />}
      {visual.length === 1 && (
        isPicture(visual[0].item)
          ? <PictureIn item={visual[0].item} host={host} local={visual[0].local} open={() => openGalleryAt(0)} />
          : <VideoIn item={visual[0].item} host={host} local={visual[0].local} remote={!!files?.remote} open={() => openGalleryAt(0)} />
      )}
      {other.length > 0 && (
        <ul className="attach-chips sent" aria-label="Attachments">
          {other.map((a) => (
            <li key={a.path} title={a.path}>
              {a.kind === "directory" ? <Folder size={13} aria-hidden="true" /> : <FileIcon size={13} aria-hidden="true" />}
              <span>{a.name}</span>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
