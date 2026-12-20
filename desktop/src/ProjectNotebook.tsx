// The project Notebook tab ("project-notebook-v1"): what bots and the person wrote down about a project.
// Overview puts open blockers and decisions beside handoffs and findings; Journal reads by day and topic;
// Wiki reads the project's own wiki pages beside related notes. Loads on open, on a filter change, on
// Refresh and after a write. Nothing polls. Rules and words live in src/shared/notebookView.ts.
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent as ReactKeyboardEvent } from "react";
import {
  ArrowRight,
  BookOpen,
  Check,
  ChevronRight,
  FileText,
  GitBranch,
  GitCommitHorizontal,
  GitPullRequest,
  History,
  ListChecks,
  Paperclip,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  SlidersHorizontal,
  User,
  X,
} from "lucide-react";
import { BotAvatar } from "./Avatar";
import Skeleton from "./Skeleton";
import { RichText, type LinkRenderer } from "./RichText";
import { UpdateHost } from "./UpdateHost";
import { dateLabel, shortTime } from "./Pages";
import { resolveLink, when } from "./wikiModel";
import {
  DATE_RANGES,
  KIND_CHOICES,
  KIND_LABEL,
  NOTEBOOK_VIEWS,
  NOTE_MAX,
  NO_FILTERS,
  TOPIC_MAX,
  appendNotes,
  authorsIn,
  draftOf,
  emptyDraft,
  filtering,
  isOpen,
  journalDays,
  hasHistory,
  noteInput,
  noteTime,
  notebookQuery,
  overviewGroups,
  prLabel,
  prUrl,
  relatedNotes,
  shortCommit,
  tasksIn,
  topicsIn,
  type DateRange,
  type NoteDraft,
  type NotebookFilters,
  type NotebookView,
} from "./shared/notebookView";
import type { NotebookAccess } from "./notebookAccess";
import { notebookSections, type NotebookKind, type NotebookNote, type NotebookPage } from "./shared/projectNotebook";
import type { Bot, Project, State, WikiPage } from "./types";
import "./wiki.css";
import "./project-notebook.css";

const clean = (e: unknown) => (e instanceof Error ? e.message : String(e)).replace(/^Error invoking remote method '[^']+': (Error: )?/, "");
const dayTitle = (time: number) => new Date(time).toLocaleDateString(undefined, { weekday: "long", month: "short", day: "numeric", year: "numeric" });
const KIND_TONE = { blocker: "negative", decision: "accent", handoff: "warning", finding: "positive" };

type Composer = { draft: NoteDraft; replaces?: NotebookNote; error?: string; saving?: boolean };

export type ProjectNotebookProps = {
  state: State;
  project: Project;
  access: NotebookAccess;
  openTask: (taskId: string) => void;
  artifactFor?: (ref: string) => { name: string; open: () => void } | undefined;
  openWiki?: (path: string) => void;
};

export default function ProjectNotebook({ state, project, access, openTask, openWiki, artifactFor }: ProjectNotebookProps) {
  const api = window.botkins;
  const [view, setView] = useState<NotebookView>("overview");
  const [filters, setFilters] = useState<NotebookFilters>(NO_FILTERS);
  const [search, setSearch] = useState("");
  const [showFilters, setShowFilters] = useState(false);
  const [page, setPage] = useState<NotebookPage>();
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  const [composer, setComposer] = useState<Composer>();
  // Keep the filter choices visible when switching tabs.
  const [known, setKnown] = useState<ReadonlyMap<string, NotebookNote>>(new Map());
  const seq = useRef(0);

  const remember = useCallback((notes: NotebookNote[]) => {
    if (!notes.length) return;
    setKnown((prev) => {
      const next = new Map(prev);
      for (const n of notes) next.set(n.id, n);
      return next;
    });
  }, []);

  useEffect(() => {
    if (!access.supported) return;
    const mine = ++seq.current;
    setLoading(true);
    setLoadingMore(false);
    setPage(undefined);
    setError("");
    api.projectNotebook(project.id, notebookQuery(view, filters)).then(
      (r) => {
        if (mine !== seq.current) return;
        setPage(r);
        remember(r.notes);
        setLoading(false);
      },
      (e) => {
        if (mine !== seq.current) return;
        setError(clean(e));
        setLoading(false);
      },
    );
    return () => { seq.current++; };
  }, [project.id, view, filters, reload, access.supported]);

  const loadMore = () => {
    if (!page?.next || loadingMore) return;
    const mine = seq.current;
    setLoadingMore(true);
    api.projectNotebook(project.id, notebookQuery(view, filters, page.next)).then(
      (r) => {
        if (mine !== seq.current) return;
        setPage((p) => ({ ...p, notes: appendNotes(p?.notes ?? [], r.notes), next: r.next, pages: p?.pages ?? r.pages }));
        remember(r.notes);
        setLoadingMore(false);
      },
      (e) => {
        if (mine !== seq.current) return;
        setError(clean(e));
        setLoadingMore(false);
      },
    );
  };

  const refresh = () => setReload((n) => n + 1);
  const setFilter = (patch: Partial<NotebookFilters>) => setFilters((f) => ({ ...f, ...patch }));
  const runSearch = (e: FormEvent) => {
    e.preventDefault();
    setFilter({ query: search.trim() });
  };
  const searchFor = (text: string) => {
    setSearch(text);
    setFilter({ query: text });
  };
  const clearFilters = () => {
    setSearch("");
    setFilters(NO_FILTERS);
  };

  const notes = page?.notes ?? [];
  const seen = useMemo(() => [...known.values()], [known]);
  const authors = useMemo(() => authorsIn(seen), [seen]);
  const topics = useMemo(() => topicsIn(seen), [seen]);
  const tasks = useMemo(() => tasksIn(seen), [seen]);

  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (!composer || composer.saving) return;
    const { input, error: problem } = noteInput(composer.draft, composer.replaces?.id);
    if (!input) return setComposer({ ...composer, error: problem });
    setComposer({ ...composer, saving: true, error: undefined });
    try {
      const note = await api.saveProjectNote(project.id, input);
      remember([note]);
      setComposer(undefined);
      refresh();
    } catch (err) {
      setComposer((c) => c && { ...c, saving: false, error: clean(err) });
    }
  };

  const resolve = async (note: NotebookNote, reason: string) => {
    const done = await api.resolveProjectNote(project.id, note.id, reason.trim() || undefined);
    remember([done]);
    refresh();
  };

  const onSwitchKey = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const i = NOTEBOOK_VIEWS.findIndex((v) => v.value === view);
    const n = NOTEBOOK_VIEWS.length;
    const next = e.key === "ArrowRight" ? (i + 1) % n : e.key === "ArrowLeft" ? (i - 1 + n) % n : e.key === "Home" ? 0 : e.key === "End" ? n - 1 : -1;
    if (next < 0) return;
    e.preventDefault();
    setView(NOTEBOOK_VIEWS[next].value);
    e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
  };

  if (!access.supported) {
    return (
      <div className="studio-directory nb">
        <div className="studio-dir-head"><h1>Notebook</h1></div>
        <UpdateHost name={access.host?.name ?? "this computer"} what="use the project Notebook" hostId={access.host?.id} />
      </div>
    );
  }

  const noteProps = {
    bots: state.bots,
    projectId: project.id,
    openTask,
    artifactFor,
    searchFor,
    pickTopic: (topic: string) => setFilter({ topic }),
    edit: (note: NotebookNote) => setComposer({ draft: draftOf(note), replaces: note }),
    resolve,
  };
  const active = filtering(filters);

  return (
    <div className="studio-directory nb">
      <div className="studio-dir-head nb-head">
        <h1>Notebook</h1>
        <div className="studio-dir-actions nb-tools">
          <form className="nb-search" role="search" onSubmit={runSearch}>
            <Search size={16} className="studio-muted-icon" aria-hidden="true" />
            <input
              type="search"
              value={search}
              placeholder="Search notebook"
              aria-label="Search notebook"
              onChange={(e) => {
                setSearch(e.target.value);
                if (!e.target.value && filters.query) setFilter({ query: "" });
              }}
              onKeyDown={(e) => {
                if (e.key === "Escape" && search) {
                  e.preventDefault();
                  searchFor("");
                }
              }}
            />
          </form>
          <button type="button" className={"pw-icon nb-icon" + (showFilters || active ? " on" : "")} aria-pressed={showFilters} aria-label="Filters" title="Filters" onClick={() => setShowFilters(!showFilters)}>
            <SlidersHorizontal size={17} aria-hidden="true" />
          </button>
          <button type="button" className="pw-icon nb-icon" aria-label="Refresh notebook" title="Refresh" disabled={loading} onClick={refresh}>
            <RefreshCw size={16} aria-hidden="true" />
          </button>
          <button type="button" className="studio-btn-primary" onClick={() => setComposer({ draft: emptyDraft() })}>
            <Plus size={15} aria-hidden="true" />Add note
          </button>
        </div>
      </div>

      <div className="nb-switch" role="tablist" aria-label="Notebook views" onKeyDown={onSwitchKey}>
        {NOTEBOOK_VIEWS.map((v) => (
          <button key={v.value} type="button" role="tab" id={"nb-tab-" + v.value} aria-selected={view === v.value} aria-controls="nb-panel" tabIndex={view === v.value ? 0 : -1} onClick={() => setView(v.value)}>
            {v.label}
          </button>
        ))}
      </div>

      {showFilters && (
        <div className="nb-filters" role="group" aria-label="Filters">
          <FilterSelect label="Kind" value={filters.kind ?? ""} onChange={(v) => setFilter({ kind: (v || undefined) as NotebookKind | undefined })} options={[{ value: "", label: "All kinds" }, ...KIND_CHOICES.map((k) => ({ value: k.value, label: notebookSections[k.value] }))]} />
          <FilterSelect label="Author" value={filters.author ?? ""} onChange={(v) => setFilter({ author: v || undefined })} options={[{ value: "", label: "All authors" }, ...authors.map((a) => ({ value: a, label: a }))]} />
          <FilterSelect label="Topic" value={filters.topic ?? ""} onChange={(v) => setFilter({ topic: v || undefined })} options={[{ value: "", label: "All topics" }, ...withCurrent(topics, filters.topic).map((t) => ({ value: t, label: t }))]} />
          <FilterSelect label="Task" value={filters.task ?? ""} onChange={(v) => setFilter({ task: v || undefined })} options={[{ value: "", label: "All tasks" }, ...tasks.map((t) => ({ value: t.id, label: t.title }))]} />
          <FilterSelect label="Date" value={filters.range} onChange={(v) => setFilter({ range: v as DateRange })} options={DATE_RANGES} />
          {active && <button type="button" className="studio-link-btn" onClick={clearFilters}>Clear</button>}
        </div>
      )}
      {!showFilters && active && (
        <div className="nb-active" aria-label="Active filters">
          {filters.query && <ActiveChip label={"“" + filters.query + "”"} clear={() => searchFor("")} />}
          {filters.kind && <ActiveChip label={notebookSections[filters.kind]} clear={() => setFilter({ kind: undefined })} />}
          {filters.author && <ActiveChip label={filters.author} clear={() => setFilter({ author: undefined })} />}
          {filters.topic && <ActiveChip label={filters.topic} clear={() => setFilter({ topic: undefined })} />}
          {filters.task && <ActiveChip label={tasks.find((t) => t.id === filters.task)?.title ?? filters.task} clear={() => setFilter({ task: undefined })} />}
          {filters.range !== "any" && <ActiveChip label={DATE_RANGES.find((r) => r.value === filters.range)!.label} clear={() => setFilter({ range: "any" })} />}
          <button type="button" className="studio-link-btn" onClick={clearFilters}>Clear</button>
        </div>
      )}

      {composer && <NoteComposer composer={composer} topics={topics} change={setComposer} save={save} cancel={() => setComposer(undefined)} />}

      {error && (
        <div className="studio-inline-error nb-error" role="alert">
          <span>Couldn't read the notebook. {error}</span>
          <button type="button" className="studio-pill-btn" onClick={refresh}>Try again</button>
        </div>
      )}

      <div id="nb-panel" role="tabpanel" aria-labelledby={"nb-tab-" + view} aria-busy={loading || undefined}>
        {error && !page ? null : loading && !page ? (
          <Skeleton rows={4} avatar={28} lines={2} label="Loading notebook" />
        ) : view === "overview" ? (
          <Overview notes={notes} filtered={active} noteProps={noteProps} journal={() => setView("journal")} add={() => setComposer({ draft: emptyDraft() })} />
        ) : view === "journal" ? (
          <Journal notes={notes} filtered={active} noteProps={noteProps} add={() => setComposer({ draft: emptyDraft() })} />
        ) : (
          <WikiView state={state} project={project} access={access} page={page} noteProps={noteProps} openWiki={openWiki} reload={refresh} />
        )}
        {page?.next && !loading && (
          <div className="studio-more-wrap">
            <button type="button" className="studio-pill-btn" disabled={loadingMore} onClick={loadMore}>{loadingMore ? "Loading…" : "Load more"}</button>
          </div>
        )}
      </div>
    </div>
  );
}

function Nothing({ filtered, add }: { filtered: boolean; add: () => void }) {
  if (filtered) return <p className="studio-empty">No notes match these filters.</p>;
  return (
    <div className="studio-empty nb-empty">
      <p className="nb-empty-title">Nothing noted yet</p>
      <p>Bots note blockers, decisions, handoffs and findings as they work. You can add your own.</p>
      <span><button type="button" className="studio-pill-btn" onClick={add}><Plus size={14} aria-hidden="true" />Add note</button></span>
    </div>
  );
}

const withCurrent = (list: string[], current?: string) => (current && !list.includes(current) ? [current, ...list] : list);

function FilterSelect({ label, value, options, onChange }: { label: string; value: string; options: { value: string; label: string }[]; onChange: (v: string) => void }) {
  return (
    <label className="nb-field">
      <span>{label}</span>
      <select value={value} onChange={(e) => onChange(e.target.value)}>
        {options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
      </select>
    </label>
  );
}

function ActiveChip({ label, clear }: { label: string; clear: () => void }) {
  return (
    <span className="studio-meta-chip nb-chip-static">
      <span>{label}</span>
      <button type="button" className="nb-chip-x" aria-label={"Remove filter " + label} onClick={clear}><X size={12} aria-hidden="true" /></button>
    </span>
  );
}

type NoteProps = {
  bots: Bot[];
  artifactFor?: ProjectNotebookProps["artifactFor"];
  projectId: string;
  openTask: (taskId: string) => void;
  searchFor: (text: string) => void;
  pickTopic: (topic: string) => void;
  edit: (note: NotebookNote) => void;
  resolve: (note: NotebookNote, reason: string) => Promise<void>;
};

function Overview({ notes, filtered, noteProps, journal, add }: { notes: NotebookNote[]; filtered: boolean; noteProps: NoteProps; journal: () => void; add: () => void }) {
  const groups = overviewGroups(notes);
  const [blockers, decisions, handoffs, findings] = groups;
  if (groups.every((g) => !g.notes.length)) return <Nothing filtered={filtered} add={add} />;
  const section = (g: (typeof groups)[number]) =>
    g.notes.length > 0 && (
      <section key={g.kind} className="nb-section" aria-label={g.title}>
        <h2 className="studio-section-head nb-section-title">{g.kind === "finding" && g.notes.length === 1 ? "Latest finding" : g.title}</h2>
        <ul className="nb-list">{g.notes.map((n) => <li key={n.id}><NoteRow note={n} {...noteProps} /></li>)}</ul>
      </section>
    );
  return (
    <div className="nb-columns">
      <div className="nb-main">
        {section(blockers)}
        {section(decisions)}
      </div>
      <aside className="nb-aside" aria-label="Next steps and findings">
        {section(handoffs)}
        {section(findings)}
        <button type="button" className="studio-link-btn nb-journal-link" onClick={journal}>View journal <ArrowRight size={14} aria-hidden="true" /></button>
      </aside>
    </div>
  );
}

function Journal({ notes, filtered, noteProps, add }: { notes: NotebookNote[]; filtered: boolean; noteProps: NoteProps; add: () => void }) {
  const days = journalDays(notes);
  return (
    <div className="nb-journal">
      {days.length === 0 ? (
        <Nothing filtered={filtered} add={add} />
      ) : (
        days.map((day) => (
          <section key={day.key} className="nb-day" aria-label={dayTitle(day.time)}>
            <h2 className="nb-day-title">{dayTitle(day.time)}</h2>
            {day.topics.map((t) => (
              <div key={t.key} className="nb-topic">
                <div className="nb-topic-head">
                  {t.topic ? <button type="button" className="nb-topic-name" title="Shows notes on this topic" onClick={() => noteProps.pickTopic(t.topic!)}>{t.topic}</button> : <span className="nb-topic-name none">No topic</span>}
                  {t.prs.map((pr) => <PrChip key={pr} pr={pr} searchFor={noteProps.searchFor} />)}
                  {t.branches.map((b) => <BranchChip key={b} branch={b} searchFor={noteProps.searchFor} />)}
                </div>
                <ul className="nb-list">{t.notes.map((n) => <li key={n.id}><NoteRow note={n} {...noteProps} inTopic /></li>)}</ul>
              </div>
            ))}
          </section>
        ))
      )}
    </div>
  );
}

function WikiView({ state, project, access, page, noteProps, openWiki, reload }: { state: State; project: Project; access: NotebookAccess; page?: NotebookPage; noteProps: NoteProps; openWiki?: (path: string) => void; reload: () => void }) {
  const pages = page?.pages ?? [];
  const [picked, setPicked] = useState<string>();
  const [wiki, setWiki] = useState<WikiPage>();
  const [wikiError, setWikiError] = useState("");
  const [creating, setCreating] = useState(false);
  const path = picked && pages.some((p) => p.path === picked) ? picked : pages[0]?.path;
  const info = pages.find((p) => p.path === path);
  const revision = state.wiki?.revision ?? 0;

  useEffect(() => {
    setWikiError("");
    if (!path || !access.wikiHere) return setWiki(undefined);
    let live = true;
    window.botkins.wikiPage(path).then((p) => live && setWiki(p), (e) => live && setWikiError(clean(e)));
    return () => { live = false; };
  }, [path, revision, access.wikiHere]);

  const create = async () => {
    setCreating(true);
    setWikiError("");
    try {
      const made = await window.botkins.createWikiPageFor({ kind: "project", id: project.id });
      setPicked(made);
      reload();
    } catch (e) {
      setWikiError(clean(e));
    } finally {
      setCreating(false);
    }
  };

  const link: LinkRenderer = useCallback(
    (href, children) => {
      const hit = resolveLink(wiki?.path ?? "", href, (p) => (pages.some((x) => x.path === p) ? p : undefined));
      if (!hit) return <span>{children}</span>;
      const inNotebook = pages.some((x) => x.path === hit.path);
      if (!inNotebook && !openWiki) return <span>{children}</span>;
      return (
        <a href={"#" + hit.path} className={"wiki-link" + (hit.exists || inNotebook ? "" : " missing")} onClick={(e) => { e.preventDefault(); if (inNotebook) setPicked(hit.path); else openWiki?.(hit.path); }}>
          {children}
        </a>
      );
    },
    [wiki?.path, pages, openWiki],
  );

  const suggested = (page?.notes ?? []).filter((n) => n.suggestWiki && !n.resolved);
  const related = info ? relatedNotes(page?.related ?? [], info.title) : [];

  if (!pages.length) {
    return (
      <div className="nb-wiki-empty">
        {access.wikiHere ? (
          <div className="studio-empty nb-empty">
            <p className="nb-empty-title">No wiki page for this project yet</p>
            <p>Create a page in the shared wiki. Suggested notes stay here until you add them.</p>
            {access.wikiCreate && (
              <span><button type="button" className="studio-pill-btn" disabled={creating} onClick={() => void create()}><Plus size={14} aria-hidden="true" />{creating ? "Creating…" : "Create page"}</button></span>
            )}
          </div>
        ) : <ElsewhereWiki />}
        {wikiError && <p className="nb-form-error" role="alert">{wikiError}</p>}
        <Suggested notes={suggested} noteProps={noteProps} />
      </div>
    );
  }

  return (
    <div className="nb-library">
      <nav className="nb-index" aria-label="Project wiki pages">
        <ul>
          {pages.map((p) => (
            <li key={p.path}>
              <button type="button" className={"nb-index-row" + (p.path === path ? " current" : "")} aria-current={p.path === path ? "page" : undefined} onClick={() => setPicked(p.path)}>
                <FileText size={15} className="studio-muted-icon" aria-hidden="true" />
                <span>{p.title}</span>
              </button>
            </li>
          ))}
        </ul>
      </nav>
      <div className="nb-reader">
        {info && (
          <div className="nb-reader-head">
            <small className="nb-crumbs"><BookOpen size={14} aria-hidden="true" />Wiki<ChevronRight size={13} aria-hidden="true" />{project.name}</small>
            {openWiki && access.wikiHere && !wiki?.generated && (
              <button type="button" className="studio-pill-btn" onClick={() => openWiki(info.path)}><Pencil size={14} aria-hidden="true" />Edit</button>
            )}
          </div>
        )}
        {wikiError ? (
          <div className="studio-inline-error nb-error" role="alert"><span>{wikiError}</span></div>
        ) : !access.wikiHere ? (
          <>
            {info && (
              <article className="nb-article">
                <h1>{info.title}</h1>
                {info.updatedAt > 0 && <p className="nb-quiet">Updated {when(info.updatedAt)}</p>}
                {info.summary && <p>{info.summary}</p>}
              </article>
            )}
            <ElsewhereWiki />
          </>
        ) : !wiki ? (
          <Skeleton rows={3} avatar={0} lines={2} label="Opening the page" />
        ) : (
          <article className="wiki-article nb-article" aria-label={wiki.title}>
            <p className="nb-quiet">Updated {when(wiki.updatedAt)}</p>
            <RichText text={wiki.content} link={link} />
          </article>
        )}
        {related.length > 0 && (
          <section className="nb-section nb-related" aria-label="Related notes">
            <h2 className="studio-section-head nb-section-title">Related notes</h2>
            <ul className="nb-list">{related.map((n) => <li key={n.id}><NoteRow note={n} {...noteProps} /></li>)}</ul>
          </section>
        )}
        <Suggested notes={suggested} noteProps={noteProps} />
      </div>
    </div>
  );
}

function ElsewhereWiki() {
  return (
    <div className="studio-empty nb-empty">
      <p className="nb-empty-title">This project's wiki is on another computer</p>
      <p>Choose that computer to read and edit its pages.</p>
    </div>
  );
}

function Suggested({ notes, noteProps }: { notes: NotebookNote[]; noteProps: NoteProps }) {
  if (!notes.length) return null;
  return (
    <section className="nb-section nb-related" aria-label="Suggested for the wiki">
      <h2 className="studio-section-head nb-section-title">Suggested for the wiki</h2>
      <p className="nb-quiet">Nothing is published until you edit the page.</p>
      <ul className="nb-list">{notes.map((n) => <li key={n.id}><NoteRow note={n} {...noteProps} /></li>)}</ul>
    </section>
  );
}

function PrChip({ pr, searchFor }: { pr: string; searchFor: (text: string) => void }) {
  const url = prUrl(pr);
  return (
    <button type="button" className="studio-meta-chip nb-chip" title="Opens or finds this pull request" onClick={() => (url ? void window.botkins.openLink(url) : searchFor(pr))}>
      <GitPullRequest size={13} aria-hidden="true" />{prLabel(pr)}
    </button>
  );
}

function BranchChip({ branch, searchFor }: { branch: string; searchFor: (text: string) => void }) {
  return (
    <button type="button" className="studio-meta-chip nb-chip" title="Finds notes on this branch" onClick={() => searchFor(branch)}>
      <GitBranch size={13} aria-hidden="true" /><code>{branch}</code>
    </button>
  );
}

function Author({ note, bots, size }: { note: NotebookNote; bots: Bot[]; size: number }) {
  const bot = note.author === "bot" ? bots.find((b) => b.id === note.botId) : undefined;
  if (bot) return <BotAvatar bot={bot} size={size} animated={false} />;
  return (
    <span className="nb-person" style={{ width: size, height: size }} aria-hidden="true">
      <User size={Math.round(size * 0.62)} />
    </span>
  );
}

function NoteRow({ note, bots, projectId, openTask, artifactFor, searchFor, pickTopic, edit, resolve, inTopic }: NoteProps & { note: NotebookNote; inTopic?: boolean }) {
  const artifact = note.artifact && artifactFor?.(note.artifact);
  const [resolving, setResolving] = useState(false);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const [historyOpen, setHistoryOpen] = useState(false);
  const open = isOpen(note) || (!!note.suggestWiki && !note.resolved);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setProblem("");
    try {
      await resolve(note, reason);
      setResolving(false);
      setReason("");
    } catch (err) {
      setProblem(clean(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={"nb-note" + (open ? "" : " past")}>
      <Author note={note} bots={bots} size={30} />
      <div className="nb-note-body">
        <div className="nb-note-line">
          <strong>{note.by}</strong>
          <time dateTime={note.at} title={new Date(noteTime(note)).toLocaleString()}>{inTopic ? new Date(noteTime(note)).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }) : shortTime(noteTime(note))}</time>
          <span className={"pw-status " + (open ? KIND_TONE[note.kind] : "neutral")}>{open ? KIND_LABEL[note.kind] : note.resolved?.replacedBy ? "Edited" : note.resolved ? "Resolved" : KIND_LABEL[note.kind]}</span>
          {note.unattended && <span>· Unattended</span>}
        </div>
        <p className="nb-note-text">{note.text}</p>
        <div className="nb-meta">
          {note.topic && !inTopic && <button type="button" className="studio-meta-chip nb-chip" title="Shows notes on this topic" onClick={() => pickTopic(note.topic!)}>{note.topic}</button>}
          {note.task && (note.task.id ? (
            <button type="button" className="studio-meta-chip nb-chip" title="Opens the task" onClick={() => openTask(note.task!.id!)}><ListChecks size={13} aria-hidden="true" />{note.task.title}</button>
          ) : (
            <span className="studio-meta-chip nb-chip-static"><ListChecks size={13} aria-hidden="true" />{note.task.title}</span>
          ))}
          {note.pr && !inTopic && <PrChip pr={note.pr} searchFor={searchFor} />}
          {note.branch && !inTopic && <BranchChip branch={note.branch} searchFor={searchFor} />}
          {note.commit && <button type="button" className="studio-meta-chip nb-chip" title="Finds notes on this commit" onClick={() => searchFor(note.commit!)}><GitCommitHorizontal size={13} aria-hidden="true" /><code>{shortCommit(note.commit)}</code></button>}
          {artifact ? <button type="button" className="studio-meta-chip nb-chip" onClick={artifact.open}><Paperclip size={13} aria-hidden="true" />{artifact.name}</button> :
            note.artifact && <span className="studio-meta-chip nb-chip-static" title={note.artifact}><Paperclip size={13} aria-hidden="true" />{note.artifact.split(/[\\/]/).pop()}</span>}
        </div>
        {note.resolved && !note.resolved.replacedBy && (
          <p className="nb-quiet">{"Resolved by " + note.resolved.by + " · " + dateLabel(Date.parse(note.resolved.at) || 0) + (note.resolved.reason ? " · " + note.resolved.reason : "")}</p>
        )}
        {note.historical && <p className="nb-quiet">In history</p>}
        <div className="nb-actions">
          {hasHistory(note) && (
            <button type="button" className="studio-link-btn" aria-expanded={historyOpen} title={historyOpen ? "Hide history" : "Show history"} onClick={() => setHistoryOpen(!historyOpen)}>
              <History size={14} aria-hidden="true" />{historyOpen ? "Hide history" : "Show history"}
            </button>
          )}
          {open && <button type="button" className="studio-link-btn" onClick={() => edit(note)}><Pencil size={14} aria-hidden="true" />Edit</button>}
          {open && !resolving && <button type="button" className="studio-link-btn" onClick={() => setResolving(true)}><Check size={14} aria-hidden="true" />Resolve</button>}
        </div>
        {resolving && (
          <form className="nb-resolve" onSubmit={submit}>
            <input type="text" value={reason} maxLength={200} placeholder="Add a reason…" aria-label="Reason" onChange={(e) => setReason(e.target.value)} autoFocus />
            <button type="submit" className="studio-btn-primary" disabled={busy}>{busy ? "Resolving…" : "Resolve"}</button>
            <button type="button" className="studio-pill-btn" onClick={() => { setResolving(false); setProblem(""); }}>Cancel</button>
            {problem && <p className="nb-form-error" role="alert">{problem}</p>}
          </form>
        )}
        {historyOpen && <Revisions project={projectId} id={note.id} />}
      </div>
    </div>
  );
}

function Revisions({ project, id }: { project: string; id: string }) {
  const [cursor, setCursor] = useState<string>();
  const [page, setPage] = useState<NotebookPage>();
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    window.botkins.projectNotebook(project, { history: id, cursor }).then(
      next => { if (live) setPage(prev => ({ ...next, notes: appendNotes(prev?.notes ?? [], next.notes) })); },
      e => { if (live) setError(clean(e)); },
    );
    return () => { live = false; };
  }, [project, id, cursor]);
  return <>
    <ol className="nb-history" aria-label="Versions, newest first">
      {page?.notes.map(v => <li key={v.id} className={v.id === id ? "current" : undefined}>
        <span className="nb-quiet">{v.by} · {new Date(v.at).toLocaleString()}</span>
        <span>{v.text}</span>
      </li>)}
    </ol>
    {error ? <p role="alert">{error}</p> : !page || (!!cursor && cursor === page.next) ? <Skeleton rows={1} lines={2} label="Loading history" /> :
      page.next && <button className="studio-link-btn" type="button" onClick={() => setCursor(page.next)}>Older versions</button>}
  </>;
}

function NoteComposer({ composer, topics, change, save, cancel }: { composer: Composer; topics: string[]; change: (c: Composer) => void; save: (e: FormEvent) => void; cancel: () => void }) {
  const { draft } = composer;
  const set = (patch: Partial<NoteDraft>) => change({ ...composer, draft: { ...draft, ...patch }, error: undefined });
  const [links, setLinks] = useState(() => !!(draft.branch || draft.pr || draft.commit || draft.artifact));
  const left = NOTE_MAX - draft.text.trim().length;
  return (
    <form className="studio-card nb-composer" aria-label={composer.replaces ? "Edit note" : "Add note"} onSubmit={save}>
      <div className="nb-composer-head">
        <h2 className="studio-section-head nb-section-title">{composer.replaces ? "Edit note" : "Add note"}</h2>
        {composer.replaces && <small className="nb-quiet">The edit replaces the note. The earlier version stays in its history.</small>}
      </div>
      <div className="nb-switch nb-kinds" role="radiogroup" aria-label="Kind">
        {KIND_CHOICES.map((k) => (
          <button key={k.value} type="button" role="radio" aria-checked={draft.kind === k.value} onClick={() => set({ kind: k.value })}>{k.label}</button>
        ))}
      </div>
      <label className="nb-field wide">
        <span>Note</span>
        <textarea aria-label="Note" value={draft.text} rows={3} maxLength={NOTE_MAX + 50} autoFocus onChange={(e) => set({ text: e.target.value })} />
        <small className={"nb-count" + (left < 0 ? " over" : "")} aria-live="polite">{left} left</small>
      </label>
      <label className="nb-field wide">
        <span>Topic</span>
        <input type="text" value={draft.topic} maxLength={TOPIC_MAX} placeholder="Route map" list="nb-topics" onChange={(e) => set({ topic: e.target.value })} />
        <datalist id="nb-topics">{topics.map((t) => <option key={t} value={t} />)}</datalist>
      </label>
      {links ? (
        <div className="nb-link-fields">
          <label className="nb-field"><span>Branch</span><input type="text" value={draft.branch} onChange={(e) => set({ branch: e.target.value })} /></label>
          <label className="nb-field"><span>Pull request</span><input type="text" value={draft.pr} placeholder="42 or a link" onChange={(e) => set({ pr: e.target.value })} /></label>
          <label className="nb-field"><span>Commit</span><input type="text" value={draft.commit} onChange={(e) => set({ commit: e.target.value })} /></label>
          <label className="nb-field"><span>Artifact</span><input type="text" value={draft.artifact} onChange={(e) => set({ artifact: e.target.value })} /></label>
        </div>
      ) : (
        <button type="button" className="studio-link-btn nb-add-links" onClick={() => setLinks(true)}><Plus size={14} aria-hidden="true" />Branch, PR or artifact</button>
      )}
      <label className="nb-check">
        <input type="checkbox" checked={draft.suggestWiki} onChange={(e) => set({ suggestWiki: e.target.checked })} />
        <span>Suggest for the wiki<small className="nb-quiet">It shows beside the project's wiki. Nothing is published until you edit the page.</small></span>
      </label>
      {composer.error && <p className="nb-form-error" role="alert">{composer.error}</p>}
      <div className="nb-composer-actions">
        <button type="button" className="studio-pill-btn" onClick={cancel}>Cancel</button>
        <button type="submit" className="studio-btn-primary" disabled={composer.saving || !draft.text.trim()}>{composer.saving ? "Saving…" : composer.replaces ? "Save edit" : "Add note"}</button>
      </div>
    </form>
  );
}
