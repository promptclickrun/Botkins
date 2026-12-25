// A page a bot sent, in the chat: a picture of its top, its name and its version. A press opens it in
// the work pane. The computer draws the picture; where it can't, the card draws the page itself, small
// and not to be pressed, and only while the card is on screen (ENERGY.md): off screen, or covered by
// the pane, its frame is gone and nothing of it runs.
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { FileCode } from "lucide-react";
import { loadThumbnailUrl, mediaKey } from "./artifactUrls";
import { readWholePage } from "./shared/htmlFile";
import { pageLine, pageTitle } from "./shared/pagePreview";
import type { Artifact } from "./types";
import { observeVisibleAnimation } from "./visibleAnimation";

// Loaded only to draw a card: everything that shows a reply's text imports this file.
const HtmlFrame = lazy(() => import("./HtmlFrame"));

/** A larger page isn't read only to draw its card. */
const LIVE_LIMIT = 2 * 1024 * 1024;

export function PageCard({ item, host, local = false, open }: { item: Artifact; host: string; local?: boolean; open: () => void }) {
  const key = mediaKey(item, host, local);
  const card = useRef<HTMLSpanElement>(null);
  const [seen, setSeen] = useState(false);
  const [visible, setVisible] = useState(false);
  useEffect(() => observeVisibleAnimation(card.current, (_state, on) => {
    const shows = on && !card.current?.closest("[inert]");
    setVisible(shows);
    if (shows) setSeen(true);
  }), []);
  // The last picture stays until the next version's is here. A null url: there is none, so the page itself is drawn.
  const [picture, setPicture] = useState<{ key: string; url: string | null }>();
  useEffect(() => {
    if (!seen) return;
    let current = true;
    void loadThumbnailUrl(item, host, local, 512).then((url) => { if (current) setPicture({ key, url }); });
    return () => { current = false; };
  }, [key, seen]);
  const live = picture && !picture.url && picture.key === key && item.size != null && item.size <= LIVE_LIMIT;
  const title = pageTitle(item.name);
  return (
    <span className="page-card" ref={card}>
      <span className="page-card-picture" aria-hidden="true" inert>
        {picture?.url
          ? <img src={picture.url} alt="" draggable={false} onError={() => setPicture({ key, url: null })} />
          : live ? visible && <LivePicture key={key} item={item} local={local} />
          : picture && <FileCode size={30} />}
      </span>
      <button type="button" className="page-card-open" title={item.path} onClick={open}>
        <strong>{title}</strong>
        <small>{pageLine(item.pageVersions)}</small>
      </button>
    </span>
  );
}

/** The page's top, drawn as it is in the same sandbox as in the pane. */
function LivePicture({ item, local }: { item: Artifact; local: boolean }) {
  const [frame, setFrame] = useState<string | null>();
  useEffect(() => {
    let current = true;
    let id: string | undefined;
    const drop = () => { if (id) void window.botkins.closeFilePage(id).catch(() => {}); };
    void readWholePage(async (offset, length) => {
      if (!current) throw new Error("Out of view.");
      const reply = local ? await window.botkins.previewChatPath(item.path, { offset, length }) : await window.botkins["artifacts.read"](item.id, { offset, length });
      return { data: Uint8Array.from(atob(reply.data), (character) => character.charCodeAt(0)), nextOffset: reply.nextOffset };
    }).then(async ({ bytes, whole }) => {
      if (!current) return;
      id = whole ? await window.botkins.openFilePage(new TextDecoder().decode(bytes)) : undefined;
      if (current) setFrame(id ?? null);
      else drop();
    }).catch(() => { if (current) setFrame(null); });
    return () => { current = false; drop(); };
  }, []);
  return frame ? <Suspense><HtmlFrame frame={frame} height={260} title={pageTitle(item.name)} /></Suspense> : frame === null ? <FileCode size={30} /> : null;
}
