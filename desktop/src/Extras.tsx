import { ChatSpeech } from "./shared/turnSpeech";
import { capturing, localChoice } from "./tinyAsr";
import { queueReading } from "./voice";
import type { Message } from "./types";
import { useEffect, useRef, useState } from "react";
import type { LinkPreview, WorkingLevel } from "./types";
import { liveOn, readAloud, stopReading } from "./voice";
import { stripCitationLinks } from "./shared/voiceCitations";
import { workingLevel, workingSound } from "./workingSound";
import { previewCache } from "./shared/previewCache";
import { domain } from "./shared/replyParts";
import "./extras.css";

const previews = previewCache<LinkPreview>(url => window.botkins.linkPreview(url));

/** Always use the host's public-only fetcher, including when the target is a picture.
 * Keep long chat histories from starting requests until they approach the viewport. */
export function usePreview<T extends HTMLElement>(url: string, host = "local") {
  const ref = useRef<T>(null);
  const [result, setResult] = useState<{ host: string; url: string; page: LinkPreview | null }>();
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let live = true;
    const load = () => {
      void previews.load(host, url).then(page => {
        if (live) setResult({ host, url, page });
      });
    };
    const observer = typeof IntersectionObserver !== "undefined" ? new IntersectionObserver(entries => {
      if (entries.some(e => e.isIntersecting)) {
        observer?.disconnect();
        load();
      }
    }, { rootMargin: "240px" }) : null;
    if (observer) observer.observe(el);
    else load();
    return () => { live = false; observer?.disconnect(); };
  }, [host, url]);
  return { ref, preview: result?.host === host && result.url === url ? result.page : previews.peek(host, url) };
}

export function LinkPreviewCard({ url, host }: { url: string; host?: string }) {
  const { ref, preview } = usePreview<HTMLButtonElement>(url, host);
  if (preview === undefined) return <button ref={ref} disabled aria-hidden className="preview-pending" />;
  if (!preview) return null;
  return (
    <button
      ref={ref}
      className="link-preview"
      title={preview.url}
      onClick={() => void window.botkins.openLink(preview.url)}
      aria-label={"Open " + preview.title}
    >
      {preview.image && <img src={preview.image} alt="" />}
      <span>
        <small>{domain(preview.url)}</small>
        <strong>{preview.title}</strong>
        {preview.description && <span className="link-preview-text">{preview.description}</span>}
      </span>
    </button>
  );
}

/** Plain text for speech: Markdown marks, code, citations and links removed. */
export function speakable(text: string) {
  return stripCitationLinks(text.replace(/```[\s\S]*?```/g, " (code) "))
    .replace(/`([^`]*)`/g, "$1")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\[[^\]]*\]/g, "$1")
    .replace(/^[ \t]*\[[^\]]+\]:[ \t]*\S+.*$/gm, "")
    .replace(/\[\^[^\]]+\]/g, "")
    .replace(/https?:\/\/\S+/g, "a link")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/[*_~>|#]/g, "")
    .replace(/\s+([,.;:!?])/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

/** Speaks text aloud with the voice chosen in Settings › Voice (src/voice.ts), or stops it when it is already being read. */
export function toggleSpeech(text: string) {
  void readAloud("text:" + text.length + ":" + text.slice(0, 80), text);
}

/**
 * Reads each new reply aloud, once it is finished, while the setting is on and this chat is open.
 * Meanwhile the working sound fills the wait (src/shared/workingSound.ts), and the reply starts only
 * after it has faded. `working` is the bot's own level, if it set one.
 */
export function useReadAloud(enabled: boolean, chatId: string, latest?: { key: string; text: string; index?: number; botId?: string }, finished = true, working?: WorkingLevel, feed?: {
  lines: Message[]; from: number; run?: string; stream: string; bot?: string; updates: boolean
}) {
  const auto = useRef(new ChatSpeech());
  const [optedIn, setOptedIn] = useState(() => localChoice("updates") === "yes");
  useEffect(() => {
    const refresh = () => setOptedIn(localChoice("updates") === "yes");
    window.addEventListener("voice-preference", refresh);
    window.addEventListener("storage", refresh);
    return () => { window.removeEventListener("voice-preference", refresh); window.removeEventListener("storage", refresh); };
  }, []);
  const interim = enabled && !!feed?.updates && optedIn;
  useEffect(() => {
    auto.current = new ChatSpeech();
    return () => { if (interim) stopReading(); };
  }, [chatId, interim]);
  useEffect(() => {
    if (!interim || !feed) return;
    const lines = auto.current.advance(feed.lines, feed.from, feed.run, feed.stream, feed.bot, !liveOn() && !capturing() && !document.hidden);
    if (!lines.length) return;
    void workingSound.stop();
    for (const line of lines) queueReading(chatId + ":auto:" + line.id, line.text, line.bot);
  }, [chatId, interim, feed?.lines, feed?.from, feed?.run, feed?.stream, feed?.bot]);
  const last = useRef<string | undefined>(undefined);
  useEffect(() => {
    last.current = latest?.key;
    return () => {
      void workingSound.stop();
      stopReading();
    };
  }, [chatId]);
  useEffect(() => {
    if (!enabled || finished || liveOn()) return;
    workingSound.start(workingLevel(working));
    return () => void workingSound.stop();
  }, [enabled, finished, chatId]);
  useEffect(() => {
    if (!latest || latest.key === last.current || !finished) return;
    last.current = latest.key;
    if (enabled && !interim && latest.text && !liveOn() && !capturing()) {
      const key = latest.index != null ? chatId + ":" + latest.index : latest.key;
      void workingSound.stop().then(() => readAloud(key, latest.text, latest.botId));
    }
  }, [latest?.key, enabled, finished]);
}
