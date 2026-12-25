import { RotateCcw, Sparkles } from "lucide-react";
import { useEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { BotAvatar } from "./Avatar";
import { addGeneratedFace, getFaces } from "./downloadedFaces";
import { AVATAR_CAP, DESCRIPTION_MAX, generateAvatar, IDEAS, loadAvatarBatch, REFINE_CAP, STEPS, type AvatarEntry } from "./shared/generatedAvatar";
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
  const id = avatarSource(remote, hostId);
  if (!id) return;
  const host = remote?.unified ? remote.unifiedHosts?.find(h => h.id === id) : remote?.using;
  return { id, canRefine: id === "local" || !!host?.capabilities?.includes(REFINE_CAP) };
}
export type AvatarHost = NonNullable<ReturnType<typeof avatarHost>>;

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

/** It takes over Bot Studio's panel; the portrait goes to `stage`, where the big bot stands. */
export function GenerateAvatar({ host: { id: hostId, canRefine }, look, name, cancel, saved, stage, escape }: {
  host: AvatarHost;
  look: BotLook;
  /** The current character's name, under it on the stage. */
  name?: string;
  cancel: () => void;
  saved: (entry: AvatarEntry) => void;
  stage?: HTMLElement | null;
  /** Filled with what Escape does here: stop a drawing, else close. */
  escape?: RefObject<(() => void) | null>;
}) {
  const [text, setText] = useState("");
  const [tries, setTries] = useState<Preview[]>([]);
  const [index, setIndex] = useState(0);
  const [phase, setPhase] = useState<"edit" | "drawing" | "refining" | "error" | "result" | "saving">("edit");
  const [unchanged, setUnchanged] = useState(false);
  const [error, setError] = useState("");
  const [step, setStep] = useState(0);
  const current = tries[index];
  const active = useRef<AbortController | null>(null);
  const previews = useRef(new Set<Preview>());
  const saving = phase === "saving";
  const refining = phase === "refining";
  const working = phase === "drawing" || refining;
  const result = phase === "result" || saving;
  useEffect(() => {
    const held = previews.current;
    return () => {
      active.current?.abort();
      for (const preview of held) preview.discard();
      held.clear();
    };
  }, []);

  function stopOrClose() {
    if (saving) return;
    if (!working || !current) return cancel();
    active.current?.abort();
    active.current = null;
    setPhase("result");
  }
  useEffect(() => {
    if (!escape) return;
    escape.current = stopOrClose;
    return () => {
      escape.current = null;
    };
  });
  async function generate(refine = false) {
    if (active.current || (refine ? !canRefine || !current : !text.trim())) return;
    const request = new AbortController();
    active.current = request;
    setStep(0);
    setPhase(refine ? "refining" : "drawing");
    setUnchanged(false);
    setError("");
    try {
      const next = await generateAvatar(window.botkins, { hostId }, refine ? { refine: current.token } : text, request.signal, setStep);
      if (request.signal.aborted) return next.discard();
      if (refine && next.id === current.id) {
        next.discard();
        setUnchanged(true);
        setPhase("result");
        return;
      }
      const image = new Image();
      image.src = next.preview;
      try { await image.decode(); } catch (error) { next.discard(); throw error; }
      if (request.signal.aborted) return next.discard();
      previews.current.add(next);
      setIndex(tries.length);
      setTries(prev => [...prev, next]);
      setPhase("result");
    } catch (e) {
      if (!request.signal.aborted) {
        setError(e instanceof Error ? e.message : "The drawing didn't pass the format check. Try a simpler description.");
        setPhase(current ? "result" : "error");
      }
    } finally {
      if (active.current === request) active.current = null;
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

  const portrait = (
    <div className="avatar-portrait" aria-live="polite">
      {working && !refining ? <><div className="avatar-placeholder" /><strong>Drawing…</strong></>
        : result || refining ? <><img src={current.preview} alt={current.name} /><strong>{current.name} <small>New</small></strong></>
        : <><BotAvatar look={look} size={320} animated={false} /><strong>{name}</strong><span>Current look</span></>}
    </div>
  );
  return (
    <>
      {stage ? createPortal(portrait, stage) : portrait}
      <form className="avatar-panel" aria-label="Generate avatar" onSubmit={e => { e.preventDefault(); void (result ? save() : generate()); }}>
        <footer className="avatar-foot">
          <button type="button" className="set-button" disabled={saving} onClick={stopOrClose}>{working && current ? "Stop" : "Cancel"}</button>
          {result && <button type="button" className="set-button" disabled={!text.trim() || saving} onClick={() => void generate()}><RotateCcw size={16} />Try again</button>}
          <button type="submit" className="set-button primary" disabled={working || saving || (!result && !text.trim())}>
            {saving ? "Saving…" : result ? "Use this" : refining ? "Refining…" : working ? "Generating…" : phase === "error" ? "Try again" : "Generate"}
          </button>
        </footer>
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
            <strong>{refining && !step ? "Refining the drawing" : STEPS[step]}</strong><span>{step + 1} of 3</span>
            <div>{STEPS.map((label, i) => <i className={i <= step ? "done" : ""} key={label} />)}</div>
          </div>}
          {error && <div role="alert">{phase === "error" && <strong>Couldn't draw that one. </strong>}{error}</div>}
          {result && (tries.length > 1 || canRefine) && <div className="avatar-history">
            {tries.length > 1 && tries.map((made, i) => (
              <button type="button" key={made.token} disabled={saving} aria-pressed={i === index} aria-label={`Try ${i + 1} of ${tries.length}, ${made.name}`} onClick={() => { setUnchanged(false); setError(""); setIndex(i); }}>
                <img src={made.preview} alt="" />
              </button>
            ))}
            {canRefine && <button type="button" className="set-button" disabled={saving} onClick={() => void generate(true)}><Sparkles size={16} />Refine</button>}
          </div>}
          {!working && !error && <p role="status">{unchanged ? "The model kept this drawing as it is." : result ? "A face you use comes first under Character, here and on paired phones." : "Describe one character. Botkins adds the eyes and expressions."}</p>}
        </div>
      </form>
    </>
  );
}
