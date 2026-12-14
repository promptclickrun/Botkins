import { useState } from "react";
import { ArrowRight, Users } from "lucide-react";
import { BotAvatar } from "./Avatar";
import { ProjectPicker } from "./ProjectChanges";
import { defaultThreadProject, eligibleProject, threadProjects } from "./threadProject";
import type { ChatMode, State } from "./types";
import "./groups.css";

const api = window.botkins;
const GROUP_MAX = 6;

/**
 * The New chat dialog's body. Clicking a bot starts a chat with it at once, as before.
 * Choose the project before clicking a bot or ticking bots for a group.
 */
export default function NewChat({
  state,
  project: preset,
  groupOnly = false,
  open,
  fail,
}: {
  state: State;
  /** A project the chat is made in, chosen before the dialog opened (a project's Chats). Only bots that may use it are offered. */
  project?: string;
  /** Inbox's Group chat entry must not start a one-bot thread on a row click. */
  groupOnly?: boolean;
  /** Shows the new chat. */
  open: (id: string) => Promise<void>;
  fail: (e: unknown) => void;
}) {
  const [selection, setPicked] = useState<string[]>([]);
  const picked = selection.filter(id => state.bots.some(b => b.id === id));
  const first = state.bots.find(b => b.id === picked[0]);
  const [projectId, setProjectId] = useState(() => preset ?? defaultThreadProject(state)?.id);
  const group = picked.length > 1;
  const projects = threadProjects(state);
  const chosen = projects.find(p => p.id === projectId);
  const project = (groupOnly || group) && chosen?.folder ? undefined : chosen;
  const [folder, setFolder] = useState<string>();
  const [mode, setMode] = useState<ChatMode>(chosen?.mode ?? "default");
  const [busy, setBusy] = useState(false);
  const toggle = (id: string) =>
    setPicked(picked.includes(id) ? picked.filter(x => x !== id) : picked.length < GROUP_MAX ? [...picked, id] : picked);
  async function start(ids: string[]) {
    if (busy || (groupOnly && ids.length < 2)) return;
    setBusy(true);
    try {
      let id: string;
      // A chat in a project is made with it, so the backend checks every bot's access first
      // and the session opens in the project's folder.
      if (project) id = await api.startProjectChat(ids, project.id, project.folder ? mode : "default", folder);
      else if (ids.length > 1) id = await api.createGroupChat(ids);
      else id = await api.createChat(ids[0]);
      await open(id);
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  }
  const bots = preset && project ? state.bots.filter(b => eligibleProject(state, b, project)) : state.bots;
  const blocked = new Set(project ? bots.filter(b => !eligibleProject(state, b, project)).map(b => b.id) : []);
  if (preset && !project) return <p role="alert">That project is no longer available.</p>;
  return (
    <>
      <p className="chat-pick-intro">{groupOnly ? "Choose two to six bots on the same computer." : "Pick a bot. Tick bots to start a group chat."}</p>
      {!preset && (!!projects.length || (!groupOnly && picked.length > 0)) && (
        <ProjectPicker
          state={{ ...state, projects }}
          botIds={picked}
          groupOnly={groupOnly}
          projectId={project?.id}
          mode={mode}
          folder={folder}
          change={(p, m, path) => {
            setFolder(path);
            setProjectId(p);
            setMode(m);
          }}
          fail={fail}
        />
      )}
      {/* The bots as rows of one card: the tick box picks, the row starts a chat at once. */}
      {preset && project && !bots.length && <p className="muted">No bot can use {project.name} yet. Give one access on the project's Access tab.</p>}
      <div className="chat-pick group">
        {bots.map((b) => {
          const on = picked.includes(b.id);
          const full = !on && picked.length >= GROUP_MAX;
          const unavailable = blocked.has(b.id);
          const fixedFolder = !!preset && !!project?.folder && !!first;
          const elsewhere = !!first && state.remote?.unified && (first.hostId ?? "local") !== (b.hostId ?? "local");
          return (
            <div className={"rowwrap group-row" + (on ? " selected" : "")} key={b.id}>
              <input
                type="checkbox"
                aria-label={"Pick " + b.name}
                checked={on}
                disabled={full || elsewhere || busy || (!on && (unavailable || fixedFolder))}
                title={elsewhere ? "Choose bots on the same computer" : full ? "A group chat holds up to 6 bots" : undefined}
                onChange={() => toggle(b.id)}
              />
              <button className="row" disabled={busy || unavailable || (groupOnly && (full || elsewhere))} onClick={() => groupOnly ? toggle(b.id) : void start([b.id])}>
                <BotAvatar bot={b} size={40} />
                <span className="rowtext">
                  <strong>{b.name}</strong>
                  <small>{unavailable ? "Can't use this project" : [b.role, b.hostName].filter(Boolean).join(" · ")}</small>
                </span>
                {!groupOnly && <ArrowRight size={16} className="row-chevron" />}
              </button>
            </div>
          );
        })}
      </div>
      {(groupOnly || picked.length > 0) && (
        <div className="chat-pick-actions">
          <small>
            {group
              ? picked.length + " bots answer in turn. Group chats are text only."
              : picked.length ? "1 bot picked. Tick another to make a group chat." : ""}
          </small>
          <button className="btn primary" disabled={busy || (groupOnly && !group) || picked.some(id => blocked.has(id))} onClick={() => void start(picked)}>
            {group || groupOnly ? (
              <>
                <Users size={16} /> Start group chat
              </>
            ) : (
              "Start chat"
            )}
          </button>
        </div>
      )}
    </>
  );
}
