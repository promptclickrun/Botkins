import { GiphyFetch } from "@giphy/js-fetch-api";
import { Search, X } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { GifPlayer, useGifMotion, useGifVisibility } from "./GifPlayer";
import { LoadingGrid } from "./LoadingGrid";
import { chatGif, giphyLink, type ChatGif } from "./shared/chatGif";

const key = import.meta.env?.VITE_GIPHY_WEB_KEY?.trim();
const client = key ? new GiphyFetch(key) : null;
const attribution = new URL("./shared/powered-by-giphy.png", import.meta.url).href;

export function GiphyPreview({ id, draft }: { id: string; draft?: boolean }) {
  const { ref, visible } = useGifVisibility();
  const [gif, setGif] = useState<ChatGif | null>();
  useEffect(() => {
    if (!visible || !client || gif !== undefined) return;
    let current = true;
    void client.gif(id).then(result => {
      const item = chatGif(result.data);
      if (current) setGif(item?.id === id ? item : null);
    }, () => { if (current) setGif(null); });
    return () => { current = false; };
  }, [id, visible, gif]);
  const open = () => void window.botkins.openLink(giphyLink(id));
  return <span className={draft ? "giphy-draft" : "giphy-message"} ref={ref}>
    {gif ? <GifPlayer src={gif.url} alt={gif.title} still={gif.still} onError={() => setGif(null)} />
      : !client || gif === null ? <span>GIF unavailable</span> : <LoadingGrid compact label="Loading GIF" />}
    {!draft && <button type="button" onClick={open} className="giphy-source">{gif?.creator ? `${gif.creator} on GIPHY` : "Open on GIPHY"}</button>}
  </span>;
}

function Result({ gif, pick, motion }: { gif: ChatGif; pick: (id: string) => void; motion: boolean }) {
  const { ref, visible } = useGifVisibility();
  const [failed, setFailed] = useState(false);
  const src = motion ? gif.url : gif.still;
  return <button type="button" disabled={failed} aria-label={`Add ${gif.title} to draft`} onClick={() => pick(gif.id)}>
    <span ref={ref}>{failed ? "GIF unavailable" : visible && src ?
      <img referrerPolicy="no-referrer" src={src} alt={gif.title} onError={() => setFailed(true)} /> : gif.title}</span>
    {gif.creator && <small>{gif.creator}</small>}
  </button>;
}

function Results({ query, pick }: { query: string; pick: (id: string) => void }) {
  const motion = useGifMotion();
  const [items, setItems] = useState<ChatGif[]>([]);
  const [offset, setOffset] = useState(0);
  const [next, setNext] = useState<number | null>();
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!client) return;
    let current = true;
    setNext(undefined);
    setError("");
    const timer = setTimeout(async () => {
      try {
        const options = { rating: "pg" as const, limit: 24, offset };
        const result = await (query ? client.search(query, options) : client.trending(options));
        if (!current) return;
        const page = result.data.map(chatGif).filter(item => item !== null);
        if (result.data.length && !page.length) throw new Error("No playable GIFs");
        setItems(previous => [...new Map([...previous, ...page].map(item => [item.id, item])).values()]);
        const end = offset + result.data.length;
        setNext(end > offset && end <= 4999 && end < result.pagination.total_count ? end : null);
      } catch (reason) {
        if (current) setError(reason instanceof Error && "status" in reason && reason.status === 429
          ? "GIPHY is busy. Try again later." : "Couldn’t load GIFs from GIPHY.");
      }
    }, query && !offset ? 300 : 0);
    return () => { current = false; clearTimeout(timer); };
  }, [query, offset, retry]);
  if (!client) return <p>GIPHY isn’t set up in this build. Use Choose files to attach a GIF.</p>;
  return <div className="giphy-results">
    {!query && <h3>Trending</h3>}
    <div className="giphy-grid">{items.map(gif => <Result key={gif.id} gif={gif} motion={motion} pick={pick} />)}</div>
    {error ? <p role="alert">{error} <button type="button" className="secondary" onClick={() => setRetry(n => n + 1)}>Try again</button></p>
      : next === undefined ? <LoadingGrid compact label="Loading GIFs" />
      : next !== null ? <button type="button" className="secondary" onClick={() => setOffset(next)}>Show more</button>
      : !items.length && <p role="status">No GIFs found. Try another search.</p>}
  </div>;
}

export function GiphyPicker({ anchor, close, pick }: { anchor: HTMLElement | null; close: () => void; pick: (id: string) => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [query, setQuery] = useState("");
  useLayoutEffect(() => {
    const panel = dialog.current!;
    panel.showModal();
    const position = () => {
      if (!anchor) return;
      const rect = anchor.getBoundingClientRect();
      const top = rect.top - panel.offsetHeight - 10;
      panel.style.left = Math.max(10, Math.min(rect.left, innerWidth - panel.offsetWidth - 10)) + "px";
      panel.style.top = Math.max(10, top >= 10 ? top : Math.min(rect.bottom + 10, innerHeight - panel.offsetHeight - 10)) + "px";
    };
    position();
    window.addEventListener("resize", position);
    return () => { window.removeEventListener("resize", position); panel.close(); };
  }, [anchor]);
  return createPortal(<dialog ref={dialog} className="giphy-picker" aria-label="Add a GIF" onCancel={close}
    onPointerDown={event => { if (event.target === event.currentTarget) close(); }}>
    <div className="giphy-content">
      <header><h2>Add a GIF</h2><img className="giphy-credit" src={attribution} alt="Powered by GIPHY" />
        <button type="button" aria-label="Close GIFs" onClick={close}><X size={18} /></button></header>
      {client && <label><Search size={17} /><input type="search" autoFocus aria-label="Search GIPHY" placeholder="Search GIPHY" maxLength={50} value={query} onChange={e => setQuery(e.target.value)} /></label>}
      <Results key={query.trim()} query={query.trim()} pick={pick} />
    </div>
  </dialog>, document.body);
}
