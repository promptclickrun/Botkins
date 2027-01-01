import { useEffect, useRef, useState } from "react";
import { asrId, checked, languageName, languages } from "./shared/tinyAsr";
import { localChoice } from "./tinyAsr";

export function TinySettings() {
  const [selected, select] = useState(() => localChoice("tiny"));
  const [lang, language] = useState(selected === "zh" ? "zh-Hans" : selected || "en");
  const [job, setJob] = useState("");
  const [ready, installed] = useState("");
  const [note, show] = useState("");
  const current = useRef(0);
  const bridge = window.tinyAsr;
  function cancel() {
    if (current.current) void bridge?.({ op: "abort", id: current.current }).catch(() => {});
    current.current = 0;
    setJob(""); show("");
  }
  function choose(value: string) {
    localStorage.setItem("botkins.voice.tiny", value);
    select(value);
    window.dispatchEvent(new Event("voice-preference"));
  }
  async function run(op: "check" | "install" | "remove", pack = lang) {
    if (!bridge || current.current) return;
    if (op === "remove" && !window.confirm("Remove the TinyASR pack from this computer?")) return;
    const id = current.current = asrId();
    setJob(op);
    show(op === "install" ? "Downloading and verifying…" : "");
    try {
      const result = await checked(bridge, { op, lang: pack, id });
      if (id !== current.current) return;
      if (op === "install") show("Verified. Save to use this language.");
      installed(op === "install" || result.installed ? pack : "");
      if (op === "remove") { choose(""); show("Pack removed."); }
    } catch {
      if (id === current.current) show("Check your connection and retry. Remove a different pack before switching languages.");
    } finally {
      if (id === current.current) { current.current = 0; setJob(""); }
    }
  }
  useEffect(() => () => cancel(), []);
  if (!bridge) return null;
  return <details className="set-more" onToggle={event => {
    if (event.currentTarget.open) void run("check");
    else cancel();
  }}>
    <summary>Speech to text · TinyASR <small>{selected ? languageName(selected) : "Off"}</small></summary>
    <div className="set-more-body">
      <small>Dictation and Talk on this computer. Audio stays here. One language pack at a time, up to 42 MB.</small>
      <label>Language<select value={lang} disabled={!!job} onChange={e => {
        language(e.target.value); installed(""); void run("check", e.target.value);
      }}>{languages.map(id => <option key={id} value={id}>{languageName(id)}</option>)}</select></label>
      {job ? <button type="button" onClick={cancel}>Cancel</button> : <>
        {ready === lang ? <button type="button" onClick={() => { choose(lang); show("Ready for offline dictation."); }}>Save</button>
          : <button type="button" onClick={() => void run("install")}>Download</button>}
        {selected && <button type="button" onClick={() => choose("")}>Turn off</button>}
        <button type="button" onClick={() => void run("remove")}>Remove pack</button>
      </>}
      <small role="status">{job === "check" ? "Checking…" : note}</small>
    </div>
  </details>;
}
