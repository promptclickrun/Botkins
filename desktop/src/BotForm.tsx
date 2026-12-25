import { type ReactNode, type Ref, useEffect, useEffectEvent, useImperativeHandle, useRef, useState } from "react";
import { ArrowLeft, Bot as BotIcon, ChevronRight, Download, Ellipsis, Expand, Laptop, Layers, LayoutTemplate, Package, Pencil, Plus, Shuffle, Trash2, Upload } from "lucide-react";
import { Button } from "glisse";
import { BotStudio, StudioLeft } from "./BotStudio";
import type { Draft } from "./shared/botStudio";
import { avatarHost } from "./GenerateAvatar";
import { getFaces } from "./downloadedFaces";
import { BotAvatar } from "./Avatar";
import { freshLook, HEADS, keptLook, lookFor, randomLook, sameLook } from "./botkins";
import type { BotLook, BotTemplate, ImportableAgent, MarketAgentTemplate, State } from "./types";
import { supportsTemplateBundles, TemplateBundle } from "./TemplateBundle";
import { readAgentTemplate, supportsAgentTemplates } from "./MarketAgents";
import { useMarketAgents } from "./marketCache";
import { errorText, Sheet } from "./SettingsRows";
import LoadingGrid from "./LoadingGrid";
import Skeleton from "./Skeleton";
import { type Starter, STARTERS } from "../desktop/starters.mjs";
import { suggestedNamesForStarter, templateContentsLabel } from "./shared/starterPrompts";
import { allowed } from "./shared/teamRoles";
import "./agents.css";
import "./settings.css";
import "./botpage.css";

type Start = Starter | MarketAgentTemplate | BotTemplate | ImportableAgent;
type Picker = "Start from" | "Templates" | "Import";
const INSTRUCTIONS_MAX = 30_000;

export default function BotForm({
  created, fail, cancel, closeRef, saved = [], agents, taken, remote, members, creationAllowed = true, start, firstRun, beforeCreate,
}: {
  created: (id: string, after?: { setUp: boolean }) => void;
  fail: (e: unknown) => void;
  cancel?: () => void;
  closeRef?: Ref<() => void>;
  saved?: BotTemplate[];
  agents?: ImportableAgent[];
  taken?: (BotLook | undefined)[];
  remote?: State["remote"];
  members?: State["inboxMembers"];
  creationAllowed?: boolean;
  start?: MarketAgentTemplate;
  /** Onboarding's starter shortcuts edit the same draft as Start from. */
  firstRun?: (source: Start | undefined, pick: (starter?: Starter) => void) => ReactNode;
  /** Onboarding's last step before the bot is made (src/LearningSetup.tsx); false stops here with nothing made. */
  beforeCreate?: () => Promise<boolean>;
}) {
  function formLook(given?: BotLook) {
    const look = keptLook(given);
    if (!look) return freshLook(taken);
    return HEADS.some((head) => head.id === look.head) ? look : { ...look, head: freshLook(taken).head };
  }
  const [source, setSource] = useState<Start | undefined>(start);
  const agent = source && "key" in source ? source : undefined;
  const market = source && "marketplace" in source ? source : undefined;
  const chosen = source && "source" in source ? source : undefined;
  const starter = STARTERS.find(s => s === source);
  const [initialLook, setInitialLook] = useState(() => formLook(start?.look));
  const [look, setLook] = useState(initialLook);
  const [name, setName] = useState(start?.name ?? "");
  const [role, setRole] = useState(start?.role ?? "");
  const [summary, setSummary] = useState(start?.summary ?? "");
  const [instructions, setInstructions] = useState(start?.instructions ?? "");
  const onlineUnifiedHosts = remote?.unified ? (remote.unifiedHosts ?? []).filter(h =>
    h.local || h.state === "online" && (!h.member || allowed(members?.[h.id]?.perms, "agents", "create"))) : [];
  const [targetHost, setTargetHost] = useState(() => onlineUnifiedHosts.find(h => h.id === remote?.settingsHost)?.id ?? "local");
  // Keep a draft on the chosen computer even if its connection or grants change.
  const lostTarget = targetHost !== "local" && !onlineUnifiedHosts.some(h => h.id === targetHost);
  const [busy, setBusy] = useState(false);
  const [studio, setStudio] = useState(false);
  // A look left in Bot Studio without Save.
  const [left, setLeft] = useState<Draft<BotLook>>();
  // Opening it anew starts from the look shown; only Undo takes the left one back.
  const openStudio = () => {
    setLeft(undefined);
    setStudio(true);
  };
  const [expanded, setExpanded] = useState(false);
  const [showIncluded, setShowIncluded] = useState(false);
  const [picking, setPicking] = useState(false);
  const bundle = market?.bundle ?? chosen?.bundle;
  const included = templateContentsLabel(bundle);
  const bundlesSupported = supportsTemplateBundles(remote);
  const canCreate = creationAllowed && !lostTarget && !busy && (!bundle || bundlesSupported) && !!name.trim() && !!role.trim() && !!instructions.trim();

  const editedText = name !== (source?.name ?? "") || role !== (source?.role ?? "") || summary !== (source?.summary ?? "") ||
    instructions !== (source?.instructions ?? "");
  const editedLook = !sameLook(look, initialLook);
  function requestClose() {
    if (!busy && (!(editedText || editedLook) || window.confirm("Discard your changes?"))) cancel?.();
  }
  useImperativeHandle(closeRef, () => requestClose);

  function pick(next?: Start) {
    const nextLook = next && !("key" in next) && next.look ? formLook(next.look) : undefined;
    const changesLook = nextLook && !sameLook(look, nextLook);
    const edited = editedText || (changesLook && editedLook);
    if (edited && !window.confirm(`Replace your edits with ${next?.name ?? "a blank bot"}?`)) return;
    setSource(next);
    if (changesLook) {
      setInitialLook(nextLook);
      setLook(nextLook);
    }
    setName(next?.name ?? "");
    setRole(next?.role ?? "");
    setSummary(next?.summary ?? "");
    setInstructions(next?.instructions ?? "");
    setPicking(false);
  }

  function shuffle() {
    let next = randomLook();
    while (sameLook(look, next)) next = randomLook();
    setLook(next);
  }

  const computer = (id: string) => (onlineUnifiedHosts.length > 1 || lostTarget) && (
    <label className="botform-option" htmlFor={id}>
      <Laptop size={18} />
      <span>Computer<small>{lostTarget ? "Computer unavailable" : onlineUnifiedHosts.find(h => h.id === targetHost)?.name}</small></span>
      <ChevronRight size={16} />
      <select id={id} aria-label="Computer" value={targetHost} onChange={e => {
        if (getFaces().get(look.head)?.generated) {
          const message = agent ? "Switch computers? This draft will use a built-in character and disconnect the imported agent." : "Switch computers? This avatar stays in Yours on the original computer. The draft will use a built-in character.";
          if (!window.confirm(message)) return;
          setLook(formLook());
          if (agent) setSource(undefined);
        } else if (agent) {
          if (!window.confirm("Switch computers? This keeps your text and look but disconnects the imported agent from this draft.")) return;
          setSource(undefined);
        }
        setTargetHost(e.target.value);
      }}>
        {lostTarget && <option value={targetHost} disabled>Computer unavailable</option>}
        {onlineUnifiedHosts.map(h => <option key={h.id} value={h.id}>{h.local ? h.name + " (this computer)" : h.name}</option>)}
      </select>
    </label>
  );
  const editor = (
    <textarea
      aria-label="Instructions"
      name="instructions"
      placeholder="How should this bot help? What should it always or never do?"
      rows={6}
      required
      maxLength={INSTRUCTIONS_MAX}
      value={instructions}
      onChange={(e) => setInstructions(e.target.value)}
    />
  );
  return (
    <>
      {firstRun?.(source, pick)}
      <form
        className="botform new-bot"
        onSubmit={async (e) => {
          e.preventDefault();
          if (!canCreate) return;
          setBusy(true);
          try {
            if (beforeCreate && !(await beforeCreate())) return;
            const id = await window.botkins.addBot({
              name: name.trim(), role: role.trim(), instructions: instructions.trim(),
              look: lookFor(remote?.unified ? onlineUnifiedHosts.find(h => h.id === targetHost)?.capabilities : remote?.using?.capabilities, look),
              ...(summary.trim() && { summary: summary.trim() }),
              ...(agent && { agent: agent.key }),
              ...(starter && { starter: starter.id }),
              ...(bundle && { bundle }),
              ...(remote?.unified && { hostId: targetHost }),
            });
            created(id, { setUp: !!starter?.suggestProactive });
          } catch (e) {
            fail(e);
          } finally {
            setBusy(false);
          }
        }}
      >
        <div className="botform-body">
          <div className="botform-side">
            <div className="botform-face">
              <button type="button" className="botform-avatar" aria-label="Open Bot Studio" onClick={openStudio}>
                <BotAvatar look={look} size={120} />
              </button>
              <div className="botform-look-actions">
                <button type="button" className="set-button" onClick={openStudio}><Pencil size={15} /> Customize</button>
                <button type="button" className="set-button" aria-label="Shuffle look" title="Shuffle look" onClick={shuffle}><Shuffle size={16} /></button>
              </div>
              {left && !studio && <StudioLeft undo={() => setStudio(true)} />}
            </div>
            <div className="botform-options">
              <button type="button" className="botform-option" aria-haspopup="dialog" onClick={() => setPicking(true)}>
                <Layers size={18} />
                <span>Start from<small>{source?.name ?? "From scratch"}</small></span>
                <ChevronRight size={16} />
              </button>
              {computer("botform-target-host")}
              {included && (
                <button type="button" className="botform-option" aria-haspopup="dialog" onClick={() => setShowIncluded(true)}>
                  <Package size={18} /><span>Included<small>{included}</small></span><ChevronRight size={16} />
                </button>
              )}
            </div>
            {included && !bundlesSupported && <p className="template-note">Update the app on your computer to include these items when creating this bot.</p>}
          </div>
          <div className="botform-fields">
            <div className="botform-identity">
              <label>Name<input name="name" maxLength={48} required autoFocus placeholder="e.g. Nova" value={name} onChange={e => setName(e.target.value)} /></label>
              <label>Role<input name="role" maxLength={90} required placeholder="e.g. Writing partner" value={role} onChange={e => setRole(e.target.value)} /></label>
            </div>
            <div className="botform-name-chips" role="group" aria-label="Suggested names">
              {suggestedNamesForStarter(starter?.id).map(suggestion => (
                <button key={suggestion} type="button" className="botform-name-chip" aria-pressed={name === suggestion} onClick={() => setName(suggestion)}>
                  {suggestion}
                </button>
              ))}
            </div>
            {market && (
              <p className="template-note" role="note">
                From {market.marketplaceName === "Botkins" ? "the Botkins marketplace" : market.marketplaceName}.
                {!market.builtIn && " Someone else wrote these instructions: read them first."}
              </p>
            )}
            {chosen?.source === "imported" && (
              <p className="template-note" role="note">
                Imported from {chosen.from ?? "a file"}. Someone else wrote these instructions: read them first.
              </p>
            )}
            {agent && (
              <p className="template-note" role="note">
                Copied from your {agent.providerName} agent {agent.agent}
                {agent.modelName ? ", with its model, " + agent.modelName : ""}. Changes you make here don't change that agent.
                {agent.missingModel && " Its model, " + agent.missingModel + ", isn't on your account, so this bot will use your default model."}
                {agent.ownTools && " It sets its own tools there. This bot uses Botkins' Skills, MCP servers and approvals instead."}
              </p>
            )}
            <div className="botform-instructions">
              <div>
                <span>Instructions</span>
                <button type="button" aria-label="Expand instructions" title="Expand instructions" onClick={() => setExpanded(true)}><Expand size={16} /></button>
              </div>
              {editor}
            </div>
            <label>
              <span>About <span className="optional">Optional</span></span>
              <textarea name="summary" rows={1} aria-label="About" maxLength={240} placeholder="A line about what this bot is for" value={summary} onChange={e => setSummary(e.target.value)} />
            </label>
          </div>
        </div>
        <footer className="botform-foot">
          {cancel && <Button type="button" variant="glass" onClick={requestClose} disabled={busy}>Cancel</Button>}
          <Button type="submit" variant="filled" disabled={!canCreate}>{busy ? "Creating…" : "Create bot"}</Button>
        </footer>
      </form>
      {expanded && (
        <Sheet title="Instructions" wide close={() => setExpanded(false)} submit={() => setExpanded(false)} footer={
          <><small className="int-foot-left">{instructions.length.toLocaleString()} / {INSTRUCTIONS_MAX.toLocaleString()}</small>
            <button type="button" className="set-button primary" onClick={() => setExpanded(false)}>Done</button></>
        }>
          <div className="botform-expanded">{editor}</div>
        </Sheet>
      )}
      {showIncluded && (
        <Sheet title="Included" close={() => setShowIncluded(false)} submit={() => setShowIncluded(false)} footer={
          <button type="button" className="set-button primary" onClick={() => setShowIncluded(false)}>Done</button>
        }>
          <TemplateBundle bundle={bundle} supported={bundlesSupported} />
        </Sheet>
      )}
      {picking && (
        <StartPicker remote={remote} saved={saved} agents={agents} source={source} pick={pick} close={() => setPicking(false)}
          computer={computer("botform-import-host")} hostId={remote?.unified ? targetHost : undefined} lostTarget={lostTarget}
          deleted={id => setSource(current => current && "source" in current && current.id === id ? undefined : current)} />
      )}
      {studio && (
        <BotStudio
          generator={avatarHost(remote, targetHost)}
          downloads={!remote?.using || remote.using.capabilities.includes("downloadable-faces-v1")}
          value={look}
          restored={left}
          cancel={(draft) => { setLeft(draft); setStudio(false); }}
          save={(v) => { setLook(v); setLeft(undefined); setStudio(false); }}
        />
      )}
    </>
  );
}

function StartPicker({ remote, saved, agents, source, pick, close, deleted, computer, hostId, lostTarget }: {
  remote?: State["remote"];
  saved: BotTemplate[];
  agents?: ImportableAgent[];
  source?: Start;
  pick: (next?: Start) => void;
  close: () => void;
  deleted: (id: string) => void;
  computer: ReactNode;
  hostId?: string;
  lostTarget: boolean;
}) {
  const [page, setPage] = useState<Picker>("Start from");
  const [menu, setMenu] = useState("");
  const [error, setError] = useState("");
  function show(next: Picker) {
    setMenu("");
    setError("");
    setPage(next);
  }
  function manage(t: BotTemplate, action: "export" | "delete") {
    setMenu("");
    if (action === "delete" && !window.confirm(`Delete the template “${t.name}”? This won't delete any bots.`)) return;
    const operation = action === "delete" ? window.botkins.deleteTemplate(t.id).then(() => deleted(t.id)) : window.botkins.exportTemplate({ templateId: t.id });
    void operation.catch(e => setError(errorText(e)));
  }
  return (
    <Sheet key={page} title={page} close={close} submit={close} footer={
      <>
        {page !== "Start from" && <button type="button" className="set-button int-foot-left" onClick={() => show("Start from")}><ArrowLeft size={16} /> Back</button>}
        <button type="button" className="set-button" onClick={close}>Cancel</button>
      </>
    }>
      {page === "Start from" && (
        <>
          <div className="botform-options">
            <button type="button" className="botform-option" onClick={() => pick()}><Plus size={18} /><span>Start from scratch</span><ChevronRight size={16} /></button>
            <button type="button" className="botform-option" aria-label="Templates" onClick={() => show("Templates")}>
              <LayoutTemplate size={18} /><span>Templates<small>Marketplace and saved templates</small></span><ChevronRight size={16} />
            </button>
            <button type="button" className="botform-option" aria-label="Import" onClick={() => show("Import")}>
              <Upload size={18} /><span>Import<small>From a file or an existing agent</small></span><ChevronRight size={16} />
            </button>
          </div>
        </>
      )}
      {page === "Import" && (
        <>
          {computer && <div className="botform-options">{computer}</div>}
          {!lostTarget && <ImportOptions key={hostId} hostId={hostId} agents={agents} source={source} pick={pick} />}
        </>
      )}
      {page === "Templates" && (
        <>
          {error && <p className="set-status error-text" role="alert">{error}</p>}
          <div className="template-section" role="group" aria-label="Your templates">
            <span className="template-heading">Your templates</span>
            {saved.map(t => (
              <div key={t.id} className="template-row" onKeyDown={e => {
                if (e.key === "Escape" && menu === t.id) {
                  e.preventDefault();
                  setMenu("");
                  e.currentTarget.querySelector<HTMLButtonElement>(".template-more")?.focus();
                }
              }}>
                <button type="button" className="template-item" aria-label={t.name} aria-pressed={!!source && "source" in source && source.id === t.id}
                  title={t.source === "imported" ? "Imported from " + (t.from ?? "a file") : "Saved from a bot"} onClick={() => pick(t)}>
                  {t.look ? <BotAvatar look={t.look} size={32} /> : <LayoutTemplate size={18} />}
                  <span>
                    <strong>{t.name}</strong>
                    <small>{t.source === "imported" ? "Imported · " + t.role : t.role}</small>
                    {t.summary && <small>{t.summary}</small>}
                  </span>
                </button>
                <button type="button" className="template-more" aria-label={"Options for template " + t.name} aria-haspopup="menu"
                  aria-expanded={menu === t.id} onClick={() => setMenu(menu === t.id ? "" : t.id)}><Ellipsis size={16} /></button>
                {menu === t.id && (
                  <span className="my-template-menu" role="menu">
                    <button type="button" role="menuitem" onClick={() => manage(t, "export")}><Download size={14} /> Export…</button>
                    <button type="button" role="menuitem" className="danger" onClick={() => manage(t, "delete")}><Trash2 size={14} /> Delete</button>
                  </span>
                )}
              </div>
            ))}
            {!saved.length && <small className="template-empty">Save a bot as a template from its page, or import one someone shared.</small>}
          </div>
          <div className="template-section" role="group" aria-label="Marketplace templates">
            <span className="template-heading">Marketplace</span>
            {supportsAgentTemplates(remote) ? <MarketTemplates key={remote?.using?.id} remote={remote} pick={pick} /> : (
              <p className="set-status"><strong>Agents need an update</strong><br />Update the app on your computer to see agent templates here.</p>
            )}
          </div>
        </>
      )}
      {page === "Start from" && (
        <div className="template-section" role="group" aria-label="Starters">
          <span className="template-heading">Starters</span>
          {STARTERS.map(s => (
            <button type="button" key={s.id} className="template-item" aria-label={s.name} aria-pressed={source === s} onClick={() => pick(s)}>
              <BotAvatar look={s.look} size={36} />
              <span><strong>{s.name}</strong><small>{s.summary}</small></span>
            </button>
          ))}
        </div>
      )}
    </Sheet>
  );
}

function ImportOptions({ agents: given, source, pick, hostId }: { agents?: ImportableAgent[]; source?: Start; pick: (next: Start) => void; hostId?: string }) {
  const [agents, setAgents] = useState(given);
  const [error, setError] = useState("");
  const [reading, setReading] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    if (!given) void window.botkins.importableAgents(hostId ? { hostId } : undefined).then(
      list => { if (mounted.current) setAgents(list); },
      e => { if (mounted.current) setError(errorText(e)); },
    );
    return () => { mounted.current = false; };
  }, [given, hostId]);
  async function importOne() {
    setReading(true);
    try {
      const id = await window.botkins.importTemplate();
      if (!id || !mounted.current) return;
      const snapshot = await window.botkins.snapshot();
      if (!mounted.current) return;
      const template = snapshot.templates?.find(x => x.id === id);
      if (!template) throw new Error("Could not read the imported template.");
      pick(template);
    } catch (e) {
      if (mounted.current) setError(errorText(e));
    } finally {
      if (mounted.current) setReading(false);
    }
  }
  return (
    <>
      <button type="button" className="set-button" disabled={reading} onClick={importOne}><Upload size={15} /> Import from file…</button>
      {error && <p className="set-status error-text" role="alert">{error}</p>}
      {!agents && !error && <Skeleton rows={3} label="Looking for agents" />}
      {agents && [...new Set(agents.map(a => a.providerName))].map(provider => (
        <div key={provider} className="template-section" role="group" aria-label={"Your " + provider + " agents"}>
          <span className="template-heading">Your {provider} agents</span>
          {agents.filter(a => a.providerName === provider).map(a => (
            <button type="button" key={a.key} className="template-item" aria-label={a.name}
              aria-pressed={!!source && "key" in source && source.key === a.key} disabled={!!a.problem || reading} title={a.problem} onClick={() => pick(a)}>
              <BotIcon size={18} />
              <span><strong>{a.name}</strong><small>{a.problem ?? (a.added ? "Already a bot · " + a.role : a.role)}</small></span>
            </button>
          ))}
        </div>
      ))}
    </>
  );
}

function MarketTemplates({ remote, pick }: { remote?: State["remote"]; pick: (template: MarketAgentTemplate) => void }) {
  const { data: agents, error: browseError, retry } = useMarketAgents(remote, true);
  const [id, setId] = useState("");
  const [readError, setReadError] = useState("");
  const [tries, setTries] = useState(0);
  const bundlesSupported = supportsTemplateBundles(remote);
  const apply = useEffectEvent(pick);
  useEffect(() => {
    if (!id) return;
    let live = true;
    setReadError("");
    readAgentTemplate(id, bundlesSupported)
      .then(t => {
        if (!live) return;
        setId("");
        apply(t);
      })
      .catch(e => live && setReadError(errorText(e)));
    return () => { live = false; };
  }, [id, tries, bundlesSupported]);

  const error = readError || browseError;
  if (error) return <p className="set-status error-text" role="alert">{error} <button type="button" className="set-link" onClick={() => { if (id) setTries(tries + 1); else retry(); }}>Retry</button></p>;
  if (id) return <LoadingGrid compact label="Reading the template" />;
  if (!agents) return <Skeleton rows={3} label="Loading templates" />;
  if (!agents.length) return <p className="template-empty">No agent templates yet</p>;
  return agents.map(t => (
    <button key={t.id} type="button" className="template-item" onClick={() => setId(t.id)}>
      <BotAvatar look={t.look} size={32} />
      <span><strong>{t.name}</strong><small>{t.role}</small>{t.summary && <small>{t.summary}</small>}</span>
    </button>
  ));
}
