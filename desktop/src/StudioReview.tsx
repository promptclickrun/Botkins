import { useEffect, useRef, useState } from "react";
import A2uiSurfaceView from "./A2uiSurface";
import { errorText } from "./SettingsRows";
import { needsUpdate, UpdateHost } from "./UpdateHost";
import { memberTeam } from "./teamAccess";
import { parseScopedBotId } from "./botRowOrder";
import { designMessage, studioFile, type StudioInput } from "./recipeStudio";
import type { State, MarketRecipeDraftPreview as Review, MarketRecipeDraftInstallOptions as Options } from "./types";

type StudioApi = {
  onOpenRecipe?(listener: () => void): () => void;
  takeOpenRecipe?(): Promise<StudioInput | null>;
  previewStudioFile?(raw: string): Promise<StudioInput>;
  "market.recipeDraftPreview"?(raw: string, expectedHost: string): Promise<Review>;
  "market.recipeDraftInstall"?(token: string, options: Options, expectedHost: string): Promise<{ id: string }>;
  "market.recipeDraftExport"?(id: string): Promise<unknown>;
};
export const studioApi = window.botkins as StudioApi;
function previewFile(raw: string) {
  if (!studioApi.previewStudioFile) throw new Error("Update Botkins to import recipes.");
  return studioApi.previewStudioFile(raw);
}
type Props = { state: State; compose?: (botId: string, message: string) => Promise<void> };
type Request = { read: () => Promise<StudioInput> };

export default function RecipeStudio(props: Props) {
  const [request, setRequest] = useState<Request>();
  useEffect(() => {
    // Never swap the contents under a pending confirmation.
    const show = (read: Request["read"]) => setRequest(previous => previous ?? { read });
    const take = () => studioApi.takeOpenRecipe?.().then(input => {
      if (input) show(async () => input);
    }).catch(error => show(async () => { throw error; }));
    const files = (event: Event) => {
      event.preventDefault();
      const selection = (event as CustomEvent<File[]>).detail;
      show(async () => previewFile(await studioFile(selection)));
    };
    window.addEventListener("studio-files", files);
    const off = studioApi.onOpenRecipe?.(take);
    void take();
    return () => { off?.(); window.removeEventListener("studio-files", files); };
  }, []);
  const remote = props.state.remote;
  return request ? <ReviewDialog key={`${remote?.using?.id}:${remote?.settingsHost}`} {...props} {...request} close={() => setRequest(undefined)} /> : null;
}

function ReviewDialog({ state, compose, read, close }: Props & Request & { close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const target = state.remote?.using?.id ?? (state.remote?.unified ? state.remote.settingsHost ?? 'local' : 'local');
  const remote = state.remote?.using ?? state.remote?.unifiedHosts?.find(h => h.id === target && !h.local);
  const available = state.remote?.unified ? state.bots.filter(b => (parseScopedBotId(b.id)?.hostId ?? 'local') === target) : state.bots;
  const offline = target !== 'local' && remote?.state !== 'online';
  const member = !!remote?.member || !!memberTeam(state);
  const host = remote?.name || (target === 'local' ? 'this computer' : 'the selected computer');
  const [input, setInput] = useState<StudioInput>();
  const [review, setReview] = useState<Review>();
  const [source, setSource] = useState("");
  const [workflowId, setWorkflowId] = useState("");
  const supported = !remote || remote.capabilities?.includes("a2ui-recipe-workflows-v1");
  const choices = supported && !member ? review?.workflowChoices : undefined;
  const button = choices?.events.find(b => b.source === source);
  const [usage, setUsage] = useState("");
  const [bots, setBots] = useState<string[]>([]);
  const [all, setAll] = useState(false);
  const [bot, setBot] = useState("");
  const [message, setMessage] = useState("");
  const [replace, setReplace] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [installed, setInstalled] = useState("");

  useEffect(() => {
    dialog.current?.showModal();
    let live = true;
    if (member) setError("Only the owner can open Studio drafts.");
    else void read().then(source => {
      if (!live) return;
      setInput(source);
      if (source.prompt) setMessage(designMessage(source.prompt, source.raw));
    }).catch(e => { if (live) setError(errorText(e)); });
    return () => { live = false; };
  }, [read, member]);

  const design = !!input?.prompt;
  const outdated = !offline && !design && remote && !remote.capabilities?.includes("a2ui-recipe-drafts-v1");
  const conflict = !!review?.existingSha256;
  const known = (id: string) => available.some(b => b.id === id);
  const ready = design ? compose && known(bot) && message.trim() : !review ||
    ((!source || (button && workflowId)) && (!conflict || replace) && (all || (bots.length > 0 && bots.every(known))));

  async function proceed() {
    if (!input || !ready || busy || member || outdated || offline) return;
    setBusy(true);
    setError("");
    try {
      if (design) {
        if (!compose) return;
        await compose(bot, message);
        close();
        return;
      }
      const preview = studioApi["market.recipeDraftPreview"];
      const install = studioApi["market.recipeDraftInstall"];
      if (!preview || !install) throw new Error("Update Botkins to import recipes.");
      if (!review) {
        const result = await preview(input.raw, target);
        const raw = JSON.stringify(result.envelope);
        setInput(await previewFile(raw));
        if (result.existingPreferences) {
          const { usage, botIds } = result.existingPreferences;
          setAll(!botIds.length);
          setBots(botIds.filter(known));
          setUsage(usage ?? "");
        }
        setReview(result);
        return;
      }
      const result = await install(review.reviewToken, {
        ...(button && workflowId && { workflow: { ...button, workflowId } }),
        ...(!all && { botIds: bots }),
        ...(usage.trim() && { usage: usage.trim() }),
        ...(review.existingSha256 && { ifMatch: review.existingSha256 }),
      }, target);
      setInstalled(result.id);
      window.dispatchEvent(new Event("studio-installed"));
    } catch (e) {
      setError(errorText(e));
      // A stale review must never silently authorize a different replacement.
      setReview(undefined);
      setSource("");
      setWorkflowId("");
      setReplace(false);
    } finally { setBusy(false); }
  }

  return <dialog ref={dialog} className="task-dialog studio-review" aria-labelledby="studio-heading"
    onCancel={e => { e.preventDefault(); if (!busy) close(); }}>
    <h2 id="studio-heading">{installed ? "Recipe installed" : design ? "Review design request" : "Import recipe"}</h2>
    <div className="studio-review-body">
    {member ? null : installed ? <p role="status">{installed} is ready on {host}.</p> : offline ? <p role="status">Waiting for {host} to connect. Nothing will be installed locally.</p> : input ? <>
      <div><strong>{input.title}</strong><div className="muted">{input.id} · Sample data only. Actions stay in this preview.</div></div>
      <div className="market-recipe-preview-stage">
        <A2uiSurfaceView chatId="preview" surface={input.surface} preview />
      </div>
      {design ? <>
        <label>Message to review<textarea rows={7} value={message} disabled={busy} onChange={e => setMessage(e.target.value)} /></label>
        <label>New chat on {host}<select value={bot} disabled={busy} onChange={e => setBot(e.target.value)}>
          <option value="">Choose a bot</option>
          {available.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}
        </select></label>
        <div className="muted">{compose ? "Check the request and recipe before sending. The message will open as an unsent draft." : "You cannot create a chat here."}</div>
      </> : <>
        <details><summary>Recipe JSON</summary><pre>{input.raw}</pre></details>
        {outdated ? <UpdateHost name={host} hostId={remote.id} what="import recipes" /> : !review ? <div className="muted">Check this recipe on {host} before choosing which bots can use it.</div> : <>
          <label>When to use this card (optional)<textarea rows={2} maxLength={2000} placeholder="For example, when I ask about deliveries" value={usage} disabled={busy} onChange={e => setUsage(e.target.value)} /></label>
          <fieldset disabled={busy}><legend>Available on {host}</legend>
            <label><input type="checkbox" checked={all} onChange={e => setAll(e.target.checked)} />All permitted bots</label>
            {!all && available.map(b => <label key={b.id}><input type="checkbox" checked={bots.includes(b.id)} onChange={e => setBots(e.target.checked ? [...bots, b.id] : bots.filter(id => id !== b.id))} />{b.name}</label>)}
          </fieldset>
          {remote && !supported ? <UpdateHost name={host} hostId={remote.id} what="link a workflow" /> : choices && (
            <fieldset disabled={busy}><legend>Link a workflow (optional)</legend>
              {choices.workflows.length ? <>
                <label>Button event<select value={source} onChange={e => { setSource(e.target.value); setWorkflowId(""); }}>
                  <option value="">No workflow</option>
                  {choices.events.map(b => <option key={b.source} value={b.source}>{b.event} · {b.source}</option>)}
                </select></label>
                {button && <label>Manual workflow<select value={workflowId} onChange={e => setWorkflowId(e.target.value)}>
                  <option value="">Choose a workflow</option>
                  {choices.workflows.map(w => <option key={w.id} value={w.id}>{w.name} · {w.id}</option>)}
                </select></label>}
                <div className="muted">Only this version can ask. You confirm each run. No card data is sent to the workflow.</div>
              </> : <div className="muted">Enable a manual workflow with no required inputs on {host} to link a button.</div>}
            </fieldset>
          )}
          {conflict && <label><input type="checkbox" checked={replace} disabled={busy} onChange={e => setReplace(e.target.checked)} />Replace {input.id}, its bot settings and any previous workflow link</label>}
        </>}
      </>}
    </> : !error && <p role="status">Checking recipe…</p>}
    {error && (remote && needsUpdate(error) ? <UpdateHost name={host} hostId={remote.id} what="import recipes" /> : <div role="alert">{error}</div>)}
    </div>
    <div className="market-recipe-detail-actions">
      <button className="btn" disabled={busy} onClick={close}>{installed || (!input && error) ? "Close" : "Cancel"}</button>
      {input && !offline && !member && !installed && !outdated && <button className="btn primary" disabled={busy || !ready} onClick={() => void proceed()}>
        {busy ? "Working…" : design ? "Open draft" : !review ? "Check on host" : conflict ? "Replace recipe" : "Install recipe"}
      </button>}
    </div>
  </dialog>;
}
