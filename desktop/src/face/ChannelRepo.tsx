// A channel's GitHub repository, for its owner: attaching one, how it stands, and what to do when a sync paused.
// Synced is only ever the computer's word (desktop/channel-repo.mjs).
import { AlertTriangle, Check, FolderGit2, GitBranch, RefreshCw } from "lucide-react";
import { useEffect, useState } from "react";
import { shortTime, useAsk } from "../Pages";
import { REPO_POLICY, repoStatus, type ChannelRepo as Repo, type RepoPause } from "../shared/channel";
import { said } from "./ChannelForm";

const api = window.botkins;

/** Attaches a repository. Answers with its branches when it has no main and the owner has to choose one. */
export async function attach(channelId: string, repository: string, base?: string): Promise<string[] | undefined> {
  const answer = await api["channelWork.attachRepo"](channelId, { repository, ...(base && { base }) });
  return "needsBase" in answer ? answer.branches : undefined;
}

/** The repository field: a name or a GitHub link, with this computer's repositories offered as it is typed. */
export function AttachRepo({ channelId, value, change, branches, follow, busy }: {
  /** Any id of the computer that has the channel, or will have it. */
  channelId: string; value: string; change: (value: string) => void; busy: boolean;
  /** Set when the repository has no main: the branches it has. */
  branches?: string[]; follow?: (branch: string) => void;
}) {
  const [offered, setOffered] = useState<string[]>([]);
  useEffect(() => {
    let live = true;
    // Without a sign-in there is nothing to offer, and a typed name still works.
    if (channelId) api["channelWork.repositories"](channelId).then((names) => live && setOffered(names), () => {});
    return () => { live = false; };
  }, [channelId]);
  return (
    <div className="channel-repo-field">
      <label>
        GitHub repository
        <input list="channel-repositories" value={value} disabled={busy} placeholder="owner/repo or a GitHub link" maxLength={512} spellCheck={false} onChange={(e) => change(e.target.value)} />
      </label>
      <datalist id="channel-repositories">{offered.map((name) => <option key={name} value={name} />)}</datalist>
      {branches ? <BranchChoice branches={branches} busy={busy} follow={(branch) => follow?.(branch)} /> : <p className="channel-hint">{REPO_POLICY}</p>}
    </div>
  );
}

/** A repository without the branch to follow: the owner names another one, which nothing here picks for them. */
function BranchChoice({ branches, busy, follow, missing = "main" }: { branches: string[]; busy: boolean; follow: (branch: string) => void; missing?: string }) {
  const [base, setBase] = useState("");
  // The branch chosen for one repository says nothing about the next.
  const chosen = branches.includes(base) ? base : "";
  return (
    <>
      <p className="channel-hint" role="alert">{branches.length
        ? "This repository has no " + missing + " branch, so the channel can’t follow it the usual way. Choose the branch it should stay current with."
        : "This repository has no branches yet. Push a first commit, then connect it."}</p>
      {branches.length > 0 && (
        <span className="channel-line">
          <select aria-label="Branch to follow" value={chosen} disabled={busy} onChange={(e) => setBase(e.target.value)}>
            <option value="" disabled>Choose a branch</option>
            {branches.map((name) => <option key={name}>{name}</option>)}
          </select>
          <button type="button" className="face-pill" data-primary="" disabled={busy || !chosen} onClick={() => follow(chosen)}>Follow {chosen || "branch"}</button>
        </span>
      )}
    </>
  );
}

function Pause({ pause, children }: { pause: RepoPause; children?: React.ReactNode }) {
  return (
    <div className="channel-pause">
      <strong><AlertTriangle size={16} aria-hidden="true" />{pause.message}</strong>
      <p>{pause.fix}</p>
      {!!pause.files?.length && <ul aria-label="Files">{pause.files.map((file) => <li key={file}><code>{file}</code></li>)}</ul>}
      {children && <span className="channel-buttons">{children}</span>}
    </div>
  );
}

export function ChannelRepo({ channelId, repo, lead, openChat }: { channelId: string; repo?: Repo; lead?: string; openChat: (id: string) => void }) {
  const dialogs = useAsk();
  const [name, setName] = useState("");
  const [branches, setBranches] = useState<string[]>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const run = async (what: () => Promise<unknown>) => {
    setBusy(true);
    setError("");
    try { await what(); } catch (e) { setError(said(e)); } finally { setBusy(false); }
  };
  const connect = (base?: string) => run(async () => setBranches(await attach(channelId, name.trim(), base)));
  // The base is gone, or the checkout is: connecting again names the branches there are, or makes the checkout anew.
  const again = (base: string) => run(async () => setBranches(await attach(channelId, repo!.repository, base)));
  const status = repo && repoStatus(repo);
  const syncing = repo?.state === "syncing";
  return (
    <section className="channel-block" aria-labelledby="channel-repo">
      <h2 id="channel-repo">Repository{status && <em className="channel-state" data-tone={status.tone} role="status">
        {status.tone === "good" ? <Check size={14} aria-hidden="true" /> : status.tone === "warn" ? <AlertTriangle size={14} aria-hidden="true" /> : <RefreshCw size={14} aria-hidden="true" />}{status.label}</em>}</h2>
      {!repo ? (
        <form onSubmit={(e) => { e.preventDefault(); if (name.trim()) void connect(); }}>
          <AttachRepo channelId={channelId} value={name} change={(value) => { setName(value); setBranches(undefined); }} branches={branches} busy={busy} follow={(base) => void connect(base)} />
          {!branches && <button className="face-pill" data-primary="" disabled={busy || !name.trim()}>{busy ? "Connecting…" : "Connect"}</button>}
        </form>
      ) : (
        <>
          <ul>
            <li><FolderGit2 size={18} aria-hidden="true" /><span className="channel-main"><strong>{repo.repository}</strong>
              <small>Follows {repo.base}{repo.syncedAt ? " · last synced " + shortTime(repo.syncedAt) : ""}</small></span></li>
            {repo.branches?.map((b) => (
              <li key={b.chatId} className="channel-branch">
                <GitBranch size={18} aria-hidden="true" />
                <span className="channel-main"><strong>{b.title || b.branch}</strong><small><code>{b.branch}</code> · {b.state === "synced" ? "Synced" : b.state === "paused" ? "Paused" : "Waiting"}{b.recheck ? " · its checks have to run again" : ""}</small>
                  {b.note && <small>{b.note}</small>}</span>
                <button type="button" className="face-pill" onClick={() => openChat(b.chatId)}>Open</button>
                {b.pause && <Pause pause={b.pause}>
                  {b.pause.reason === "conflict" && lead && <button type="button" className="face-pill" data-primary="" disabled={busy}
                    onClick={() => void run(async () => openChat(await api["channelWork.resolveConflict"](channelId, b.chatId)))}>Ask {lead} to resolve it</button>}
                </Pause>}
              </li>
            ))}
          </ul>
          {repo.pause && <Pause pause={repo.pause}>
            {repo.pause.reason === "rewritten" && <button type="button" className="face-pill" disabled={busy || syncing} onClick={async () => {
              if (await dialogs.ask({ title: "Accept the new history?", body: "The commits made in this channel move onto the new origin/" + repo.base + ". Each branch as it was is kept.", confirm: "Accept new history" }))
                void run(() => api["channelWork.syncRepo"](channelId, true));
            }}>Accept new history</button>}
            {repo.pause.reason === "base" && (branches ? <BranchChoice branches={branches} busy={busy || syncing} missing={repo.base} follow={(branch) => void again(branch)} />
              : <button type="button" className="face-pill" disabled={busy || syncing} onClick={() => void again(repo.base)}>Choose a branch</button>)}
            {repo.pause.reason === "missing" && <button type="button" className="face-pill" disabled={busy || syncing} onClick={() => void again(repo.base)}>Connect again</button>}
          </Pause>}
          <p className="channel-quiet">{REPO_POLICY}</p>
          <span className="channel-buttons">
            <button type="button" className="face-pill" disabled={busy || syncing} onClick={() => void run(() => api["channelWork.syncRepo"](channelId))}><RefreshCw size={16} aria-hidden="true" />Sync now</button>
            <button type="button" className="face-pill" disabled={busy || syncing} onClick={async () => {
              if (await dialogs.ask({ title: "Disconnect " + repo.repository + "?", body: "Botkins stops keeping this channel current. The folder, the branches and all work stay.", confirm: "Disconnect" }))
                void run(() => api["channelWork.detachRepo"](channelId));
            }}>Disconnect</button>
          </span>
        </>
      )}
      {error && <p className="channel-bad" role="alert">{error}</p>}
      {dialogs.node}
    </section>
  );
}
