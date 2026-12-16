// Fullscreen swipeable media lightbox for photos and videos sent in a chat message.
import { useCallback, useEffect, useRef, useState } from "react";
import { Check, ChevronLeft, ChevronRight, Download, ExternalLink, FileImage, FileVideo, FolderOpen, Play, Share, X, ZoomIn, ZoomOut } from "lucide-react";
import type { MediaGalleryItem } from "./ChatFileLink";
import { claimActiveMedia, releaseActiveMedia } from "./activeMedia";
import { formatMediaSize } from "./ChatMedia";
import { loadPictureUrl, loadThumbnailUrl, mediaKey } from "./artifactUrls";
import { isGif } from "./shared/chatGif";
import { GifPlayer } from "./GifPlayer";

const LIGHTBOX_IMAGE_MAX = 32 * 1024 * 1024;

function FilmstripThumb({
  entry,
  host,
  active,
  onSelect,
}: {
  entry: MediaGalleryItem;
  host: string;
  active: boolean;
  onSelect: () => void;
}) {
  const { item, local = false } = entry;
  const [url, setUrl] = useState<string | null>(null);
  const isVideo = item.kind === "video";

  useEffect(() => {
    let current = true;
    void loadThumbnailUrl(item, host, local, 160).then((thumb) => {
      if (!current) return;
      if (thumb) {
        setUrl(thumb);
      } else if (!isVideo && !isGif(item) && (item.size == null || item.size <= 8 * 1024 * 1024)) {
        void loadPictureUrl(item, host, local, true).then((full) => {
          if (current) setUrl(full);
        });
      }
    });
    return () => { current = false; };
  }, [item, host, local, isVideo]);

  return (
    <button
      type="button"
      className={"media-lightbox-thumb" + (active ? " active" : "")}
      aria-label={item.name}
      aria-current={active ? "true" : undefined}
      onClick={onSelect}
    >
      {url ? (
        <img src={url} alt={item.name} draggable={false} />
      ) : (
        <span className="media-lightbox-thumb-icon" aria-hidden="true">
          {isVideo ? <FileVideo size={18} /> : <FileImage size={18} />}
        </span>
      )}
      {isVideo && <span className="media-lightbox-thumb-play" aria-hidden="true"><Play size={10} fill="currentColor" /></span>}
    </button>
  );
}

export function MediaLightbox({
  items: initialItems,
  initialIndex,
  chatId,
  revision,
  host,
  remote,
  onClose,
}: {
  items: readonly MediaGalleryItem[];
  initialIndex: number;
  chatId: string;
  revision: number;
  host: string;
  remote: boolean;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [items, setItems] = useState(initialItems);
  const loaded = useRef(revision);
  useEffect(() => {
    if (loaded.current === revision) return;
    let live = true;
    // A lightbox can stay open while the chat receives a replacement. Keep the slide order,
    // and don't restart a player for an unrelated change in the index.
    const refresh = async () => {
      const next: MediaGalleryItem[] = [];
      for (let at = 0; live && at < items.length; at += 20) {
        const batch = items.slice(at, at + 20);
        const paths = batch.map(({ item }) => item.path);
        const found = (await window.botkins["artifacts.resolve"]({ chatId, paths })).items;
        batch.forEach((entry, index) => {
          const fresh = found[index];
          next.push(fresh && mediaKey(fresh, host, false) !== mediaKey(entry.item, host, !!entry.local) ? { item: fresh } : entry);
        });
      }
      if (!live) return;
      loaded.current = revision;
      setItems(next);
    };
    void refresh().catch(() => {});
    return () => { live = false; };
  }, [chatId, revision, host, items]);
  const [index, setIndex] = useState(() => Math.max(0, Math.min(initialIndex, items.length - 1)));
  const [zoomed, setZoomed] = useState(false);
  const [mediaUrl, setMediaUrl] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [busyAction, setBusyAction] = useState<"save" | "share" | "open" | null>(null);
  const [notice, setNotice] = useState("");
  const dragStart = useRef<{ x: number; y: number } | null>(null);
  const wheelLock = useRef(0);
  const noticeTimer = useRef<number>(undefined);

  const count = items.length;
  const current = items[index];
  const item = current?.item;
  const local = !!current?.local;
  const isVideo = item?.kind === "video";

  const flashNotice = useCallback((msg: string) => {
    setNotice(msg);
    window.clearTimeout(noticeTimer.current);
    noticeTimer.current = window.setTimeout(() => setNotice(""), 2200);
  }, []);

  useEffect(() => () => window.clearTimeout(noticeTimer.current), []);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
    return () => {
      if (dialog?.open) dialog.close();
    };
  }, []);

  const go = useCallback((delta: number) => {
    setZoomed(false);
    setIndex((prev) => Math.max(0, Math.min(prev + delta, count - 1)));
  }, [count]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        go(-1);
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        go(1);
      } else if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [go, onClose]);

  useEffect(() => {
    if (!item) return;
    let active = true;
    let streamUrl: string | null = null;
    setLoading(true);
    setError("");
    setMediaUrl(null);
    setZoomed(false);

    if (item.kind === "video") {
      void window.botkins.artifactMedia(item.id, local ? item.path : undefined)
        .then((url) => {
          if (!active) {
            void window.botkins.closeArtifactMedia(url).catch(() => {});
            return;
          }
          streamUrl = url;
          setMediaUrl(url);
          setLoading(false);
        })
        .catch((err) => {
          if (!active) return;
          setError(err instanceof Error ? err.message : "Could not load video.");
          setLoading(false);
        });
    } else {
      const canWhole = item.size == null || (item.size > 0 && item.size <= LIGHTBOX_IMAGE_MAX);
      void loadPictureUrl(item, host, local, canWhole)
        .then(async (url) => {
          if (url) return url;
          if (canWhole) return loadPictureUrl(item, host, local, false);
          return null;
        })
        .then((url) => {
          if (!active) return;
          if (url) setMediaUrl(url);
          else setError("Could not load image.");
          setLoading(false);
        })
        .catch((err) => {
          if (!active) return;
          setError(err instanceof Error ? err.message : "Could not load image.");
          setLoading(false);
        });
    }

    return () => {
      active = false;
      if (streamUrl) void window.botkins.closeArtifactMedia(streamUrl).catch(() => {});
    };
  }, [item, host, local]);

  if (!item) return null;

  const size = formatMediaSize(item.size);

  async function handleSave() {
    if (busyAction || !item) return;
    setBusyAction("save");
    setError("");
    try {
      const res = await window.botkins.artifactCopy(item.id, "save", local ? item.path : undefined);
      if (res?.saved) flashNotice("Saved copy");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save file.");
    } finally {
      setBusyAction(null);
    }
  }

  async function handleShare() {
    if (busyAction || !item) return;
    setBusyAction("share");
    setError("");
    try {
      const res = await window.botkins.artifactShare(item.id, local ? item.path : undefined);
      if (res?.method === "reveal") flashNotice("Revealed in folder");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not share file.");
    } finally {
      setBusyAction(null);
    }
  }

  async function handleOpen() {
    if (busyAction || !item) return;
    setBusyAction("open");
    setError("");
    try {
      if (local) await window.botkins.openChatPath(item.path, "open");
      else await window.botkins.artifactCopy(item.id, "open");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not open file.");
    } finally {
      setBusyAction(null);
    }
  }

  async function handleReveal() {
    if (!item || remote) return;
    setError("");
    try {
      await window.botkins.openChatPath(item.path, "reveal");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not reveal file.");
    }
  }

  return (
    <dialog
      ref={dialogRef}
      className="media-lightbox"
      aria-label={count > 1 ? `Media gallery, item ${index + 1} of ${count}: ${item.name}` : item.name}
      onCancel={(e) => { e.preventDefault(); onClose(); }}
      onClick={(e) => { if (e.target === dialogRef.current) onClose(); }}
    >
      <div
        className="media-lightbox-shell"
        onClick={(e) => e.stopPropagation()}
        onWheel={(e) => {
          if (zoomed || count <= 1) return;
          if (Math.abs(e.deltaX) > Math.abs(e.deltaY) && Math.abs(e.deltaX) > 28) {
            const now = Date.now();
            if (now - wheelLock.current < 320) return;
            wheelLock.current = now;
            go(e.deltaX > 0 ? 1 : -1);
          }
        }}
      >
        <header className="media-lightbox-bar">
          <div className="media-lightbox-info">
            {count > 1 && <span className="media-lightbox-counter">{index + 1} / {count}</span>}
            <span className="media-lightbox-title" title={item.path}>{item.name}</span>
            {size && <span className="media-lightbox-size">{size}</span>}
            {notice && (
              <span className="media-lightbox-notice" role="status">
                <Check size={13} aria-hidden="true" />
                {notice}
              </span>
            )}
          </div>
          <div className="media-lightbox-actions">
            {!isVideo && mediaUrl && (
              <button
                type="button"
                className="media-lightbox-btn"
                title={zoomed ? "Reset zoom" : "Zoom in"}
                aria-label={zoomed ? "Reset zoom" : "Zoom in"}
                onClick={() => setZoomed((z) => !z)}
              >
                {zoomed ? <ZoomOut size={16} /> : <ZoomIn size={16} />}
              </button>
            )}
            <button
              type="button"
              className="media-lightbox-btn labeled"
              disabled={busyAction !== null}
              title="Download a copy"
              onClick={() => void handleSave()}
            >
              <Download size={15} />
              <span>Download</span>
            </button>
            <button
              type="button"
              className="media-lightbox-btn labeled"
              disabled={busyAction !== null}
              title="Share"
              onClick={() => void handleShare()}
            >
              <Share size={15} />
              <span>Share</span>
            </button>
            {!remote && (
              <button
                type="button"
                className="media-lightbox-btn"
                title="Show in folder"
                aria-label="Show in folder"
                onClick={() => void handleReveal()}
              >
                <FolderOpen size={16} />
              </button>
            )}
            <button
              type="button"
              className="media-lightbox-btn"
              disabled={busyAction !== null}
              title="Open in default app"
              aria-label="Open in default app"
              onClick={() => void handleOpen()}
            >
              <ExternalLink size={16} />
            </button>
            <button
              type="button"
              className="media-lightbox-btn close"
              title="Close (Esc)"
              aria-label="Close gallery"
              onClick={onClose}
            >
              <X size={18} />
            </button>
          </div>
        </header>

        <div
          className="media-lightbox-stage"
          onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
          onPointerDown={(e) => {
            if (zoomed || isVideo || count <= 1) return;
            dragStart.current = { x: e.clientX, y: e.clientY };
          }}
          onPointerUp={(e) => {
            const start = dragStart.current;
            dragStart.current = null;
            if (!start || zoomed || isVideo || count <= 1) return;
            const dx = e.clientX - start.x;
            const dy = e.clientY - start.y;
            if (Math.abs(dx) > 54 && Math.abs(dx) > Math.abs(dy) * 1.3) {
              go(dx < 0 ? 1 : -1);
            }
          }}
        >
          {count > 1 && index > 0 && (
            <button
              type="button"
              className="media-lightbox-nav prev"
              aria-label="Previous item"
              onClick={(e) => { e.stopPropagation(); go(-1); }}
            >
              <ChevronLeft size={24} />
            </button>
          )}

          <div className={"media-lightbox-content" + (zoomed ? " is-zoomed" : "")}>
            {loading && <div className="media-lightbox-loading" aria-busy="true">Loading…</div>}
            {!loading && error && <div className="media-lightbox-error" role="alert">{error}</div>}
            {!loading && !error && mediaUrl && (
              isVideo ? (
                <video
                  key={mediaUrl}
                  className="media-lightbox-video"
                  src={mediaUrl}
                  controls
                  autoPlay
                  playsInline
                  onPlay={(e) => claimActiveMedia(e.currentTarget)}
                  onEnded={(e) => releaseActiveMedia(e.currentTarget)}
                />
              ) : isGif(item) ? (
                <GifPlayer key={mediaUrl} src={mediaUrl} alt={item.name} className={"media-lightbox-img" + (zoomed ? " zoomed" : "")}
                  onDoubleClick={() => setZoomed(z => !z)} onError={() => setError("Couldn’t display this GIF.")} />
              ) : (
                <img
                  key={mediaUrl}
                  className={"media-lightbox-img" + (zoomed ? " zoomed" : "")}
                  src={mediaUrl}
                  alt={item.name}
                  draggable={false}
                  onDoubleClick={() => setZoomed((z) => !z)}
                />
              )
            )}
          </div>

          {count > 1 && index < count - 1 && (
            <button
              type="button"
              className="media-lightbox-nav next"
              aria-label="Next item"
              onClick={(e) => { e.stopPropagation(); go(1); }}
            >
              <ChevronRight size={24} />
            </button>
          )}
        </div>

        {count > 1 && (
          <footer className="media-lightbox-strip" aria-label="Gallery items">
            {items.map((entry, idx) => (
              <FilmstripThumb
                key={mediaKey(entry.item, host, !!entry.local) + ":" + idx}
                entry={entry}
                host={host}
                active={idx === index}
                onSelect={() => { setZoomed(false); setIndex(idx); }}
              />
            ))}
          </footer>
        )}
      </div>
    </dialog>
  );
}
