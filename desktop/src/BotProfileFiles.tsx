import { useEffect, useState } from "react";
import { RotateCw } from "lucide-react";
import type { Bot, BotProfileFileName, BotProfileFiles as Files } from "./types";
import { errorText } from "./SettingsRows";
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
  "TOOLS.md": "Tools",
  "PROACTIVE_PREFERENCES.md": "Proactive",
};

/** One profile file's editor: its text, Save over the text it was opened with, Revert, Reload. */
export function ProfileFileEditor({ bot, file, rows = 16, help }: { bot: Bot; file: BotProfileFileName; rows?: number; help?: string }) {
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
  const limit = view?.maxBytes ?? 65536;
  const size = new TextEncoder().encode(text).length;
  const over = size > limit;
  const id = "bot-profile-" + file.replace(/\W/g, "-").toLowerCase();
  return (
    <div className="set-card" {...stopCancel}>
      <div className="set-row stacked">
        <label className="visually-hidden" htmlFor={id}>
          {file}
        </label>
        <textarea
          id={id}
          className="int-mono-area"
          rows={rows}
          spellCheck={false}
          disabled={!held || !!held.error}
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
          {note || Math.ceil(size / 1024) + " of " + Math.round(limit / 1024) + " KB" + (dirty ? " · Not saved" : "")}
        </span>
        <button type="button" className="set-link int-refresh" disabled={busy || !view} onClick={() => void load(conflict).then(() => setConflict(false))}>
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
export default function BotProfileFiles({ bot, start = "AGENTS.md" }: { bot: Bot; start?: BotProfileFileName }) {
  const [file, setFile] = useState<BotProfileFileName>(start);
  return (
    <section className="set-group">
      <div className="int-grouphead">
        <h3>Profile files</h3>
      </div>
      <div className="segmented" role="tablist" aria-label="Profile files">
        {(Object.keys(TAB) as BotProfileFileName[]).map((name) => (
          <button key={name} type="button" role="tab" aria-selected={file === name} title={name} onClick={() => setFile(name)}>
            {TAB[name]}
          </button>
        ))}
      </div>
      <ProfileFileEditor bot={bot} file={file} />
    </section>
  );
}
