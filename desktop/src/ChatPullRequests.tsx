// A chat's pull requests: the github.com pull requests named in its messages, newest first. They
// appear in the leftmost pill above the message box. One pull
// request opens in the side pane at a tap; several show first as a short list over the message
// box, each one compact row (state, number, title, checks, review, +/−; then repository, branches
// and time). A row is an `a.pr-reference`, which the chat's own link handling opens in the side
// pane. It also shows a small preview card when the pointer rests on, or the keyboard reaches, a
// pull request link in a message. Self-contained, with its own reads, so the chat mounts it with
// one element.
// Rows follow T3 Code's linked pull request rows (apps/web/src/components/pullRequest/
// PullRequestListRow.tsx and ThreadPullRequestsPanel.tsx) and the preview its PullRequestLinkPreview.tsx
// (MIT, see desktop/THIRD-PARTY-NOTICES.txt).
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { GitPullRequestArrow } from "lucide-react";
import type { Calls } from "../desktop/remote/client/types";
import { DiffStat, LookIcon, LookPill } from "./pullRequestLook";
import { CHECKS_LOOK, REVIEW_LOOK, chatPullRequests, checksStateOf, pullRequestPill, pullRequestUrlOf, reviewDecisionOf, rowOf, stateLookOf, type PullRequestView } from "./shared/pullRequest";
import "./pull-request.css";

const PREVIEW_DELAY_MS = 350;

type Answer = ReturnType<Calls["link.pullRequest"]>;
type Host = { member?: true; capabilities: string[] } | null | undefined;

// Answers this window has had, so a row and a preview of the same pull request ask once. The
// computer keeps its own short cache too.
const known = new Map<string, Promise<Answer>>();
function read(url: string): Promise<Answer> {
  let answer = known.get(url);
  if (!answer) {
    answer = window.botkins["link.pullRequest"]({ url }).catch((): Answer => ({ available: false, reason: "" }));
    known.set(url, answer);
    if (known.size > 50) known.delete(known.keys().next().value!);
    // Forget it after a while, so a pull request that moved on is read again.
    setTimeout(() => known.get(url) === answer && known.delete(url), 60_000);
  }
  return answer;
}

function useAnswers(urls: string[], enabled: boolean) {
  const [answers, setAnswers] = useState<Record<string, Answer>>({});
  const key = urls.join(" ");
  useEffect(() => {
    if (!enabled || !key) return;
    let live = true;
    for (const url of key.split(" ")) void read(url).then((answer) => live && setAnswers((now) => (now[url] === answer ? now : { ...now, [url]: answer })));
    return () => { live = false; };
  }, [enabled, key]);
  return answers;
}

function Row({ url, answer }: { url: string; answer: Answer | undefined }) {
  const target = pullRequestUrlOf(url)!;
  const pull = answer?.available ? (answer.pull as PullRequestView) : undefined;
  const row = pull ? rowOf(pull) : null;
  return (
    <li>
      <a
        className="pr-row pr-reference"
        href={url}
        aria-label={row?.spoken ?? "Pull request " + target.number + ", loading"}
        // The chat opens a pull request link in its side pane first; this is the way out when it can't.
        onClick={(event) => { event.preventDefault(); void window.botkins.openLink(url); }}
      >
        <span className="pr-row-glyph">
          {row ? <LookIcon look={row.state} hidden /> : <GitPullRequestArrow size={16} className="pr-muted" aria-hidden />}
          {row?.conflict && <LookIcon look={row.conflict} size={11} hidden className="pr-conflict" />}
        </span>
        <span className="pr-row-lines">
          <span className="pr-row-line">
            <span className="pr-row-number">#{target.number}</span>
            <span className={"pr-row-title" + (row ? "" : " pr-muted")}>{pull?.title ?? "Loading…"}</span>
            {row?.checks && <LookIcon look={row.checks} size={14} />}
            {row?.review && <LookIcon look={row.review} size={14} />}
            {row && row.stat.additions + row.stat.deletions > 0 && <DiffStat additions={row.stat.additions} deletions={row.stat.deletions} />}
          </span>
          <span className="pr-row-line pr-row-meta">
            <span className="pr-row-repo">{target.repository}</span>
            {row?.branches && <span className="pr-row-branches">{row.branches}</span>}
            {row?.updated && <time dateTime={pull?.updatedAt}>{row.updated}</time>}
          </span>
        </span>
      </a>
    </li>
  );
}

/** A small card for a pull request link under the pointer or the keyboard's focus. */
function LinkPreview({ root, enabled }: { root: HTMLElement | null; enabled: boolean }) {
  const [shown, setShown] = useState<{ url: string; rect: DOMRect }>();
  const [answer, setAnswer] = useState<Answer>();
  const card = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!enabled || !root) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const linkOf = (target: EventTarget | null) => {
      const link = target instanceof Element ? target.closest(".md a[href]") : null;
      const pull = link && pullRequestUrlOf(link.getAttribute("href"));
      return link && pull ? { link, url: pull.url } : null;
    };
    const enter = (event: Event) => {
      const found = linkOf(event.target);
      if (!found) return;
      clearTimeout(timer);
      timer = setTimeout(() => setShown({ url: found.url, rect: found.link.getBoundingClientRect() }), event.type === "focusin" ? 0 : PREVIEW_DELAY_MS);
    };
    const leave = (event: Event) => {
      if (!linkOf(event.target)) return;
      const next = (event as MouseEvent | FocusEvent).relatedTarget;
      if (next instanceof Node && card.current?.contains(next)) return;
      clearTimeout(timer);
      timer = setTimeout(() => setShown(undefined), 150);
    };
    const away = () => { clearTimeout(timer); setShown(undefined); };
    const key = (event: KeyboardEvent) => event.key === "Escape" && away();
    root.addEventListener("mouseover", enter);
    root.addEventListener("focusin", enter);
    root.addEventListener("mouseout", leave);
    root.addEventListener("focusout", leave);
    root.addEventListener("scroll", away, true);
    window.addEventListener("keydown", key);
    return () => {
      clearTimeout(timer);
      root.removeEventListener("mouseover", enter);
      root.removeEventListener("focusin", enter);
      root.removeEventListener("mouseout", leave);
      root.removeEventListener("focusout", leave);
      root.removeEventListener("scroll", away, true);
      window.removeEventListener("keydown", key);
    };
  }, [root, enabled]);
  useEffect(() => {
    if (!shown) return;
    let live = true;
    setAnswer(undefined);
    void read(shown.url).then((result) => live && setAnswer(result));
    return () => { live = false; };
  }, [shown?.url]);
  if (!shown || (answer && !answer.available)) return null;
  const pull = answer?.available ? (answer.pull as PullRequestView) : undefined;
  const below = shown.rect.bottom + 8 + 150 < window.innerHeight;
  const style = {
    left: Math.max(12, Math.min(shown.rect.left, window.innerWidth - 352)),
    ...(below ? { top: shown.rect.bottom + 6 } : { bottom: window.innerHeight - shown.rect.top + 6 }),
  };
  const target = pullRequestUrlOf(shown.url)!;
  const decision = pull && reviewDecisionOf(pull.review);
  const checks = pull && checksStateOf(pull.checks);
  return createPortal(
    <div className="pr-preview" data-escape ref={card} style={style} role="tooltip" onMouseLeave={() => setShown(undefined)}>
      <div className="pr-preview-row">{pull && <LookPill look={stateLookOf(pull)} />}<span>{target.repository} #{target.number}</span></div>
      <div className="pr-preview-title">{pull?.title ?? "Loading…"}</div>
      {pull && (
        <div className="pr-preview-row">
          {pull.author && <span>@{pull.author}</span>}
          {decision && <span className="pr-preview-row"><LookIcon look={REVIEW_LOOK[decision]} size={14} hidden />{REVIEW_LOOK[decision].label}</span>}
          {checks && <span className="pr-preview-row"><LookIcon look={CHECKS_LOOK[checks]} size={14} hidden />{CHECKS_LOOK[checks].label}</span>}
        </div>
      )}
    </div>,
    document.body,
  );
}

const allowedOn = (host: Host) => !host || (!host.member && host.capabilities.includes("pr-panel-v1"));

/** Link previews stay available in earlier messages even when this turn has no PR pill. */
export function ChatPullRequests({ messages, host, showPill, open }: {
  messages: readonly { role?: string; text?: string }[]; host: Host; showPill: boolean; open: (url: string) => void;
}) {
  const allowed = allowedOn(host);
  const mount = useRef<HTMLDivElement>(null);
  const [root, setRoot] = useState<HTMLElement | null>(null);
  const urls = useMemo(() => chatPullRequests(allowed && showPill ? messages : undefined), [allowed, showPill, messages]);
  const pill = pullRequestPill(urls.length);
  const trigger = useRef<HTMLButtonElement>(null);
  const listKey = urls.join(" ");
  const [openList, setOpenList] = useState("");
  const shown = urls.length > 1 && openList === listKey;
  useEffect(() => setOpenList(""), [listKey]);
  // Read only while the list shows.
  const answers = useAnswers(urls, shown);
  const card = useRef<HTMLElement>(null);
  // The chat's column, for the link previews.
  useEffect(() => setRoot((mount.current?.parentElement?.closest(".chat-main") as HTMLElement | null) ?? mount.current?.parentElement ?? null), []);
  // The list closes on Escape and on a press anywhere else (the pill itself toggles it).
  useEffect(() => {
    if (!shown) return;
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpenList("");
    };
    const press = (event: PointerEvent) => {
      const target = event.target as Element | null;
      if (card.current?.contains(target) || trigger.current?.contains(target)) return;
      setOpenList("");
    };
    // A row is a link the chat opens in its side pane (ChatView's onClickCapture, which stops the click
    // there), so the list hears the click on the way in, before the chat's own handler gets it. It
    // closes after the click is through: taking the row out first would leave the chat's handler
    // without its target, and the link would be followed.
    const row = (event: MouseEvent) => {
      const target = event.target as Element | null;
      if (card.current?.contains(target) && target?.closest("a.pr-reference")) setTimeout(() => setOpenList(""));
    };
    document.addEventListener("keydown", key);
    document.addEventListener("pointerdown", press, true);
    document.addEventListener("click", row, true);
    return () => {
      document.removeEventListener("keydown", key);
      document.removeEventListener("pointerdown", press, true);
      document.removeEventListener("click", row, true);
    };
  }, [shown]);
  // A link the computer can't read (no gh, no access) is left out.
  const rows = urls.filter((url) => !answers[url] || answers[url].available);
  return (
    <div className="pr-card-mount" ref={mount}>
      {pill && <button type="button" className="canvas-chip" ref={trigger}
        aria-label={pill.spoken} aria-description={pill.hint} title={pill.hint}
        aria-expanded={urls.length > 1 ? shown : undefined}
        onClick={() => urls.length === 1 ? open(urls[0]!) : setOpenList(shown ? "" : listKey)}>
        <GitPullRequestArrow size={15} aria-hidden />{pill.label}
      </button>}
      {shown && (
        // A row is a link the chat opens in the side pane; the list then gets out of the way.
        <section className="pr-card" data-escape ref={card} aria-label="Pull requests in this chat">
          <p className="pr-card-head">Pull requests in this chat</p>
          {rows.length > 0 ? <ul>{rows.map((url) => <Row key={url} url={url} answer={answers[url]} />)}</ul> : <p className="pr-card-none">This computer can't read them. Check that the GitHub CLI is signed in.</p>}
        </section>
      )}
      <LinkPreview root={root} enabled={allowed} />
    </div>
  );
}
