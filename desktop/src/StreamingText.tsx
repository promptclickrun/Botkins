// A reply that is still arriving. Its finished Markdown blocks render once and are kept; only the
// open last block is parsed again on each tick (src/markdownBlocks.ts says where the blocks end, and
// its splitter looks only at the text that arrived since the last tick). A code fence that is still
// open is shown as plain text in its box until it closes, then parsed and colored once.
// shared/replyPace.ts paces the words and replyInk.tsx fades them in.
import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { OpenCodeBlock, RichBody } from "./RichText";
import { createBlockSplitter, streamParts } from "./markdownBlocks";
import { LinkPreviewCard, usePreview } from "./Extras";
import { replyParts, writingMarkdown, type Photo } from "./shared/replyParts";
import type { MentionDirectory } from "./PersonBadge";
import type { ChatFiles } from "./ChatFileLink";
import { Ink } from "./replyInk";
import { createReplyPacer, REPLY_FADE, type Release, releaseIn, replyArrivals } from "./shared/replyPace";
import { safeStreamingText } from "./transcriptViewport";
import { observeVisibleAnimation } from "./visibleAnimation";

/**
 * Whether a reply's words may animate: the setting is on, Reduce Motion is off, the window is in front,
 * and this row is on screen with nothing over it (visibleAnimation.ts). Until the observer has
 * answered, a row that was just drawn counts as on screen.
 */
function useReplyMotion(ref: RefObject<HTMLElement | null>, enabled: boolean): boolean {
  const [moves, setMoves] = useState(() => typeof document !== "undefined" && document.visibilityState === "visible" && document.hasFocus() &&
    !window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
  useLayoutEffect(() => {
    if (!enabled) return;
    return observeVisibleAnimation(ref.current, (state, _visible, known) => {
      if (known || state === "reduced") setMoves(state === "running");
    });
  }, [enabled, ref]);
  return enabled && moves;
}

const quiet = () => () => {};

export const StreamingText = memo(function StreamingText({
  text,
  chatId = "",
  animate = false,
  files,
  done = false,
  previews,
  onReveal,
}: {
  text: string;
  /** The chat it is in, so the finished message carries on where this was. */
  chatId?: string;
  /** Settings › Chat › Animate replies. */
  animate?: boolean;
  files?: ChatFiles;
  /** Once the stream has finalized, the rest comes in quickly. */
  done?: boolean;
  previews?: boolean;
  /** Called after each reveal so the viewport chaser can follow height growth. */
  onReveal?: () => void;
}) {
  const target = useMemo(() => safeStreamingText(text, done), [text, done]);
  const box = useRef<HTMLDivElement>(null);
  const moves = useReplyMotion(box, animate);
  const [pacer] = useState(() => createReplyPacer({
    text: target, shown: moves ? replyArrivals.liveFrom(chatId, target) : target.length, on: moves,
    onShow: (shown) => replyArrivals.drew(chatId, shown),
  }));
  const paced = useSyncExternalStore(moves ? pacer.subscribe : quiet, pacer.view, pacer.view);
  useLayoutEffect(() => pacer.receive(target, moves, done), [pacer, target, moves, done]);
  useLayoutEffect(() => pacer.stop, [pacer]);
  // The words of a new text wait for the pacer; anything it isn't pacing is drawn as it is.
  const shown = moves ? paced.text : target;
  const release = moves ? paced.release : undefined;
  const reveal = useCallback(() => onReveal?.(), [onReveal]);
  useLayoutEffect(reveal, [shown, reveal]);

  return <div ref={box}><AnswerText text={done && shown === target ? shown : writingMarkdown(shown)} streaming={!done} ink={moves} release={release} files={files} previews={previews} /></div>;
});

/**
 * A finished reply or update. Drawn just after its live text, it goes on from the last word the person
 * saw. History, and everything else, is there at once.
 */
export function LandedAnswer({ chatId, id, runId, animate, ...props }: AnswerProps & { chatId: string; id: string; runId?: string; animate: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  const [release, setRelease] = useState(() => animate ? replyArrivals.landed(chatId, id, runId, props.text) : undefined);
  useLayoutEffect(() => {
    if (!release) return;
    // Once its last letter is in, the message is plain text like any other.
    const timer = setTimeout(() => setRelease(undefined), release.at + (release.to - release.from) * release.pace + REPLY_FADE.LETTER_MS + 50 - Date.now());
    return () => clearTimeout(timer);
  }, [release]);
  const moves = useReplyMotion(box, !!release);
  return <div ref={box}><AnswerText {...props} ink={moves} release={moves ? release : undefined} /></div>;
}

type AnswerProps = {
  text: string; files?: ChatFiles; mentions?: MentionDirectory;
  previews?: boolean; streaming?: boolean;
  /** New words fade in, and the letters of `text` that are new. */
  ink?: boolean; release?: Release;
};

const open = (url: string) => (event: React.MouseEvent) => {
  event.preventDefault();
  void window.botkins.openLink(url);
};

function Picture({ photo, optional, host }: { host?: string; photo: Photo; optional: boolean }) {
  const { ref, preview } = usePreview<HTMLAnchorElement>(photo.url, host);
  if (preview !== undefined && !preview?.image) {
    return optional ? null : <a href={photo.url} onClick={open(photo.url)}>{photo.label}</a>;
  }
  return (
    <a ref={ref} href={photo.url} onClick={open(photo.url)} aria-label={photo.label} className="reply-photo">
      {preview?.image && <img alt={photo.label} src={preview.image} />}
    </a>
  );
}

function Mosaic({ photos, fallback, host }: { host?: string; photos: Photo[]; fallback?: Photo }) {
  const items = photos.length || !fallback ? photos : [fallback];
  return (
    <div className="reply-photos">
      {items.map((photo, i) => <Picture host={host} key={i + photo.url} photo={photo} optional={!photos.length} />)}
    </div>
  );
}

const Prose = memo(function Prose({ text, files, mentions, streaming, ink, release }: AnswerProps) {
  const splitter = useRef<ReturnType<typeof createBlockSplitter>>(null);
  const [inks] = useState(() => new Map<number, Ink>());
  const { blocks, openFence } = useMemo(() => {
    if (!streaming) return { blocks: [text], openFence: null };
    splitter.current ??= createBlockSplitter();
    return streamParts(text, splitter.current);
  }, [streaming, text]);
  const last = blocks.length - 1;
  let from = 0;
  return <>{blocks.map((block, index) => {
    const start = Math.max(from, text.indexOf(block, from));
    from = start + block.length;
    if (index === last && openFence) return <OpenCodeBlock key={index} language={openFence.language} code={openFence.code} />;
    if (!block) return null;
    // A block keeps its ink until its last words are in, while the next block starts.
    const part = ink ? releaseIn(release, start, index === last ? Math.max(from, text.length) : from) : undefined;
    if (index !== last && !part && inks.get(index)?.rests(Date.now())) inks.delete(index);
    if (ink && !inks.has(index) && (part || (streaming && index === last))) inks.set(index, new Ink());
    return <RichBody key={index} text={block} files={files} mentions={mentions} fresh={index === last && streaming} ink={ink ? inks.get(index) : undefined} release={part} />;
  })}</>;
});

/** The live and saved reply share the same layout. Only assistant text opts into previews. */
export const AnswerText = memo(function AnswerText({ text, previews, files, mentions, streaming, ink, release }: AnswerProps) {
  const answer = useMemo(() => previews ? replyParts(text, streaming) : undefined, [text, previews, streaming]);
  if (!answer) return <div className="md"><Prose {...{ text, files, mentions, streaming, ink, release }} /></div>;
  let from = 0;
  return (
    <>
      <div className="md">
        {answer.parts.map((part, i) => {
          const words = part.kind === "gallery" ? "" : part.text;
          const start = words ? text.indexOf(words, from) : -1;
          if (start >= 0) from = start + words.length;
          const props = { files, mentions, streaming: streaming && i === answer.parts.length - 1, ink, release: start < 0 ? undefined : releaseIn(release, start, from) };
          if (part.kind === "markdown") return <Prose key={i} {...props} text={part.text} />;
          if (part.kind === "gallery") return <Mosaic host={files?.hostId} key={i} photos={part.photos} />;
          return (
            <section className={"reply-place" + (part.compact ? " compact" : "")} key={i + part.url}>
              <Mosaic host={files?.hostId} photos={part.photos} fallback={{ url: part.url, label: part.name }} />
              <div className="reply-details">
                <a href={part.url} onClick={open(part.url)} className="reply-name">{part.name}</a>
                {part.facts && <div className="reply-facts">{part.facts}</div>}
                {part.text && <div className="md"><Prose {...props} text={part.text} /></div>}
              </div>
            </section>
          );
        })}
      </div>
      {answer.preview && <LinkPreviewCard host={files?.hostId} key={answer.preview} url={answer.preview} />}
    </>
  );
});
