import { memo, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { coastArt, coastPose, COAST_FADE, type CoastLayer, type CoastProps, lightTravel, sameCoast, type Shift } from "./shared/inboxCoastArt";
import { observeVisibleAnimation } from "./visibleAnimation";

const fadeTiming = { id: "coast-fade", duration: COAST_FADE, easing: "ease-in-out" };

function Layer({ layer, shift, outgoing }: { layer: CoastLayer; shift?: Shift; outgoing?: boolean }) {
  const id = useId();
  const ref = useRef<SVGSVGElement>(null);
  const { paths, motion, viewBox, left, top, width, height } = layer;
  useLayoutEffect(() => {
    if (!shift || !ref.current) return;
    const keys = [{ translate: "0px 0px" }, { translate: `${shift.x}px ${shift.y}px` }];
    const slide = ref.current.animate(outgoing ? keys : keys.reverse(), { ...fadeTiming, fill: "both" });
    return () => slide.cancel();
  }, [shift, outgoing]);
  useLayoutEffect(() => {
    if (!motion || !ref.current) return;
    const steps = motion.kind === "slide" ? 1 : 48;
    const keys = Array.from({ length: steps + 1 }, (_, i) => {
      const { x, y, opacity } = coastPose(motion, motion.seconds * Math.min(i / steps, 0.999999));
      return { transform: `translate(${x}px,${y}px)`, opacity };
    });
    const animation = ref.current.animate(keys, { id: "coast-loop", duration: motion.seconds * 1000, iterations: Infinity });
    return () => animation.cancel();
  }, [motion]);
  return (
    <svg ref={ref} viewBox={viewBox} preserveAspectRatio="none" style={{ position: "absolute", left, top, width, height }}>
      <defs>
        {paths.map(({ paint }, i) => {
          if (typeof paint === "string") return null;
          const stops = paint.stops.map(([offset, color, alpha], j) => <stop key={j} offset={offset} stopColor={color} stopOpacity={alpha} />);
          return paint.axis === "radial" ? <radialGradient key={i} id={`${id}-${i}`}>{stops}</radialGradient> :
            <linearGradient key={i} id={`${id}-${i}`} x2={paint.axis === "x" ? "100%" : "0%"} y2={paint.axis === "y" ? "100%" : "0%"}>{stops}</linearGradient>;
        })}
      </defs>
      {paths.map(({ d, paint, opacity, stroke }, i) => {
        const color = typeof paint === "string" ? paint : `url(#${id}-${i})`;
        return <path key={i} d={d} opacity={opacity} fill={stroke ? "none" : color} stroke={stroke ? color : undefined} strokeWidth={stroke} strokeLinecap="round" />;
      })}
    </svg>
  );
}

type PictureProps = { frame: CoastProps["frame"]; width: number; height: number; other?: CoastProps["frame"]; outgoing?: boolean };
const Picture = memo(function Picture({ frame, width, height, other, outgoing }: PictureProps) {
  const layers = useMemo(() => coastArt(frame, width, height), [frame, width, height]);
  const travel = useMemo(() => lightTravel(frame, other, width, height), [frame, other, width, height]);
  return layers.map(layer => <Layer key={layer.name} layer={layer} shift={travel?.[layer.name]} outgoing={outgoing} />);
});

export const InboxCoast = memo(function InboxCoast({ frame, active }: CoastProps) {
  const ref = useRef<HTMLDivElement>(null);
  const front = useRef<HTMLDivElement>(null);
  const clock = useRef({ start: null as number | null, elapsed: 0, fadeStart: 0 });
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [visible, setVisible] = useState(false);
  const [previous, setPrevious] = useState(frame);
  const moving = active && visible;
  const from = JSON.stringify(previous), to = JSON.stringify(frame);
  const fade = moving && from !== to;
  useLayoutEffect(() => {
    const el = ref.current!;
    const resize = new ResizeObserver(([{ contentRect: { width, height } }]) => setSize({ width, height }));
    resize.observe(el);
    const stop = observeVisibleAnimation(el, state => setVisible(state === "running"));
    return () => { resize.disconnect(); stop?.(); };
  }, []);
  useLayoutEffect(() => {
    if (!fade) { setPrevious(frame); return; }
    clock.current.fadeStart = Number(document.timeline.currentTime);
    const transition = front.current!.animate([{ opacity: 0 }, { opacity: 1 }], fadeTiming);
    transition.onfinish = () => setPrevious(frame);
    return () => { transition.onfinish = null; transition.cancel(); };
  }, [frame, fade]);
  // Child layout effects have installed the new layers. Give them the same
  // active time as the surviving layers, even when a resize replaced only the
  // travel keyframes. The compositor runs independently between commits.
  useLayoutEffect(() => {
    const time = clock.current, now = Number(document.timeline.currentTime);
    if (moving) time.start ??= now - time.elapsed;
    else if (time.start !== null) {
      time.elapsed = now - time.start;
      time.start = null;
    }
    for (const animation of ref.current!.getAnimations({ subtree: true })) {
      if (animation.id === "coast-fade") animation.startTime = time.fadeStart;
      if (animation.id !== "coast-loop") continue;
      if (time.start !== null) animation.startTime = time.start;
      else {
        animation.pause();
        animation.currentTime = time.elapsed;
      }
    }
  });
  return (
    <div ref={ref} aria-hidden="true" style={{ position: "absolute", inset: 0, overflow: "hidden", pointerEvents: "none", background: frame.sky[1] }}>
      {fade && <div key={from} style={{ position: "absolute", inset: 0 }}><Picture {...size} frame={previous} other={frame} outgoing /></div>}
      <div key={to} ref={front} style={{ position: "absolute", inset: 0 }}>
        <Picture {...size} frame={frame} other={fade ? previous : undefined} />
      </div>
    </div>
  );
}, sameCoast);
