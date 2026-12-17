import { ChevronLeft, ChevronRight, RotateCcw, Sparkles } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { BotAvatar } from "./Avatar";
import { addGeneratedFace, getFaces } from "./downloadedFaces";
import { AVATAR_CAP, DESCRIPTION_MAX, generateAvatar, IDEAS, loadAvatarBatch, STEPS, type AvatarEntry } from "./shared/generatedAvatar";
import type { BotLook, State } from "./types";
import "./generate-avatar.css";

type Preview = Awaited<ReturnType<typeof generateAvatar>>;

// null means the owning computer isn't ready. undefined is a live, catalog-only computer.
export function avatarSource(remote: State["remote"], hostId?: string) {
  if (!window.botkins["avatars.generate"]) return;
  if (remote?.unified && (!hostId || hostId === "local")) return "local";
  const host = remote?.unified ? remote.unifiedHosts?.find(h => h.id === hostId) : remote?.using;
  if (!remote?.unified && !host) return "local";
  if (host?.state !== "online" || !host.capabilities) return null;
  if (!host.member && host.capabilities.includes(AVATAR_CAP)) return host.id;
}

export function avatarHost(remote: State["remote"], hostId?: string) {
  return avatarSource(remote, hostId) ?? undefined;
}

export async function loadGeneratedAvatar(hostId: string, id: string) {
  if (getFaces().get(id)?.generated) return true;
  const drawing = await window.botkins["avatars.read"]({ id, format: "drawing", hostId });
  if (!drawing) return false;
  const face = await window.botkins.renderGeneratedFace(id, drawing);
  addGeneratedFace(face);
  return true;
}

export function useSavedAvatars(hostId?: string) {
  const [rows, setRows] = useState<AvatarEntry[]>([]);
  const [error, setError] = useState("");
  function add(entry: AvatarEntry) {
    setRows(prev => prev.some(e => e.id === entry.id) ? prev : [...prev, entry]);
  }
  useEffect(() => {
    if (!hostId) return;
    let live = true;
    async function load(hostId: string) {
      const entries = await window.botkins["avatars.list"]({ hostId });
      const failure = await loadAvatarBatch(entries, () => live, async entry => {
        if (await loadGeneratedAvatar(hostId, entry.id) && live) add(entry);
      });
      if (live && failure) setError(failure.message);
    }
    void load(hostId).catch(e => { if (live) setError(e.message); });
    return () => { live = false; };
  }, [hostId]);
  return { rows, error, add };
}

export function GenerateAvatar({ hostId, look, cancel, saved }: {
  hostId: string;
  look: BotLook;
  cancel: () => void;
  saved: (entry: AvatarEntry) => void;
}) {
  const [text, setText] = useState("");
  const [tries, setTries] = useState<Preview[]>([]);
  const [index, setIndex] = useState(0);
  const [phase, setPhase] = useState<"edit" | "drawing" | "error" | "result" | "saving">("edit");
  const [error, setError] = useState("");
  const [step, setStep] = useState(0);
  const current = tries[index];
  const active = useRef<AbortController | null>(null);
  const previews = useRef(new Set<Preview>());
  const panel = useRef<HTMLDialogElement>(null);
  const saving = phase === "saving";
  const working = phase === "drawing";
  const result = phase === "result" || saving;
  useEffect(() => {
    const node = panel.current;
    const held = previews.current;
    node?.showModal();
    return () => {
      active.current?.abort();
      for (const preview of held) preview.discard();
      held.clear();
      node?.close();
    };
  }, []);

  async function generate() {
    if (!text.trim() || active.current) return;
    const request = new AbortController();
    active.current = request;
    setStep(0);
    setPhase("drawing");
    setError("");
    try {
      const next = await generateAvatar(window.botkins, { hostId }, text, request.signal, setStep);
      if (request.signal.aborted) return next.discard();
      previews.current.add(next);
      const image = new Image();
      image.src = next.preview;
      await image.decode();
      if (request.signal.aborted) return;
      setIndex(tries.length);
      setTries(prev => [...prev, next]);
      setPhase("result");
    } catch (e) {
      if (!request.signal.aborted) {
        setError(e instanceof Error ? e.message : "The drawing didn't pass the format check. Try a simpler description.");
        setPhase("error");
      }
    } finally {
      active.current = null;
    }
  }
  async function save() {
    if (!current || active.current) return;
    const request = new AbortController();
    active.current = request;
    setError("");
    setPhase("saving");
    try {
      const entry = await window.botkins["avatars.save"]({ hostId, token: current.token });
      if (entry.id !== current.id || !await loadGeneratedAvatar(hostId, entry.id)) throw Error("Could not load the saved avatar.");
      if (!request.signal.aborted) saved(entry);
    } catch (e) {
      if (!request.signal.aborted) {
        setError(e instanceof Error ? e.message : "Could not save this avatar.");
        setPhase("result");
      }
    } finally {
      active.current = null;
    }
  }

  return (
    <dialog ref={panel} aria-label="Generate avatar" className="avatar-dialog" onCancel={e => {
      e.stopPropagation();
      e.preventDefault();
      if (!saving) cancel();
    }} onClick={e => { if (e.target === e.currentTarget && !saving) cancel(); }}>
      <div className="avatar-portrait" aria-live="polite">
        {working ? <div className="avatar-placeholder"><Sparkles size={32} /></div>
          : result ? <><img src={current.preview} alt={current.name} /><strong>{current.name} <small>New</small></strong></>
          : <BotAvatar look={look} size={120} animated={false} />}
      </div>
      <form className="avatar-panel" onSubmit={e => { e.preventDefault(); void (result ? save() : generate()); }}>
        <div className="avatar-drawing-body">
          <h3>Generate avatar</h3>
          <label className="avatar-description">
            <span>Description <small>{text.length} / {DESCRIPTION_MAX}</small></span>
            <textarea autoFocus aria-label="Description" maxLength={DESCRIPTION_MAX} value={text} disabled={working || saving}
              onChange={e => setText(e.target.value)} placeholder="Describe a character, its colors and a detail you like." rows={2} />
          </label>
          {phase === "edit" && <div className="avatar-ideas">{IDEAS.map(({ name, text }) => (
            <button type="button" key={name} onClick={() => setText(text)}>{name}</button>
          ))}</div>}
          {working && <div className="avatar-progress" role="status">
            <strong>{STEPS[step]}</strong><span>{step + 1} of 3</span>
            <div>{STEPS.map((label, i) => <i className={i <= step ? "done" : ""} key={label} />)}</div>
          </div>}
          {error && <div role="alert">{phase === "error" && <strong>Couldn't draw that one. </strong>}{error}</div>}
          {!working && !!tries.length && <div className="avatar-history">
            {result && <button type="button" className="set-button" disabled={!text.trim() || saving} onClick={() => void generate()}><RotateCcw size={16} />Try again</button>}
            {phase === "error" && <button type="button" className="set-button" onClick={() => { setPhase("result"); setError(""); }}>Previous result</button>}
            {tries.length > 1 && result && <>
              <button type="button" disabled={!index || saving} aria-label="Previous avatar" onClick={() => setIndex(index - 1)}><ChevronLeft size={18} /></button>
              <span>{index + 1} of {tries.length}</span>
              <button type="button" disabled={index === tries.length - 1 || saving} aria-label="Next avatar" onClick={() => setIndex(index + 1)}><ChevronRight size={18} /></button>
            </>}
          </div>}
          {!working && !error && <p>{result ? "Saved faces appear under Yours and on phones paired with this computer." : "Your default model draws the character. Botkins adds the eyes and expressions."}</p>}
        </div>
        <footer className="studio-foot">
          <button type="button" disabled={saving} onClick={cancel}>Cancel</button>
          <button type="submit" className="set-button primary" disabled={working || saving || (!result && !text.trim())}>
            {saving ? "Saving…" : result ? "Save" : working ? "Generating…" : phase === "error" ? "Try again" : "Generate"}
          </button>
        </footer>
      </form>
    </dialog>
  );
}
