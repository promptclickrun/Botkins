// A reply that is still arriving. Its finished Markdown blocks render once and are kept; only the
// open last block is parsed again on each tick (src/markdownBlocks.ts says where the blocks end, and
// its splitter looks only at the text that arrived since the last tick). A code fence that is still
// open is shown as plain text in its box until it closes, then parsed and colored once.
// While streaming (`!done`), trailing incomplete words are held back before secret redaction so
// partial tokens cannot flash unredacted, and bursts > 96 chars are paced via rAF at >= 140 ch/s
// (90 ms catchup) on whitespace/grapheme-safe boundaries.
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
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
  /** True once the stream has finalized; releases any held trailing partial word immediately. */
  done?: boolean;
  /** Called after each paced reveal frame so the viewport chaser can follow height growth. */
  onReveal?: () => void;
}) {
  // Hold trailing incomplete words while streaming and redact secret-like tokens before render.
  const target = useMemo(() => safeStreamingText(text, done), [text, done]);

  const [shownLen, setShownLen] = useState<number>(() => {
    if (done || prefersReducedMotion() || (typeof document !== "undefined" && document.hidden)) {
      return target.length;
    }
    return target.length <= PACE_BURST_CHARS ? target.length : 0;
  });

  const targetRef = useRef(target);
  targetRef.current = target;
  const shownRef = useRef(shownLen);
  shownRef.current = shownLen;
  const onRevealRef = useRef(onReveal);
  onRevealRef.current = onReveal;

  useEffect(() => {
    const curTarget = targetRef.current;
    // Reset if stream restarted or shrank.
    if (shownRef.current > curTarget.length) {
      shownRef.current = curTarget.length;
      setShownLen(curTarget.length);
      return;
    }
    const hidden = typeof document !== "undefined" && document.hidden;
    const reduced = prefersReducedMotion();
    if (done || hidden || reduced || curTarget.length - shownRef.current <= PACE_BURST_CHARS) {
      if (shownRef.current !== curTarget.length) {
        shownRef.current = curTarget.length;
        setShownLen(curTarget.length);
      }
      return;
    }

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
  }, [target, done]);

  const visibleText = shownLen >= target.length ? target : target.slice(0, shownLen);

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
