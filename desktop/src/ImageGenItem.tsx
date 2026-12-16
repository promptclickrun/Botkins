// One picture generation in a chat ("image-gen-v1"): a box at the picture's own shape, where the bot
// called generate_image. While it is made, the loading grid moves in it with the prompt and the
// provider's progress under it; the picture then takes the grid's place with a short crossfade, in
// the same box, so the chat doesn't move; a failure takes the grid's place in plain words, with Try
// again where trying again makes sense. Several pictures sit in a grid. A finished picture opens in
// the chat's picture viewer (save, share, copy), and its prompt is its description. With reduced
// motion nothing moves. The rules are src/shared/imageGen.ts, shared with the phone.
import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ImageOff, RotateCcw, Settings2 } from "lucide-react";
import type { ChatFiles } from "./ChatFileLink";
import { loadPictureUrl, mediaKey } from "./artifactUrls";
import { LoadingGrid } from "./LoadingGrid";
import { readsWhole } from "./mediaParts";
import { imageGenLayout, imageGenView, type ImageGen } from "./shared/imageGen";
import type { Artifact, Run } from "./types";
import "./image-gen.css";

const MAX_WIDTH = 440;
const MAX_HEIGHT = 440;
const GAP = 6;

/** Follows the system's Reduce motion setting. */
function useReducedMotion() {
  const query = "(prefers-reduced-motion: reduce)";
  const [reduced, setReduced] = useState(() => typeof matchMedia === "function" && matchMedia(query).matches);
  useEffect(() => {
    if (typeof matchMedia !== "function") return;
    const list = matchMedia(query);
    const change = () => setReduced(list.matches);
    list.addEventListener("change", change);
    return () => list.removeEventListener("change", change);
  }, []);
  return reduced;
}

/** The finished pictures as the chat's artifacts, asked once per set of paths. */
function usePictures(chatId: string, paths: string[], files?: ChatFiles) {
  const key = paths.join("\u0000");
  const [found, setFound] = useState<{ key: string; items: (Artifact | null)[] }>();
  useEffect(() => {
    if (!paths.length) return;
    let live = true;
    void window.botkins["artifacts.resolve"]({ chatId: files?.chatId ?? chatId, paths })
      .then((answer) => live && setFound({ key, items: answer.items }))
      .catch(() => live && setFound({ key, items: paths.map(() => null) }));
    return () => {
      live = false;
    };
  }, [key, chatId, files?.chatId, files?.revision]);
  return found?.key === key ? found.items : undefined;
}

function Tile({ item, host, alt, width, height, open, onShown }: { item: Artifact | null | undefined; host: string; alt: string; width: number; height: number; open: () => void; onShown: () => void }) {
  const [url, setUrl] = useState<string | null>();
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (!item) return;
    let live = true;
    void loadPictureUrl(item, host, false, readsWhole(item)).then((next) => live && setUrl(next ?? null));
    return () => {
      live = false;
    };
  }, [item?.id, item?.size, host]);
  return (
    <button type="button" className={"image-gen-tile" + (shown ? " shown" : "")} style={{ width, height }} aria-label={"Open picture: " + alt} disabled={!url} onClick={open}>
      {url && (
        <img
          src={url}
          alt={alt}
          draggable={false}
          onLoad={() => {
            setShown(true);
            onShown();
          }}
        />
      )}
    </button>
  );
}

/**
 * The item. `run` is read for its id, chat, status and ending only. Its box has the same size in
 * every state, so the list it is in never moves when the picture arrives.
 */
export const ImageGenItem = memo(function ImageGenItem({ job, run, files }: { job: ImageGen; run: Pick<Run, "id" | "chatId" | "status" | "ending">; files?: ChatFiles }) {
  const reduced = useReducedMotion();
  const view = imageGenView(job, { runWorking: run.status === "Working", runEnding: run.ending, reducedMotion: reduced });
  const box = useRef<HTMLDivElement>(null);
  const [room, setRoom] = useState(MAX_WIDTH);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const measure = () => setRoom(Math.min(MAX_WIDTH, Math.max(0, el.clientWidth)));
    measure();
    const watch = new ResizeObserver(measure);
    watch.observe(el);
    return () => watch.disconnect();
  }, []);
  const layout = imageGenLayout(view, room, { gap: GAP, maxHeight: MAX_HEIGHT });
  const paths = view.images.map((image) => image.path);
  const items = usePictures(run.chatId, paths, files);
  const [loaded, setLoaded] = useState(0);
  const [retrying, setRetrying] = useState(false);
  const host = files?.hostId ?? "";
  const open = (index: number) => {
    const known = (items ?? []).filter((item): item is Artifact => !!item);
    const target = items?.[index];
    if (!target) return;
    if (files?.openGallery) files.openGallery({ items: known.map((item) => ({ item, local: false })), index: Math.max(0, known.indexOf(target)) });
    else files?.preview({ item: target, local: false });
  };
  const retry = () => {
    setRetrying(true);
    void window.botkins["images.retry"](run.chatId, run.id, job.id).catch(() => {}).finally(() => setRetrying(false));
  };
  // The grid stays over the box until every picture has drawn, then fades: the crossfade.
  const covered = view.state === "working" || (view.state === "done" && loaded < view.images.length);
  return (
    <figure className={"image-gen" + (reduced ? " still" : "")} ref={box} data-state={view.state}>
      <div className="image-gen-box" style={{ width: layout.width || undefined, height: layout.height || undefined }} role={view.state === "done" ? "group" : "img"} aria-label={view.label} aria-busy={view.state === "working"}>
        {view.state === "done" && (
          <div className="image-gen-grid" style={{ gridTemplateColumns: `repeat(${layout.columns}, ${layout.tileWidth}px)`, gap: GAP }}>
            {view.images.map((image, index) => (
              <Tile key={items?.[index] ? mediaKey(items[index]!, host, false) : image.path} item={items?.[index]} host={host} alt={view.caption} width={layout.tileWidth} height={layout.tileHeight} open={() => open(index)} onShown={() => setLoaded((n) => n + 1)} />
            ))}
          </div>
        )}
        {view.state === "working" && view.tiles > 1 && (
          <div className="image-gen-grid placeholders" aria-hidden="true" style={{ gridTemplateColumns: `repeat(${layout.columns}, ${layout.tileWidth}px)`, gap: GAP }}>
            {Array.from({ length: view.tiles }, (_, index) => <span key={index} style={{ width: layout.tileWidth, height: layout.tileHeight }} />)}
          </div>
        )}
        {view.state !== "failed" && (
          <div className={"image-gen-cover" + (covered ? "" : " gone")} aria-hidden="true">
            {view.animate || view.state === "working" ? <LoadingGrid delay={0} compact label="Making the image" /> : null}
          </div>
        )}
        {view.state === "failed" && (
          <div className="image-gen-failed" role="alert">
            <ImageOff size={22} aria-hidden="true" />
            <strong>{view.title}</strong>
            {view.detail && <small>{view.detail}</small>}
            <span className="image-gen-actions">
              {view.retry && (
                <button type="button" className="set-button" disabled={retrying} onClick={retry}>
                  <RotateCcw size={13} aria-hidden="true" /> Try again
                </button>
              )}
              {view.settings && (
                <button type="button" className="set-button" onClick={() => window.dispatchEvent(new CustomEvent("botkins-open-settings", { detail: "Image generation" }))}>
                  <Settings2 size={13} aria-hidden="true" /> Image settings
                </button>
              )}
            </span>
          </div>
        )}
      </div>
      <figcaption className="image-gen-caption">
        <span className="image-gen-prompt">{view.caption}</span>
        {view.state === "working" && (
          <span className="image-gen-progress" aria-live="polite">
            {view.progress ?? "Making the image"}
            {view.percent !== undefined && <span className="image-gen-bar" aria-hidden="true"><span style={{ width: Math.round(view.percent * 100) + "%" }} /></span>}
          </span>
        )}
      </figcaption>
    </figure>
  );
});
