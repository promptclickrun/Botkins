import { useEffect, useState } from "react";
import { ExternalLink, FileCode2, GitPullRequest } from "lucide-react";
import type { Calls, PullRequestDetail } from "../desktop/remote/client/types";
import { diffTotals, patchRows, statusTone } from "../desktop/link/pr-review.mjs";
import { pullRequestUrl } from "../desktop/link/pr-url.mjs";
import { RichText } from "./RichText";
import "./pull-request.css";

type ChangedFile = PullRequestDetail["files"][number];
function Counts({ additions, deletions }: Pick<ChangedFile, "additions" | "deletions">) {
  return <span className="pr-counts"><b>+{additions}</b> <b>−{deletions}</b></span>;
}
function State({ label }: { label: string }) {
  return <span className={'pr-status tone-' + statusTone(label)}>{label}</span>;
}
function FilePatch({ url, path }: { url: string; path: string }) {
  const [answer, setAnswer] = useState<ReturnType<Calls["link.pullRequestDiff"]>>();
  useEffect(() => {
    let live = true;
    window.botkins["link.pullRequestDiff"]({ url, path }).then(
      result => live && setAnswer(result), () => live && setAnswer({ available: false, reason: "Couldn't load the diff." }),
    );
    return () => { live = false; };
  }, [url, path]);
  if (!answer?.available || !answer.text) return <p role="status">{answer?.available ? "No text changes." : answer?.reason ?? "Loading diff…"}</p>;
  return <div className="pr-patch" tabIndex={0} role="region" aria-label={'Diff for ' + path}><div>{patchRows(answer.text).map((row, i) =>
    <div key={i} className={'pr-line ' + row.kind}><span>{row.old}</span><span>{row.next}</span><code>{row.text}</code></div>
  )}</div></div>;
}
function Review({ pr }: { pr: PullRequestDetail }) {
  const [tab, setTab] = useState<'Code' | 'Summary' | 'Checks'>('Code');
  const [file, setFile] = useState(pr.files[0]);
  const groups = new Map<string, ChangedFile[]>();
  for (const item of pr.files) {
    const slash = item.path.lastIndexOf('/');
    const dir = slash < 0 ? '.' : item.path.slice(0, slash);
    if (!groups.has(dir)) groups.set(dir, []);
    groups.get(dir)!.push(item);
  }
  const select = (f: ChangedFile) => { setFile(f); setTab('Code'); };
  return <>
    <header className="pr-head"><div className="pr-crumb"><GitPullRequest size={16} /> {pr.repository || pullRequestUrl(pr.url)?.repository} <span>/ #{pr.number}</span></div>
      <h2>{pr.title}</h2><div className="pr-facts"><State label={pr.state === 'open' && pr.draft ? 'draft' : pr.state} />{pr.author && <span>@{pr.author}</span>}{pr.updatedAt && <time dateTime={pr.updatedAt}>Updated {new Date(pr.updatedAt).toLocaleDateString()}</time>}</div>
      <div className="pr-branches">{pr.base && pr.head && <span><code>{pr.base}</code> ← <code>{pr.head}</code></span>}<span>{pr.files.length} files　<Counts {...diffTotals(pr.files)} /></span></div>
    </header>
    <nav aria-label="Pull request views" className="pr-nav">{(['Summary','Code','Checks'] as const).map(name => <button key={name} aria-pressed={tab === name} onClick={() => setTab(name)}>{name}{name !== 'Summary' && <small>{name === 'Code' ? pr.files.length : pr.checks.length}</small>}</button>)}</nav>
    {tab === 'Code' && (file ? <div className="pr-workspace"><nav className="pr-tree" aria-label="Changed files">{Array.from(groups, ([dir, items]) => <details key={dir} open><summary>{dir}</summary>{items.map(f => <button key={f.path} title={f.path} aria-label={f.path} aria-pressed={file.path === f.path} onClick={() => select(f)}><FileCode2 size={14} /><span>{f.path.split('/').at(-1)}</span></button>)}</details>)}</nav>
      <div className="pr-file"><div className="pr-filename"><code>{file.path}</code><Counts {...file} /></div><FilePatch key={file.path} path={file.path} url={pr.url} /></div></div> : <p>No changed files.</p>)}
    {tab === 'Summary' && <div className="pr-summary"><div className="pr-facts"><State label={pr.summary} /><State label={pr.review} /></div><h3>Description</h3><RichText text={pr.body || 'No description.'} />{pr.createdAt && <small>Created {new Date(pr.createdAt).toLocaleString()}</small>}<h3>Changed files</h3>{pr.files.length ? pr.files.map(f => <button className="pr-list-row" key={f.path} onClick={() => select(f)}><code>{f.path}</code><Counts {...f} /></button>) : <p>No changed files.</p>}</div>}
    {tab === 'Checks' && <div className="pr-checks"><h3>{pr.summary}</h3>{pr.checks.map((check,i) => <div className="pr-list-row" key={i}><span>{check.name}</span><State label={check.result} /></div>)}</div>}
  </>;
}
export function PullRequestPanel({ url }: { url: string }) {
  const [answer, setAnswer] = useState<ReturnType<Calls["link.pullRequest"]>>();
  useEffect(() => {
    let live = true;
    window.botkins["link.pullRequest"]({ url }).then(result => live && setAnswer(result), () => live && setAnswer({ available: false, reason: "Couldn't load the pull request." }));
    return () => { live = false; };
  }, [url]);
  return <section className="pr-panel pr-review" aria-label="Pull request"><button className="pr-external textbutton" onClick={() => void window.botkins.openLink(url)}><ExternalLink size={13} /> Open on GitHub</button>
    {answer?.available ? <Review key={answer.pull.url} pr={answer.pull} /> : <p role="status">{answer?.reason ?? 'Loading pull request…'}</p>}
  </section>;
}
