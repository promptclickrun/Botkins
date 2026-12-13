// A reply that is still arriving. Its finished Markdown blocks render once and are kept; only the
// open last block is parsed again on each tick (src/markdownBlocks.ts says where the blocks end, and
// its splitter looks only at the text that arrived since the last tick). A code fence that is still
// open is shown as plain text in its box until it closes, then parsed and colored once.
// Render ordinary fragments immediately. Only large bursts need a frame loop.
import { memo, useLayoutEffect, useMemo, useRef, useState } from "react";
import { OpenCodeBlock, RichBody } from "./RichText";
import { createBlockSplitter, streamParts } from "./markdownBlocks";
import type { ChatFiles } from "./ChatFileLink";
import {
  nextPacedLength,
  PACE_BURST_CHARS,
  safeStreamingText,
} from "./transcriptViewport";

const prefersReducedMotion = () =>
  typeof window !== "undefined" &&
  typeof window.matchMedia === "function" &&
  window.matchMedia("(prefers-reduced-motion: reduce)").matches;

export const StreamingText = memo(function StreamingText({
  text,
  files,
  done = false,
  onReveal,
}: {
  text: string;
  files?: ChatFiles;
  /** Once the stream has finalized, show the full redacted reply immediately. */
  done?: boolean;
  /** Called after each paced reveal frame so the viewport chaser can follow height growth. */
  onReveal?: () => void;
}) {
  const target = useMemo(() => safeStreamingText(text, done), [text, done]);

  const [shownLen, setShownLen] = useState<number>(() => {
    if (done || prefersReducedMotion() || (typeof document !== "undefined" && document.hidden)) {
      return target.length;
    }
    return target.length <= PACE_BURST_CHARS ? target.length : 0;
  });

  const targetRef = useRef(target);
  const shownRef = useRef(shownLen);
  const onRevealRef = useRef(onReveal);
  const pacing = !done && target.length - shownLen > PACE_BURST_CHARS &&
    !(typeof document !== "undefined" && document.hidden) && !prefersReducedMotion();
  useLayoutEffect(() => {
    targetRef.current = target;
    onRevealRef.current = onReveal;
    shownRef.current = pacing ? shownLen : target.length;
    if (!pacing && shownLen !== target.length) setShownLen(target.length);
  }, [target, shownLen, pacing, onReveal]);

  // A new delta changes the destination, not the clock. Restarting the loop on
  // each append can cancel the pending frame before it gets a chance to run.
  useLayoutEffect(() => {
    if (!pacing) return;
    let rafId = 0;
    let lastTime = typeof performance !== "undefined" ? performance.now() : Date.now();
    const tick = (now: number) => {
      rafId = 0;
      const dtMs = Math.max(0, now - lastTime);
      lastTime = now;
      const latestTarget = targetRef.current;
      const next = nextPacedLength(shownRef.current, latestTarget, dtMs, {
        reduced: prefersReducedMotion(),
        hidden: typeof document !== "undefined" && document.hidden,
      });
      if (next !== shownRef.current) {
        shownRef.current = next;
        setShownLen(next);
      }
      if (next < latestTarget.length) {
        rafId = requestAnimationFrame(tick);
      }
    };
    const onVisibility = () => {
      if (document.hidden && shownRef.current < targetRef.current.length) {
        if (rafId) {
          cancelAnimationFrame(rafId);
          rafId = 0;
        }
        shownRef.current = targetRef.current.length;
        setShownLen(targetRef.current.length);
      }
    };
    rafId = requestAnimationFrame(tick);
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibility);
    }
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibility);
      }
    };
  }, [pacing]);

  const visibleText = pacing ? target.slice(0, shownLen) : target;

  useLayoutEffect(() => {
    onRevealRef.current?.();
  }, [visibleText]);

  const splitter = useRef<ReturnType<typeof createBlockSplitter>>(null);
  splitter.current ??= createBlockSplitter();
  const { blocks, openFence } = useMemo(() => streamParts(visibleText, splitter.current!), [visibleText]);
  const last = blocks.length - 1;
  // The blocks sit side by side in one box, so the page's spacing between a box's rows holds.
  return (
    <div className="md">
      {blocks.map((block, index) =>
        index === last && openFence && !done ? (
          <OpenCodeBlock key={index} language={openFence.language} code={openFence.code} />
        ) : block ? (
          <RichBody key={index} text={block} files={files} fresh={index === last && !done} />
        ) : null,
      )}
    </div>
  );
});
