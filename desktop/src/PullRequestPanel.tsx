// A github.com pull request in the side pane, read only: a header (state, title, author, branches,
// totals) and four tabs, Summary, Timeline, Code and Checks. The layout follows T3 Code's pull
// request view (apps/web/src/components/pullRequest/PullRequestDetailLayout.tsx and
// PullRequestDetailPanel.tsx; MIT, see desktop/THIRD-PARTY-NOTICES.txt). The words, icons and
// tones are src/shared/pullRequest.ts, shared with the phone.
import { memo, useEffect, useMemo, useState } from "react";
import { ExternalLink, FileCode2, FileText, GitCommitHorizontal, MessageSquare, Tag } from "lucide-react";
import type { Calls } from "../desktop/remote/client/types";
import { patchRows } from "../desktop/link/pr-review.mjs";
import { RichText } from "./RichText";
import { highlightRuns } from "./diffHighlight";
import { DiffStat, LookIcon, LookPill } from "./pullRequestLook";
import {
  CHECKS_LOOK, REVIEW_LOOK, ago, branchWords, checkDuration, checkLook, checksStateOf, conflictOf, diffLines, diffStatOf, filesWords, languageOf,
  mergeLook, pullRequestUrlOf, reviewDecisionOf, reviewEventLook, stateLookOf, timelineOf, updatedWords,
  type DiffLine, type Look, type PullRequestView, type TimelineItem,
} from "./shared/pullRequest";
import "./pull-request.css";

type Tab = "Summary" | "Timeline" | "Code" | "Checks";
type ChangedFile = PullRequestView["files"][number];
const UPDATE = "Update the app on your computer to see this.";
const open = (url: string) => void window.botkins.openLink(url);

function Header({ pr }: { pr: PullRequestView }) {
  const stat = diffStatOf(pr);
  const conflict = conflictOf(pr);
  return (
    <header className="pr-head">
      <div className="pr-head-top">
        <LookPill look={stateLookOf(pr)} />
        {conflict && <LookPill look={conflict} />}
        <span className="pr-crumb">{pr.repository || pullRequestUrlOf(pr.url)?.repository} <span>#{pr.number}</span></span>
        <button className="pr-external textbutton" onClick={() => open(pr.url)}>GitHub <ExternalLink size={12} aria-hidden /></button>
      </div>
      <h2>{pr.title}</h2>
      <div className="pr-meta">{[pr.author && "@" + pr.author, updatedWords(pr.updatedAt)].filter(Boolean).join(" · ")}</div>
      <div className="pr-branches">
        {pr.base && pr.head ? <code aria-label={pr.base + " receives changes from " + pr.head}>{branchWords(pr)}</code> : <span />}
        <span>{filesWords(stat.files)} <DiffStat additions={stat.additions} deletions={stat.deletions} /></span>
      </div>
    </header>
  );
}

function Summary({ pr, more, openChecks }: { pr: PullRequestView; more: boolean; openChecks: () => void }) {
  const merge = mergeLook(pr);
  const checksState = checksStateOf(pr.checks);
  const decision = reviewDecisionOf(pr.review);
  const rows: { look: Look; onClick?: () => void }[] = [
    ...(merge ? [{ look: merge }] : []),
    ...(checksState ? [{ look: CHECKS_LOOK[checksState], onClick: openChecks }] : []),
    ...(decision ? [{ look: REVIEW_LOOK[decision] }] : []),
  ];
  return (
    <div className="pr-summary">
      <div className={pr.body ? "" : "pr-muted"}><RichText text={pr.body || "No description."} /></div>
      {rows.length > 0 && (
        <ul className="pr-status-rows">
          {rows.map(({ look, onClick }) => (
            <li key={look.label}>
              {onClick ? <button onClick={onClick}><LookIcon look={look} hidden />{look.label}</button> : <span><LookIcon look={look} hidden />{look.label}</span>}
            </li>
          ))}
        </ul>
      )}
      {!more && <p className="pr-muted">{UPDATE}</p>}
      {!!pr.labels?.length && (
        <div className="pr-labels" aria-label={"Labels: " + pr.labels.map((label) => label.name).join(", ")}>
          <Tag size={13} aria-hidden />
          {pr.labels.map((label) => (
            <span key={label.name} className="pr-label">{label.color && <i style={{ background: "#" + label.color }} />}{label.name}</span>
          ))}
        </div>
      )}
      {!!pr.reviewers?.length && <p className="pr-muted">Review asked of {pr.reviewers.join(", ")}</p>}
    </div>
  );
}

function Event({ event }: { event: TimelineItem }) {
  const who = event.author ?? "Someone";
  const when = ago(event.at);
  const icon =
    event.kind === "review" ? <LookIcon look={reviewEventLook(event.state)} hidden />
    : event.kind === "commit" ? <GitCommitHorizontal size={16} aria-hidden className="pr-muted" />
    : event.kind === "comment" ? <MessageSquare size={16} aria-hidden className="pr-muted" />
    : <FileText size={16} aria-hidden className="pr-muted" />;
  const line = event.kind === "description" ? "opened this" : event.kind === "comment" ? "commented" : event.kind === "commit" ? "pushed a commit" : reviewEventLook(event.state).label;
  return (
    <li className={"pr-event " + event.kind}>
      <span className="pr-event-icon">{icon}</span>
      <div>
        <div className="pr-meta"><b>{who}</b> {line}{when && <> · <time dateTime={event.at}>{when}</time></>}</div>
        {event.kind === "commit" ? (
          <div className="pr-commit"><span>{event.title}</span><code>{event.sha.slice(0, 7)}</code></div>
        ) : event.body ? (
          <RichText text={event.body} />
        ) : event.kind === "description" ? (
          <p className="pr-muted">No description.</p>
        ) : null}
      </div>
    </li>
  );
}

/** One line of a diff: a colored bar, old and new numbers, and the code with its word marks. */
const Line = memo(function Line({ line }: { line: DiffLine }) {
  if (line.kind === "hunk" || line.kind === "meta") return <div className={"pr-dl " + line.kind}><code>{line.parts.map((part) => part.text).join("")}</code></div>;
  return (
    <div className={"pr-dl " + line.kind}>
      <span className="pr-num">{line.old}</span>
      <span className="pr-num">{line.next}</span>
      <span className="pr-sign" aria-hidden>{line.kind === "add" ? "+" : line.kind === "del" ? "−" : ""}</span>
      <code>
        {line.parts.map((part, index) => (
          <span key={index} className={(part.scope ? "s-" + part.scope.split(".")[0] : "") + (part.changed ? " pr-changed" : "")}>{part.text}</span>
        ))}
      </code>
    </div>
  );
});

function FilePatch({ url, path }: { url: string; path: string }) {
  const [answer, setAnswer] = useState<ReturnType<Calls["link.pullRequestDiff"]>>();
  useEffect(() => {
    let live = true;
    window.botkins["link.pullRequestDiff"]({ url, path }).then(
      (result) => live && setAnswer(result), () => live && setAnswer({ available: false, reason: "Couldn't load the diff." }),
    );
    return () => { live = false; };
  }, [url, path]);
  const text = answer?.available ? answer.text : undefined;
  const language = languageOf(path);
  const lines = useMemo(() => (text === undefined ? undefined : diffLines(patchRows(text), language ? (code) => highlightRuns(code, language) : undefined)), [text, language]);
  if (!lines) return <p role="status" className="pr-muted">{answer && !answer.available ? answer.reason : "Loading the diff…"}</p>;
  if (!lines.length) return <p className="pr-muted">No text changes.</p>;
  const digits = String(Math.max(1, ...lines.map((line) => Math.max(line.old ?? 0, line.next ?? 0)))).length;
  return (
    <div className="pr-diff" tabIndex={0} role="region" aria-label={"Diff for " + path} style={{ ["--pr-digits" as string]: digits + "ch" }}>
      {lines.map((line) => <Line key={line.key} line={line} />)}
    </div>
  );
}

function Code({ pr, file, setFile }: { pr: PullRequestView; file: ChangedFile | undefined; setFile: (file: ChangedFile) => void }) {
  const groups = useMemo(() => {
    const map = new Map<string, ChangedFile[]>();
    for (const item of pr.files) {
      const slash = item.path.lastIndexOf("/");
      const dir = slash < 0 ? "." : item.path.slice(0, slash);
      if (!map.has(dir)) map.set(dir, []);
      map.get(dir)!.push(item);
    }
    return [...map];
  }, [pr.files]);
  if (!file) return <p className="pr-muted">No changed files.</p>;
  return (
    <div className="pr-workspace">
      <nav className="pr-tree" aria-label="Changed files">
        {groups.map(([dir, items]) => (
          <details key={dir} open>
            <summary>{dir}</summary>
            {items.map((item) => (
              <button key={item.path} title={item.path} aria-label={item.path + ", " + item.additions + " added, " + item.deletions + " removed"} aria-pressed={file.path === item.path} onClick={() => setFile(item)}>
                <FileCode2 size={14} aria-hidden /><span>{item.path.split("/").at(-1)}</span><DiffStat additions={item.additions} deletions={item.deletions} />
              </button>
            ))}
          </details>
        ))}
      </nav>
      <div className="pr-file">
        <div className="pr-filename"><code>{file.path}</code><DiffStat additions={file.additions} deletions={file.deletions} /></div>
        <FilePatch key={file.path} path={file.path} url={pr.url} />
      </div>
    </div>
  );
}

function Checks({ pr }: { pr: PullRequestView }) {
  const state = checksStateOf(pr.checks);
  if (!pr.checks.length) return <p className="pr-muted">No checks.</p>;
  return (
    <div className="pr-checks">
      {state && <h3><LookIcon look={CHECKS_LOOK[state]} hidden /> {CHECKS_LOOK[state].label}</h3>}
      <ul>
        {pr.checks.map((check, index) => {
          const look = checkLook(check);
          const sub = [look.label, checkDuration(check), check.workflow].filter(Boolean).join(" · ");
          const body = <><LookIcon look={look} hidden /><span className="pr-check-name">{check.name}<small>{sub}</small></span>{check.url && <ExternalLink size={13} aria-hidden className="pr-muted" />}</>;
          return (
            <li key={index}>
              {check.url ? <button onClick={() => open(check.url!)} aria-label={check.name + ", " + sub + ". Open on GitHub"}>{body}</button> : <div>{body}</div>}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function Review({ pr, more }: { pr: PullRequestView; more: boolean }) {
  const [tab, setTab] = useState<Tab>("Summary");
  const [file, setFile] = useState(pr.files[0]);
  const stat = diffStatOf(pr);
  const counts: Partial<Record<Tab, number>> = { Code: stat.files, Checks: pr.checks.length };
  const timeline = useMemo(() => timelineOf(pr), [pr]);
  return (
    <>
      <Header pr={pr} />
      <nav aria-label="Pull request views" className="pr-nav" role="tablist">
        {(["Summary", "Timeline", "Code", "Checks"] as const).map((name) => (
          <button key={name} role="tab" aria-selected={tab === name} aria-pressed={tab === name} onClick={() => setTab(name)}>
            {name}{counts[name] !== undefined && <small>{counts[name]}</small>}
          </button>
        ))}
      </nav>
      {tab === "Summary" && <Summary pr={pr} more={more} openChecks={() => setTab("Checks")} />}
      {tab === "Timeline" && (
        <div className="pr-timeline">
          <ul>{timeline.map((event, index) => <Event key={index} event={event} />)}</ul>
          {(pr.timelineNote || !more) && <p className="pr-muted">{pr.timelineNote ?? UPDATE}</p>}
        </div>
      )}
      {tab === "Code" && <Code pr={pr} file={file} setFile={setFile} />}
      {tab === "Checks" && <Checks pr={pr} />}
    </>
  );
}

export function PullRequestPanel({ url }: { url: string }) {
  const [answer, setAnswer] = useState<ReturnType<Calls["link.pullRequest"]>>();
  useEffect(() => {
    let live = true;
    window.botkins["link.pullRequest"]({ url }).then((result) => live && setAnswer(result), () => live && setAnswer({ available: false, reason: "Couldn't load the pull request." }));
    return () => { live = false; };
  }, [url]);
  const pull = answer?.available ? (answer.pull as PullRequestView) : undefined;
  // A computer with "pr-panel-v2" always sends a timeline (or says why not) and mergeability.
  const more = !!pull && (pull.timeline !== undefined || pull.timelineNote !== undefined || pull.mergeable !== undefined);
  return (
    <section className="pr-panel pr-review" aria-label="Pull request">
      {pull ? <Review key={pull.url} pr={pull} more={more} /> : (
        <>
          <p role="status" className="pr-muted">{answer && !answer.available ? answer.reason : "Loading the pull request…"}</p>
          <button className="pr-external textbutton" onClick={() => open(url)}><ExternalLink size={13} aria-hidden /> Open on GitHub</button>
        </>
      )}
    </section>
  );
}
