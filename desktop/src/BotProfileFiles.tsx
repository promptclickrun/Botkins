import { useEffect, useState } from "react";
import { RotateCw } from "lucide-react";
import type { Bot, BotProfileFileName, BotProfileFiles as Files } from "./types";
import { errorText } from "./SettingsRows";
import { useAsk } from "./Pages";
import { Personalities } from "./Personalities";
import { clearPrompt } from "./shared/personalities";
import { stopCancel } from "./SkillsSettings";
import "./integrations.css";

const api = window.botkins;
/** A save that met a file changed since it was opened (desktop/bot-profile-files.mjs PROFILE_CONFLICT). */
const CONFLICT = /changed since you opened it/i;
/** The tab's short name for each file. */
const TAB: Record<BotProfileFileName, string> = {
  "AGENTS.md": "Agents",
  "USER.md": "User",
  "IDENTITY.md": "Identity",
  "PERSONALITY.md": "Personality",
  "TOOLS.md": "Tools",
  "PROACTIVE_PREFERENCES.md": "Proactive",
};

/** One profile file's editor: its text, Save over the text it was opened with, Revert, Reload. */
export function ProfileFileEditor({ bot, file, rows = 16, help, openLibrary, onDirty }: { bot: Bot; file: BotProfileFileName; rows?: number; help?: string; openLibrary?: (copy?: string) => void; onDirty?: (dirty: boolean) => void }) {
  const dialogs = useAsk();
  const [view, setView] = useState<Files>();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const [conflict, setConflict] = useState(false);
  const held = view?.files.find((f) => f.file === file);
  async function load(keepDraft = false) {
    setError("");
    try {
      const next = await api.botProfile(bot.id);
      setView(next);
      const now = next.files.find((f) => f.file === file);
      if (now?.error) setError(now.error);
      if (!keepDraft) setText(now?.text ?? "");
    } catch (e) {
      setError(errorText(e));
    }
  }
  useEffect(() => {
    setView(undefined);
    setNote("");
    setConflict(false);
    void load();
  }, [bot.id, file]);
  async function save() {
    if (!held) return;
    if (file === "PERSONALITY.md" && !text.trim() && !(await dialogs.ask(clearPrompt(bot.name)))) return;
    setBusy(true);
    setError("");
    setNote("");
    try {
      await api.setBotProfile(bot.id, file, held.text, text);
      setConflict(false);
      await load();
      setNote(file + " saved.");
    } catch (e) {
      const said = errorText(e);
      setConflict(CONFLICT.test(said));
      setError(said);
    } finally {
      setBusy(false);
    }
  }
  const dirty = held !== undefined && text !== held.text;
  useEffect(() => onDirty?.(dirty), [dirty, onDirty]);
  const limit = view?.maxBytes;
  const over = limit !== undefined && new TextEncoder().encode(text).length > limit;
  const id = "bot-profile-" + file.replace(/\W/g, "-").toLowerCase();
  return (
    <div className="set-card" {...stopCancel}>
      {dialogs.node}
      {file === "PERSONALITY.md" && openLibrary && <div className="set-row">
        <span className="set-name">{file}</span>
        <button type="button" className="set-button" disabled={busy || dirty || !held || !!held.error} onClick={() => openLibrary()}>Switch personality</button>
      </div>}
      <div className="set-row stacked">
        <label className="visually-hidden" htmlFor={id}>
          {file}
        </label>
        <textarea
          id={id}
          className="int-mono-area"
          rows={rows}
          spellCheck={false}
          disabled={busy || !held || !!held.error}
          aria-describedby={id + "-help " + id + "-count"}
          placeholder={!held ? "Loading…" : "Nothing here yet."}
          value={text}
          onChange={(e) => {
            setNote("");
            setText(e.target.value);
          }}
        />
      </div>
      <div className="set-actions">
        <span className={"set-wait int-count-note" + (over ? " over" : "")} id={id + "-count"} role={note ? "status" : undefined}>
          {over ? "Update the app on that computer to save a longer file." : note || (dirty ? "Not saved" : "")}
        </span>
        {file === "PERSONALITY.md" && openLibrary && <button type="button" className="set-link" disabled={busy || dirty || !text.trim()} onClick={() => openLibrary(text)}>Save a copy</button>}
        <button type="button" className="set-link int-refresh" disabled={busy || (dirty && !conflict)} onClick={() => void load(conflict).then(() => setConflict(false))}>
          <RotateCw size={12} aria-hidden="true" />
          {conflict ? "Reload, keep my text" : "Reload"}
        </button>
        {dirty && (
          <button type="button" className="set-button" disabled={busy} onClick={() => setText(held?.text ?? "")}>
            Revert
          </button>
        )}
        <button type="button" className="set-button primary" disabled={busy || !dirty || over} onClick={() => void save()}>
          {busy ? "Saving…" : "Save"}
        </button>
      </div>
      <p className="set-foot" id={id + "-help"}>
        {help ?? (held ? bot.name + " reads this with each turn: " + held.purpose + "." : "")}
      </p>
      {error && (
        <p className="set-status error-text" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

/** Bots & capabilities › Profile files: a tab for each file the bot reads with each turn. */
export default function BotProfileFiles({ bot, start = "AGENTS.md", personalities }: { bot: Bot; start?: BotProfileFileName; personalities: boolean }) {
  const [file, setFile] = useState<BotProfileFileName>(start);
  const [library, setLibrary] = useState<{ copy?: string }>();
  const [dirty, setDirty] = useState(false);
  const dialogs = useAsk();
  async function switchTo(next: BotProfileFileName) {
    if (dirty && !(await dialogs.ask({ title: "Discard your changes?", confirm: "Discard", danger: true }))) return;
    setFile(next);
    setDirty(false);
  }
  if (library && personalities) return <Personalities bots={[bot]} quick copy={library.copy} onReturn={() => setLibrary(undefined)} />;
  return (
    <section className="set-group">
      {dialogs.node}
      <div className="int-grouphead">
        <h3>Profile files</h3>
      </div>
      <div className="segmented profile-file-tabs" role="tablist" aria-label="Profile files">
        {(Object.keys(TAB) as BotProfileFileName[]).filter(name => personalities || name !== "PERSONALITY.md").map((name) => (
          <button key={name} type="button" role="tab" aria-selected={file === name} title={name} onClick={() => { if (file !== name) void switchTo(name); }}>
            {TAB[name]}
          </button>
        ))}
      </div>
      <ProfileFileEditor key={file} bot={bot} file={file} onDirty={setDirty} openLibrary={copy => setLibrary({ copy })} />
    </section>
  );
}
