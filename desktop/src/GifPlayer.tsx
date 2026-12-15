import { useEffect, useRef, useState } from "react";
import { Maximize2, Pause, Play } from "lucide-react";
import "./gif.css";

export function useGifVisibility() {
  const ref = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    let intersects = typeof IntersectionObserver === "undefined";
    const update = () => setVisible(intersects && !document.hidden);
    const observer = intersects ? null : new IntersectionObserver(([entry]) => {
      intersects = entry.isIntersecting;
      update();
    });
    if (ref.current) observer?.observe(ref.current);
    document.addEventListener("visibilitychange", update);
    update();
    return () => {
      observer?.disconnect();
      document.removeEventListener("visibilitychange", update);
    };
  }, []);
  return { ref, visible };
}

export function useGifMotion() {
  const [reduced, setReduced] = useState(() => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches);
  useEffect(() => {
    const query = matchMedia("(prefers-reduced-motion: reduce)");
    const change = () => setReduced(query.matches);
    query.addEventListener("change", change);
    return () => query.removeEventListener("change", change);
  }, []);
  return !reduced;
}

/** A GIF in an img has no pause API. Draw one frame and release the decoder while paused. */
function StillFrame({ src, alt, onError }: { src: string; alt: string; onError: () => void }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const image = new Image();
    image.onload = () => {
      const canvas = ref.current;
      if (!canvas) return;
      const scale = Math.min(1, 1024 / Math.max(image.width, image.height));
      canvas.width = Math.max(1, Math.round(image.width * scale));
      canvas.height = Math.max(1, Math.round(image.height * scale));
      canvas.getContext("2d")?.drawImage(image, 0, 0, canvas.width, canvas.height);
      image.removeAttribute("src");
    };
    image.onerror = () => onError();
    image.referrerPolicy = "no-referrer";
    image.src = src;
    return () => { image.onload = image.onerror = null; image.removeAttribute("src"); };
  }, [src]);
  return <canvas ref={ref} role="img" aria-label={alt} />;
}

type Props = {
  src: string; alt: string; still?: string; active?: boolean; open?: () => void; onError: () => void;
  className?: string; onDoubleClick?: () => void;
};

export function GifPlayer({ src, alt, still, active = true, open, onError, className = "", onDoubleClick }: Props) {
  const { ref, visible } = useGifVisibility();
  const motion = useGifMotion();
  const [play, setPlay] = useState<boolean>();
  useEffect(() => setPlay(undefined), [motion, src]);
  const playing = active && visible && (play ?? motion);
  const label = playing ? "Pause GIF" : "Play GIF";
  return <span ref={ref} className={"gif-player " + className} onDoubleClick={onDoubleClick}>
    {playing || still ? <img src={playing ? src : still} alt={alt} draggable={false} onError={onError} referrerPolicy="no-referrer" />
      : <StillFrame src={src} alt={alt} onError={onError} />}
    <button type="button" aria-label={label} title={label} onClick={() => setPlay(!playing)}>
      {playing ? <Pause size={15} /> : <Play size={15} />}
    </button>
    {open && <button type="button" aria-label={"Open " + alt} title={alt} onClick={open}><Maximize2 size={15} /></button>}
  </span>;
}
