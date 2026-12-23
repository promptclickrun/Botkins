import { useEffect, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronRight, Plus, Store } from "lucide-react";
import { useAsk } from "./Pages";
import { assignmentPrompt, clearPrompt, currentPersonality, personalityCredit, personalityPanel, removePrompt, type PersonalityDraft } from "./shared/personalities";
import type { Bot, PersonalityAction } from "./types";
import "./personalities.css";

type Props = { bots: Bot[]; market?: boolean; refreshed?: number; quick?: boolean; onReturn?: () => void; copy?: string };

export function Personalities({ bots, market = false, refreshed, quick, onReturn, copy }: Props) {
  const [chosen, setChosen] = useState(bots[0]?.id);
  const [browse, setBrowse] = useState(market);
  const bot = chosen ? bots.find(b => b.id === chosen) : bots[0];
  const [editing, setEditing] = useState(copy !== undefined);
  const [initialCopy, setInitialCopy] = useState(copy);
  const [saving, setSaving] = useState(false);
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  return <section className="set-group personalities">
    <div className="personality-toolbar">
      {quick ? <button type="button" className="set-link" disabled={editing || saving} onClick={onReturn}>Profile files</button>
        : bots.length > 0 && <label>Bot <select disabled={editing || saving} value={bot?.id ?? ""} onChange={e => setChosen(e.target.value)}>
          {!bot && <option disabled value="">Choose a bot</option>}
          {bots.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}
        </select></label>}
      {/* What the bot uses now, drawn by the list below, which loads it. */}
      <span className="personality-current" ref={setSlot} />
      <button type="button" className="set-link" disabled={editing || saving} onClick={() => { setInitialCopy(undefined); setBrowse(!browse); }}>
        {!browse && <Store size={15} />} {browse ? "Your library" : "Browse Marketplace"}
      </button>
    </div>
    {!bot && chosen ? <p className="set-foot">That bot is no longer available. Choose another bot.</p> :
      <PersonalityList key={JSON.stringify([bot?.id, browse])} bot={bot} market={browse} quick={quick} copy={initialCopy} slot={slot} refreshed={refreshed} onEditing={setEditing} onSaving={setSaving} />}
  </section>;
}

function PersonalityList({ bot, market, quick, copy, slot, refreshed, onEditing, onSaving }: Omit<Props, "bots"> & {
  bot?: Bot; slot: HTMLElement | null; onEditing: (value: boolean) => void; onSaving: (value: boolean) => void;
}) {
  const dialogs = useAsk();
  const [panel] = useState(() => personalityPanel(window.botkins, bot?.id ?? null, !!market));
  const { library, listings, selected, preview, saving, loading, error, notice, warning } = useSyncExternalStore(panel.subscribe, panel.snapshot);
  const [draft, setDraft] = useState<PersonalityDraft | undefined>(copy !== undefined && !market ? { name: "", text: copy } : undefined);
  useEffect(() => { void panel.load(); }, [panel, refreshed]);
  useEffect(() => { onSaving(!!saving); return () => onSaving(false); }, [saving, onSaving]);
  const editing = !!draft;
  useEffect(() => { onEditing(editing); return () => onEditing(false); }, [editing, onEditing]);
  const items = market ? listings : library?.items;
  const saved = market ? undefined : library?.items.find(p => p.id === selected);
  const item = preview ?? saved;
  const source = preview ?? saved?.source;
  async function change(action: PersonalityAction, message: string, prompt?: Parameters<typeof dialogs.ask>[0]) {
    if (prompt && !(await dialogs.ask(prompt))) return;
    if (await panel.change(action, message)) setDraft(undefined);
  }
  const useForBot = () => {
    if (!bot || !item) return;
    const prompt = assignmentPrompt(item.name, bot.name, !!preview);
    const message = `${bot.name} will use ${item.name} on the next reply.`;
    if (preview) void change({ op: "install", token: preview.token, previous: preview.current }, message, prompt);
    else if (saved && library) void change({ op: "assign", id: saved.id, revision: saved.revision, previous: library.current }, message, prompt);
  };
  return <>
    {dialogs.node}
    {bot && !market && library && slot && createPortal(<>
      <span>Using {currentPersonality(library)}</span>
      {library.current && !draft && <button type="button" className="set-button" disabled={saving} onClick={() => void change({ op: "clear", previous: library.current }, "Personality cleared.", clearPrompt(bot.name))}>Clear…</button>}
    </>, slot)}
    {error && <p role="alert" className="set-status error-text">{error} <button type="button" className="set-link" onClick={() => void panel.load()}>Reload</button></p>}
    {warning && <p role="alert" className="set-foot">{warning}</p>}
    {notice && !draft && <p role="status" className="set-status">{notice}</p>}
    {draft ? <div className="set-card">
      <div className="set-row stacked">
        <label className="set-label">Name<input value={draft.name} disabled={saving} onChange={e => setDraft({ ...draft, name: e.target.value })} /></label>
        <label className="set-label">Personality<textarea rows={12} value={draft.text} disabled={saving} onChange={e => setDraft({ ...draft, text: e.target.value })} /></label>
        <small>Saving changes your library only. Assign this copy when you want a bot to use it.</small>
      </div>
      <div className="set-actions">
        <button type="button" className="set-button" disabled={saving} onClick={() => setDraft(undefined)}>Cancel</button>
        <button type="button" className="set-button primary" disabled={saving || loading || !draft.name.trim() || !draft.text.trim()} onClick={() => void change({ op: "save", ...draft }, "Saved to your library.")}>Save personality</button>
      </div>
    </div> : <div className={quick || (!item && !loading) ? "personality-quick" : "personality-split"}>
      <div className="set-card personality-list">
        {!market && <button type="button" className="set-row set-row-link" disabled={saving} onClick={() => setDraft({ name: "", text: "" })}><Plus size={16} /><span className="set-label"><span>New personality</span></span></button>}
        {items?.map(p => <button type="button" className="set-row set-row-link" key={p.id} disabled={saving} aria-pressed={selected === p.id} onClick={() => void panel.select(p.id)}>
          <span className="set-label"><span>{p.name}</span>{"summary" in p && <small>{p.summary}</small>}</span>
          {library?.activeId === p.id && !market ? <Check aria-label="In use" size={16} /> : <ChevronRight size={16} />}
        </button>)}
        {market && !items?.length && !loading && !error && <p className="set-foot">No personalities in this catalog.</p>}
      </div>
      {loading ? <p className="set-foot" role="status">Loading…</p> : item ? <div className="set-card">
        <div className="set-row stacked">
          <strong>{item.name}</strong>
          {source && <small>{personalityCredit(source)}</small>}
          {source?.example && <p className="personality-example">{source.example}</p>}
          <div className="personality-text" tabIndex={0} aria-label="Full personality text">{item.text}</div>
        </div>
        <div className="set-actions">
          {saved && <>
            <button type="button" className="set-button" disabled={saving} onClick={() => setDraft({ id: saved.id, revision: saved.revision, name: saved.name, text: saved.text })}>Edit</button>
            <button type="button" className="set-button danger" disabled={saving} onClick={() => void change({ op: "remove", id: saved.id, revision: saved.revision }, "Removed from your library.", removePrompt(saved.name))}>Remove</button>
          </>}
          {preview && <button type="button" className="set-button" disabled={saving} onClick={() => void change({ op: "install", token: preview.token }, "Saved to your library.")}>Save to library</button>}
          {bot && <button type="button" className="set-button primary" disabled={saving || (!!saved && saved.id === library?.activeId)} onClick={useForBot}>
            {preview ? "Install for " : saved?.id === library?.activeId ? "In use by " : "Use for "}{bot.name}
          </button>}
        </div>
      </div> : market && !!items?.length && <p className="set-foot">Choose a personality to review the full text before installing.</p>}
    </div>}
  </>;
}
