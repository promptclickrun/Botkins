import { useCallback, useEffect, useRef, useState } from "react";
import { Bell, CheckCircle2, ChevronDown, ChevronRight, Circle, ListChecks, LockKeyhole, Plus, Users } from "lucide-react";
import { Sheet } from "./SettingsRows";
import { settingsHostId } from "./settingsHost";
import type { InboxTodo, InboxTodoRequest, InboxTodoView } from "./shared/inboxTodos";
import type { State } from "./types";
import "./inbox-todos.css";

const when = (time: number) => new Date(time).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
type Save = Extract<InboxTodoRequest, { op: "save" }>;
type Target = { hostId: string; selection: number; name: string; unavailable?: string };

/** Keep mounted even when empty. Increment newItem from New to-do. A new
 * host/person gets a fresh instance, never the previous list, draft or Undo. */
export function InboxTodos({ state, newItem = 0 }: { state: State; newItem?: number }) {
  const { remote } = state;
  const hostId = settingsHostId(state);
  const selection = remote?.selection ?? 0;
  const host = remote?.unified ? remote.unifiedHosts?.find(h => h.id === hostId) : remote?.using;
  const team = remote?.unified && hostId !== "local" ? remote.settingsView?.team : state.team;
  const me = team && "me" in team ? team.me : undefined;
  const name = host?.name ?? remote?.localName ?? "This computer";
  const unavailable = hostId !== "local" && host?.state !== "online" ? "Reconnect to that computer to open My to-dos."
    : hostId !== "local" && !host?.capabilities?.includes("inbox-todos-v1") ? `Update ${name} to use My to-dos.`
    : (host?.member && !me) || me?.role.isolated || (me && !me.role.perms.agents?.includes("view")) ? "My to-dos isn’t available for this role."
    : undefined;
  const key = JSON.stringify([hostId, selection, me?.memberId, unavailable]);
  const consumed = useRef(0);
  return <List key={key} target={{ hostId, selection, name, unavailable }} newItem={newItem} consumed={consumed} />;
}

function List({ target, newItem, consumed }: { target: Target; newItem: number; consumed: { current: number } }) {
  const { hostId, selection, name, unavailable } = target;
  const [view, setView] = useState<InboxTodoView>();
  const [all, setAll] = useState(false);
  const [editor, edit] = useState<InboxTodo | "new">();
  const [undo, setUndo] = useState<InboxTodo>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const writing = useRef(false);
  const serial = useRef(0);
  const call = useCallback(async (request: InboxTodoRequest) => {
    if (unavailable || writing.current) return;
    const write = request.op !== "list";
    const current = ++serial.current;
    if (write) { writing.current = true; setBusy(true); }
    try {
      const result = await window.botkins.inboxTodos(request, { hostId, selection });
      if (current !== serial.current) return;
      setView(result);
      setError("");
      if (write) {
        edit(undefined);
        setUndo(request.op === "complete" && request.done ? result.items.find(row => row.id === request.id) : undefined);
      }
    } catch (e) {
      if (current !== serial.current) return;
      setError(String(e).includes("This to-do changed") ? "This to-do changed. Refresh and reopen it."
        : write ? "Couldn’t confirm the change. Try again or refresh your list." : "Couldn’t load My to-dos.");
    } finally {
      if (write) { writing.current = false; setBusy(false); }
    }
  }, [hostId, selection, unavailable]);
  const refresh = useCallback(() => void call({ op: "list" }), [call]);
  useEffect(() => {
    refresh();
    window.addEventListener("focus", refresh);
    return () => { serial.current++; window.removeEventListener("focus", refresh); };
  }, [refresh]);
  useEffect(() => {
    if (!newItem || newItem === consumed.current) return;
    consumed.current = newItem;
    edit("new");
  }, [newItem, consumed]);
  useEffect(() => {
    if (!undo) return;
    const timer = window.setTimeout(() => setUndo(undefined), 8000);
    return () => window.clearTimeout(timer);
  }, [undo]);

  const items = view?.items ?? [];
  const open = items.filter(row => !row.done);
  const rows = all ? [...open, ...items.filter(row => row.done)] : open.slice(0, 3);
  const toggle = ({ id, revision, done }: InboxTodo) => void call({ op: "complete", id, revision, done: !done });
  const close = () => { if (!busy) { edit(undefined); if (error) refresh(); } };
  // Only a list that was read can say it is empty. One that can't be read says why.
  if (!items.length && !editor && !error) return unavailable || view ? <p className="face-todo-none" role="status">{unavailable ?? "No to-dos yet."}</p> : null;
  return <section className="my-todos" aria-label="My to-dos">
    {!!items.length && <header>
      <h2>My to-dos</h2>
      {(all || rows.length < items.length) && <button type="button" aria-expanded={all} onClick={() => setAll(!all)}>
        {all ? <>Show less <ChevronDown size={16} /></> : <>See all <ChevronRight size={16} /></>}
      </button>}
      <button type="button" aria-label="New to-do" disabled={busy} onClick={() => edit("new")}><Plus size={19} /></button>
    </header>}
    {rows.map(row => {
      const Icon = row.taskId ? ListChecks : row.sharedWith.length ? Users : LockKeyhole;
      const bot = view?.bots.find(b => b.id === row.assignedTo);
      const access = row.taskId ? (bot ? `Assigned to ${bot.name}` : "Task created") : row.sharedWith.length ? "Shared · Read only" : "Private";
      return <div key={row.id} className="my-todo-row">
        <button type="button" role="checkbox" aria-checked={row.done} aria-label={row.title} disabled={busy} onClick={() => toggle(row)}>
          {row.done ? <CheckCircle2 size={22} /> : <Circle size={22} />}
        </button>
        <button type="button" className="my-todo-edit" disabled={busy} onClick={() => edit(row)}>
          <span>{row.title}</span><small><Icon size={14} />{access}
            {row.remindAt && !row.done && <span><Bell size={14} />{when(row.remindAt)}</span>}
          </small>
        </button>
      </div>;
    })}
    {undo && <div role="status">To-do completed <button type="button" disabled={busy} onClick={() => toggle(undo)}>Undo</button></div>}
    {error && !editor && <div role="alert">{error} <button type="button" onClick={refresh}>Refresh</button></div>}
    {editor && (view ? <Editor item={editor === "new" ? undefined : editor} view={view} name={name}
      busy={busy} error={error} close={close} save={request => void call(request)} />
      : <Sheet title="New to-do" close={close} submit={() => {}} footer={<button type="button" onClick={close}>Close</button>}>
          <p role="status">{unavailable || error || "Opening My to-dos…"}</p>
          {error && <button type="button" onClick={refresh}>Retry</button>}
        </Sheet>)}
  </section>;
}

function Editor({ item, view, name, busy, error, close, save }: {
  item?: InboxTodo; view: InboxTodoView; name: string; busy: boolean; error: string; close: () => void; save: (request: Save) => void;
}) {
  const [id] = useState(() => item?.id ?? crypto.randomUUID());
  const [title, setTitle] = useState(item?.title ?? "");
  const [mode, setMode] = useState(item?.sharedWith.length ? "Shared" : "Private");
  const [shared, setShared] = useState(item?.sharedWith ?? []);
  const [assignee, setAssignee] = useState("");
  const [remindAt, remind] = useState(item?.remindAt ?? null);
  const [times] = useState(() => {
    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);
    return [Date.now() + 3600000, tomorrow.setHours(9, 0, 0, 0)];
  });
  const assign = mode === "Assign";
  const available = (id: string) => view.bots.some(bot => bot.id === id);
  const sharedWith = mode === "Shared" ? shared.filter(available) : [];
  const stale = item && !view.items.some(row => row.id === item.id && row.revision === item.revision);
  const disabled = busy || stale || !title.trim() || (assign && !available(assignee)) || (mode === "Shared" && !sharedWith.length);
  function submit() {
    if (disabled) return;
    if (item?.sharedWith.some(id => !sharedWith.includes(id)) && !window.confirm("Remove read access for the bots you deselected? This won’t erase earlier chats.")) return;
    save({ op: "save", id, revision: item?.revision ?? 0, title: title.trim(), sharedWith, remindAt, ...(assign && { assignTo: assignee }) });
  }
  return <Sheet title={item ? "Edit to-do" : "New to-do"} close={close} submit={() => { if (!assign) submit(); }} footer={<>
    {(stale || error) && <span className="int-sheet-error" role="alert">{stale ? "This to-do changed. Close and reopen it." : error}</span>}
    <button type="button" className="set-button" disabled={busy} onClick={close}>Cancel</button>
    {assign ? <button type="button" className="set-button primary" disabled={disabled} onClick={submit}>Assign task</button>
      : <button type="submit" className="set-button primary" disabled={disabled}>Save</button>}
  </>}>
    <fieldset className="my-todo-fields" disabled={busy}>
      <small>On {name}</small>
      <label>To-do<input autoFocus autoComplete="off" maxLength={120} required value={title} readOnly={!!item?.taskId} onChange={e => setTitle(e.target.value)} /></label>
      {item?.taskId ? <small>Task created. Checking off this to-do won’t change the task.</small> : <>
        <div className="segmented" role="group" aria-label="Access">
          {["Private", "Shared", ...(view.assignment === "ready" && !item?.done ? ["Assign"] : [])].map(choice =>
            <button type="button" key={choice} aria-pressed={mode === choice} onClick={() => setMode(choice)}>{choice}</button>)}
        </div>
        <small>{assign ? "Creates one task on the Task Board. The bot can start right away."
          : mode === "Shared" ? "Selected bots can read this in your individual chats. This doesn’t assign work." : "Only you can see this to-do."}</small>
        {mode !== "Private" && <div className="my-todo-bots" role={assign ? "radiogroup" : "group"} aria-label={assign ? "Assign to" : "Share with"}>
          {!view.bots.length && <small>No bots are available on this computer.</small>}
          {view.bots.map(bot => <label key={bot.id}>
            <input type={assign ? "radio" : "checkbox"} name="bot" checked={assign ? assignee === bot.id : shared.includes(bot.id)}
              onChange={e => assign ? setAssignee(bot.id) : setShared(e.target.checked ? [...shared, bot.id] : shared.filter(id => id !== bot.id))} />{bot.name}
          </label>)}
        </div>}
      </>}
      {!item?.done && (view.reminders || item?.remindAt) && <label>Remind me
        <select value={remindAt ?? ""} onChange={e => remind(Number(e.target.value) || null)}>
          <option value="">No reminder</option>
          {item?.remindAt && <option value={item.remindAt}>{when(item.remindAt)}</option>}
          {view.reminders && times.map((time, i) => <option key={time} value={time}>{i ? "Tomorrow at 9 AM" : "In an hour"}</option>)}
        </select>
      </label>}
    </fieldset>
  </Sheet>;
}
