import { useCallback, useEffect, useMemo, useState } from "react";
import { ArrowLeft, ChevronRight, Plus, RotateCw, Search, Trash2, Users } from "lucide-react";
import type {
  Bot,
  MemoryExplainEntry,
  PeopleEntityKind,
  PeopleListView,
  PersonFact,
  PersonPage,
  PersonSummary,
  Preferences,
  State,
} from "./types";
import { useAsk } from "./Pages";
import { Group, Row, errorText } from "./SettingsRows";
import { UpdateHost } from "./UpdateHost";
import "./integrations.css";

const api = window.botkins;

type ShareMode = NonNullable<Preferences["continuityShare"]>;

const SHARE_CHOICES: { value: ShareMode; label: string }[] = [
  { value: "off", label: "Off (each bot keeps its own)" },
  { value: "people", label: "People and groups only" },
  { value: "all", label: "All non-sensitive memory" },
];

function formatSource(source: PersonFact["source"] | undefined): string {
  if (!source) return "Unknown source";
  if (source.type === "chat") {
    const title = source.chatTitle ? `"${source.chatTitle}"` : "chat";
    return source.status === "missing" ? `Chat ${title} (message removed)` : `Chat ${title}`;
  }
  return source.note || source.type;
}

function formatWhen(ms: number | undefined): string {
  if (!ms || !Number.isFinite(ms)) return "";
  try {
    return new Date(ms).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
  } catch {
    return "";
  }
}

function groupPeopleItems(items: PersonSummary[]) {
  const people = items.filter((i) => i.kind === "person");
  const groups = items.filter((i) => i.kind === "group");
  const sections: { key: string; title: string; items: PersonSummary[] }[] = [];
  const close = people.filter((i) => i.closenessTier === "Close");
  const regular = people.filter((i) => i.closenessTier === "Regular");
  const occasional = people.filter((i) => i.closenessTier === "Occasional");
  if (close.length) sections.push({ key: "close", title: `Close (${close.length})`, items: close });
  if (regular.length) sections.push({ key: "regular", title: `Regular (${regular.length})`, items: regular });
  if (occasional.length) sections.push({ key: "occasional", title: `Occasional (${occasional.length})`, items: occasional });
  if (groups.length) sections.push({ key: "groups", title: `Groups (${groups.length})`, items: groups });
  return sections;
}

export default function PeopleSettings({
  state,
  bots,
  share,
  onShareChange,
}: {
  state: State;
  bots: Bot[];
  share: ShareMode;
  onShareChange: (next: ShareMode) => Promise<void> | void;
}) {
  const remote = state.remote?.using;
  const supported = !remote || !!remote.capabilities?.includes("people-graph-v1");
  const dialogs = useAsk();

  const [list, setList] = useState<PeopleListView | null>(null);
  const [kindFilter, setKindFilter] = useState<"all" | PeopleEntityKind>("all");
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [note, setNote] = useState("");

  // One tap deeper: selected person or group page.
  const [selected, setSelected] = useState<{ kind: PeopleEntityKind; slug: string } | null>(null);
  const [page, setPage] = useState<PersonPage | null>(null);
  const [pageLoading, setPageLoading] = useState(false);

  // Add-new inline form.
  const [adding, setAdding] = useState(false);
  const [newKind, setNewKind] = useState<PeopleEntityKind>("person");
  const [newName, setNewName] = useState("");
  const [newAliases, setNewAliases] = useState("");
  const [newRelation, setNewRelation] = useState("");
  const [newFact, setNewFact] = useState("");
  const [newIsChild, setNewIsChild] = useState(false);

  // Detail-page edit, merge, add-fact, supersede-fact, and "Why do you think this?" explain state.
  const [editingMeta, setEditingMeta] = useState(false);
  const [editName, setEditName] = useState("");
  const [editAliases, setEditAliases] = useState("");
  const [editRelation, setEditRelation] = useState("");
  const [editSummary, setEditSummary] = useState("");
  const [editIsChild, setEditIsChild] = useState(false);
  const [addFactText, setAddFactText] = useState("");
  const [editingFactId, setEditingFactId] = useState<string | null>(null);
  const [editingFactText, setEditingFactText] = useState("");
  const [mergeTarget, setMergeTarget] = useState("");
  const [explainById, setExplainById] = useState<Record<string, MemoryExplainEntry[]>>({});

  const botNameById = useMemo(() => new Map(bots.map((b) => [b.id, b.name])), [bots]);

  const loadList = useCallback(async () => {
    if (!supported) return;
    setLoading(true);
    setError("");
    try {
      const data = await api.peopleList({ kind: kindFilter, query: query.trim() || undefined });
      setList(data);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setLoading(false);
    }
  }, [supported, kindFilter, query]);

  const loadPage = useCallback(
    async (kind: PeopleEntityKind, slug: string) => {
      if (!supported) return;
      setPageLoading(true);
      setError("");
      try {
        const data = await api.peopleRead(kind, slug);
        setPage(data);
        setEditName(data.name ?? "");
        setEditAliases((data.aliases ?? []).join(", "));
        setEditRelation(data.relation ?? "");
        setEditSummary(data.summary ?? "");
        setEditIsChild(Boolean(data.isChild));
      } catch (e) {
        setError(errorText(e));
      } finally {
        setPageLoading(false);
      }
    },
    [supported],
  );

  useEffect(() => {
    void loadList();
  }, [loadList]);

  useEffect(() => {
    if (!selected) {
      setPage(null);
      setEditingMeta(false);
      setEditingFactId(null);
      setExplainById({});
      setMergeTarget("");
      return;
    }
    void loadPage(selected.kind, selected.slug);
  }, [selected, loadPage]);

  if (!supported && remote) {
    return <UpdateHost name={remote.name} what="manage People from here" hostId={remote.id} />;
  }

  async function createEntry() {
    if (!newName.trim()) {
      setError("Enter a name first.");
      return;
    }
    setBusy(true);
    setError("");
    setNote("");
    try {
      const res = await api.peopleSave({
        kind: newKind,
        name: newName.trim(),
        aliases: newAliases
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
        relation: newRelation.trim(),
        isChild: newKind === "person" ? newIsChild : false,
        fact: newFact.trim() || undefined,
      });
      setAdding(false);
      setNewName("");
      setNewAliases("");
      setNewRelation("");
      setNewFact("");
      setNewIsChild(false);
      setNote(`Saved ${res.slug}.`);
      await loadList();
      setSelected({ kind: res.kind, slug: res.slug });
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  async function saveMetadata() {
    if (!selected || !page?.found) return;
    setBusy(true);
    setError("");
    setNote("");
    try {
      const nextSummary = editSummary.trim();
      await api.peopleSave({
        kind: selected.kind,
        slug: selected.slug,
        name: editName.trim() || page.name,
        aliases: editAliases
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
        relation: editRelation.trim(),
        ...(nextSummary !== (page.summary ?? "").trim() ? { summary: nextSummary } : {}),
        isChild: selected.kind === "person" ? editIsChild : false,
      });
      setEditingMeta(false);
      setNote("Details saved.");
      await Promise.all([loadPage(selected.kind, selected.slug), loadList()]);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  async function addFact() {
    if (!selected || !addFactText.trim()) return;
    setBusy(true);
    setError("");
    setNote("");
    try {
      await api.peopleSave({
        kind: selected.kind,
        slug: selected.slug,
        fact: addFactText.trim(),
      });
      setAddFactText("");
      setNote("Fact added.");
      await Promise.all([loadPage(selected.kind, selected.slug), loadList()]);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  async function saveSupersedeFact(fact: PersonFact) {
    if (!selected || !editingFactText.trim()) return;
    setBusy(true);
    setError("");
    setNote("");
    try {
      await api.peopleSave({
        kind: selected.kind,
        slug: selected.slug,
        fact: editingFactText.trim(),
        replaces: fact.id,
      });
      setEditingFactId(null);
      setEditingFactText("");
      setNote("Fact updated with history preserved.");
      await Promise.all([loadPage(selected.kind, selected.slug), loadList()]);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  async function toggleExplain(factId: string) {
    if (explainById[factId]) {
      setExplainById((prev) => {
        const next = { ...prev };
        delete next[factId];
        return next;
      });
      return;
    }
    setError("");
    try {
      const res = await api.peopleExplain({ id: factId });
      setExplainById((prev) => ({ ...prev, [factId]: res.entries ?? [] }));
    } catch (e) {
      setError(errorText(e));
    }
  }

  async function forgetFact(fact: PersonFact) {
    if (!selected) return;
    const ok = await dialogs.ask({
      title: "Forget this fact?",
      body: `Remove "${fact.text.slice(0, 140)}" from this page and future prompts.`,
      confirm: "Forget",
      danger: true,
    });
    if (!ok) return;
    setBusy(true);
    setError("");
    setNote("");
    try {
      await api.peopleForgetFact(fact.id);
      setNote("Fact forgotten.");
      await Promise.all([loadPage(selected.kind, selected.slug), loadList()]);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  async function mergeCurrent() {
    if (!selected || !mergeTarget || !page?.found) return;
    const targetItem = list?.items.find((i) => i.kind === selected.kind && i.slug === mergeTarget);
    const ok = await dialogs.ask({
      title: `Merge ${page.name} into ${targetItem?.name ?? mergeTarget}?`,
      body: `All facts and aliases from ${page.name} will move into ${targetItem?.name ?? mergeTarget}, and ${page.name} will become an alias.`,
      confirm: "Merge",
    });
    if (!ok) return;
    setBusy(true);
    setError("");
    setNote("");
    try {
      await api.peopleMerge({ kind: selected.kind, sourceSlug: selected.slug, targetSlug: mergeTarget });
      setNote(`Merged into ${targetItem?.name ?? mergeTarget}.`);
      setSelected({ kind: selected.kind, slug: mergeTarget });
      await loadList();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  async function deletePage() {
    if (!selected || !page?.found) return;
    const ok = await dialogs.ask({
      title: `Delete ${page.name}?`,
      body: `Remove ${page.name} from your People index and bot prompts immediately.`,
      confirm: "Delete",
      danger: true,
    });
    if (!ok) return;
    setBusy(true);
    setError("");
    setNote("");
    try {
      await api.peopleDelete(selected.kind, selected.slug);
      setSelected(null);
      setNote(`Deleted ${page.name}.`);
      await loadList();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  async function erasePage() {
    if (!selected || !page?.found) return;
    const ok = await dialogs.ask({
      title: `Erase ${page.name} permanently?`,
      body: `Permanently scrub ${page.name} from all pages, daily logs, prompts, and undo copies. Affected open chats will restart, and background upkeep will not re-learn these facts.`,
      confirm: "Erase permanently",
      danger: true,
    });
    if (!ok) return;
    setBusy(true);
    setError("");
    setNote("");
    try {
      await api.peopleErase({ kind: selected.kind, slug: selected.slug });
      setSelected(null);
      setNote(`Erased ${page.name} permanently.`);
      await loadList();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  // ── Detail view (one tap deeper) ──
  if (selected) {
    const mergeChoices = (list?.items ?? []).filter((i) => i.kind === selected.kind && i.slug !== selected.slug);
    return (
      <div className="set-stack">
        <div className="set-toolbar" style={{ justifyContent: "space-between" }}>
          <button type="button" className="btn" onClick={() => setSelected(null)}>
            <ArrowLeft size={14} /> People
          </button>
          <div style={{ display: "flex", gap: 8 }}>
            <button
              type="button"
              className="btn"
              disabled={busy || !page?.found}
              onClick={() => setEditingMeta((v) => !v)}
            >
              {editingMeta ? "Close edit" : "Edit details"}
            </button>
            <button
              type="button"
              className="btn btn-danger"
              disabled={busy || !page?.found}
              onClick={() => void deletePage()}
            >
              <Trash2 size={14} /> Delete…
            </button>
          </div>
        </div>

        {error && <p className="field-error" role="alert">{error}</p>}
        {note && <p className="field-note" role="status">{note}</p>}

        {pageLoading && !page && <p className="muted">Loading page…</p>}

        {page && !page.found && (
          <Group title="Not found">
            <div className="set-row">
              <p className="muted">This page is no longer in your graph.</p>
            </div>
          </Group>
        )}

        {page?.found && (
          <>
            <Group title={page.name ?? selected.slug}>
              <div className="set-row stacked" style={{ gap: 6 }}>
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                  <span className="count-badge">{page.kind === "group" ? "Group" : "Person"}</span>
                  {page.closenessTier && <span className="count-badge">{page.closenessTier}</span>}
                  {page.relation && <span className="muted">{page.relation}</span>}
                  {page.isChild && <span className="count-badge">Child (name and relation only in prompts)</span>}
                </div>
                {!!page.aliases?.length && (
                  <p className="muted" style={{ margin: 0 }}>Aliases: {page.aliases.join(", ")}</p>
                )}
                {page.summary && <p style={{ margin: 0 }}>{page.summary}</p>}
                <p className="muted" style={{ margin: 0 }}>
                  {page.lastSeen ? `Last seen ${formatWhen(page.lastSeen)} · ` : ""}
                  {page.facts?.length ?? 0} {(page.facts?.length ?? 0) === 1 ? "fact" : "facts"}
                  {page.bots?.length ? ` · Learned by ${page.bots.map((id) => botNameById.get(id) ?? id).join(", ")}` : ""}
                </p>
              </div>

              {editingMeta && (
                <div className="set-row stacked" style={{ gap: 10 }}>
                  <label className="field-label">
                    Name
                    <input value={editName} onChange={(e) => setEditName(e.target.value)} />
                  </label>
                  <label className="field-label">
                    Aliases (comma-separated)
                    <input value={editAliases} onChange={(e) => setEditAliases(e.target.value)} placeholder="Nicknames or short names" />
                  </label>
                  <label className="field-label">
                    Relation
                    <input value={editRelation} onChange={(e) => setEditRelation(e.target.value)} placeholder="partner, coworker, friend, book club" />
                  </label>
                  <label className="field-label">
                    One-line summary (up to 80 chars)
                    <input value={editSummary} maxLength={80} onChange={(e) => setEditSummary(e.target.value)} />
                  </label>
                  {selected.kind === "person" && (
                    <label style={{ display: "flex", alignItems: "center", gap: 8 }}>
                      <input type="checkbox" checked={editIsChild} onChange={(e) => setEditIsChild(e.target.checked)} />
                      <span>Child (show only name and relation in prompts)</span>
                    </label>
                  )}
                  <div style={{ display: "flex", gap: 8 }}>
                    <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void saveMetadata()}>
                      Save changes
                    </button>
                    <button type="button" className="btn" disabled={busy} onClick={() => setEditingMeta(false)}>
                      Cancel
                    </button>
                  </div>
                </div>
              )}
            </Group>

            <Group title={`Facts (${page.facts?.length ?? 0})`}>
              <div className="set-row" style={{ gap: 8 }}>
                <input
                  style={{ flex: 1 }}
                  value={addFactText}
                  onChange={(e) => setAddFactText(e.target.value)}
                  placeholder={`Add a fact about ${page.name}…`}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      void addFact();
                    }
                  }}
                />
                <button type="button" className="btn btn-primary" disabled={busy || !addFactText.trim()} onClick={() => void addFact()}>
                  Add fact
                </button>
              </div>

              {!(page.facts?.length) && (
                <div className="set-row">
                  <p className="muted" style={{ margin: 0 }}>No facts saved yet.</p>
                </div>
              )}

              {(page.facts ?? []).map((fact) => {
                const explained = explainById[fact.id];
                const isEditingThis = editingFactId === fact.id;
                return (
                  <div key={fact.id} className="set-row stacked" style={{ gap: 6 }}>
                    {isEditingThis ? (
                      <div style={{ display: "flex", gap: 8, width: "100%" }}>
                        <input
                          style={{ flex: 1 }}
                          value={editingFactText}
                          onChange={(e) => setEditingFactText(e.target.value)}
                        />
                        <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void saveSupersedeFact(fact)}>
                          Save
                        </button>
                        <button type="button" className="btn" disabled={busy} onClick={() => setEditingFactId(null)}>
                          Cancel
                        </button>
                      </div>
                    ) : (
                      <p style={{ margin: 0 }}>{fact.text}</p>
                    )}

                    <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", width: "100%" }}>
                      <span className="muted" style={{ fontSize: 12 }}>
                        {Math.round((fact.confidence ?? 0) * 100)}% confidence
                        {fact.sensitivity === "sensitive" ? " · sensitive" : ""}
                        {fact.updatedAt ? ` · ${formatWhen(fact.updatedAt)}` : ""}
                      </span>
                      <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                        <button type="button" className="btn" onClick={() => void toggleExplain(fact.id)}>
                          {explained ? "Hide explanation" : "Why do you think this?"}
                        </button>
                        {!isEditingThis && (
                          <button
                            type="button"
                            className="btn"
                            disabled={busy}
                            onClick={() => {
                              setEditingFactId(fact.id);
                              setEditingFactText(fact.text);
                            }}
                          >
                            Edit
                          </button>
                        )}
                        <button type="button" className="btn" disabled={busy} onClick={() => void forgetFact(fact)}>
                          Forget
                        </button>
                      </div>
                    </div>

                    {explained && (
                      <div className="set-card" style={{ padding: 10, width: "100%" }}>
                        {explained.length === 0 ? (
                          <p className="muted" style={{ margin: 0 }}>No provenance record found.</p>
                        ) : (
                          explained.map((entry) => (
                            <div key={entry.id} style={{ display: "grid", gap: 4 }}>
                              <div style={{ fontSize: 12 }}>
                                <strong>Source:</strong> {formatSource(entry.source)}
                                {entry.source?.excerpt ? `: "${entry.source.excerpt}"` : ""}
                              </div>
                              <div className="muted" style={{ fontSize: 12 }}>
                                Entry {entry.id} · {Math.round(entry.confidence * 100)}% confidence · {entry.by || "recorded"}
                              </div>
                              {entry.chain?.length > 1 && (
                                <div className="muted" style={{ fontSize: 12 }}>
                                  History: {entry.chain.map((step) => step.text).join(" -> ")}
                                </div>
                              )}
                            </div>
                          ))
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </Group>

            {mergeChoices.length > 0 && (
              <Group title="Merge duplicate">
                <div className="set-row" style={{ gap: 8 }}>
                  <select value={mergeTarget} onChange={(e) => setMergeTarget(e.target.value)} style={{ flex: 1 }}>
                    <option value="">Merge {page.name} into…</option>
                    {mergeChoices.map((c) => (
                      <option key={c.slug} value={c.slug}>
                        {c.name} {c.relation ? `(${c.relation})` : ""}
                      </option>
                    ))}
                  </select>
                  <button type="button" className="btn" disabled={busy || !mergeTarget} onClick={() => void mergeCurrent()}>
                    Merge
                  </button>
                </div>
              </Group>
            )}

            <Group title="Permanent erase">
              <Row
                label="Erase permanently"
                help="Scrubs every copy across pages, daily logs, prompts, and undo history, and prevents re-learning."
              >
                {(id, describedBy) => (
                  <button
                    id={id}
                    aria-describedby={describedBy}
                    type="button"
                    className="btn btn-danger"
                    disabled={busy}
                    onClick={() => void erasePage()}
                  >
                    Erase…
                  </button>
                )}
              </Row>
            </Group>
          </>
        )}
      </div>
    );
  }

  // ── Top-level grouped People & Groups list ──
  const sections = groupPeopleItems(list?.items ?? []);

  return (
    <div className="set-stack">
      <Group title="Sharing across your bots">
        <Row
          label="Share across your bots"
          help="Off by default. Sensitive facts and children's details are never shared. Nothing is ever exposed to team members."
        >
          {(id, describedBy) => (
            <select
              id={id}
              aria-describedby={describedBy}
              aria-label="Share across your bots"
              value={share}
              onChange={(e) => void onShareChange(e.target.value as ShareMode)}
            >
              {SHARE_CHOICES.map((c) => (
                <option key={c.value} value={c.value}>{c.label}</option>
              ))}
            </select>
          )}
        </Row>
      </Group>

      <div className="set-toolbar" style={{ gap: 8, flexWrap: "wrap", justifyContent: "space-between" }}>
        <div style={{ display: "flex", gap: 6, alignItems: "center", flex: 1, minWidth: 200 }}>
          <label className="set-search" style={{ flex: 1 }}>
            <Search size={14} aria-hidden="true" />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search people, aliases, or groups"
              aria-label="Search people and groups"
            />
          </label>
          <select
            aria-label="Filter kind"
            value={kindFilter}
            onChange={(e) => setKindFilter(e.target.value as "all" | PeopleEntityKind)}
          >
            <option value="all">All ({list?.total ?? 0})</option>
            <option value="person">People ({list?.peopleCount ?? 0})</option>
            <option value="group">Groups ({list?.groupsCount ?? 0})</option>
          </select>
        </div>
        <div style={{ display: "flex", gap: 6 }}>
          <button type="button" className="btn" aria-label="Refresh people" onClick={() => void loadList()} disabled={loading}>
            <RotateCw size={14} />
          </button>
          <button type="button" className="btn btn-primary" onClick={() => setAdding((v) => !v)}>
            <Plus size={14} /> Add
          </button>
        </div>
      </div>

      {error && <p className="field-error" role="alert">{error}</p>}
      {note && <p className="field-note" role="status">{note}</p>}

      {adding && (
        <Group title="Add person or group">
          <div className="set-row stacked" style={{ gap: 8 }}>
            <div style={{ display: "flex", gap: 8 }}>
              <select value={newKind} onChange={(e) => setNewKind(e.target.value as PeopleEntityKind)}>
                <option value="person">Person</option>
                <option value="group">Group</option>
              </select>
              <input
                style={{ flex: 1 }}
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                placeholder={newKind === "group" ? "Group name" : "Person's name"}
              />
            </div>
            <input
              value={newAliases}
              onChange={(e) => setNewAliases(e.target.value)}
              placeholder="Aliases or nicknames (comma-separated)"
            />
            <input
              value={newRelation}
              onChange={(e) => setNewRelation(e.target.value)}
              placeholder={newKind === "group" ? "Group type (book club, team…)" : "Relation (partner, coworker, friend…)"}
            />
            <input
              value={newFact}
              onChange={(e) => setNewFact(e.target.value)}
              placeholder="Optional first fact to remember"
            />
            {newKind === "person" && (
              <label style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <input type="checkbox" checked={newIsChild} onChange={(e) => setNewIsChild(e.target.checked)} />
                <span>Child (show only name and relation in prompts)</span>
              </label>
            )}
            <div style={{ display: "flex", gap: 8 }}>
              <button type="button" className="btn btn-primary" disabled={busy || !newName.trim()} onClick={() => void createEntry()}>
                Save
              </button>
              <button type="button" className="btn" disabled={busy} onClick={() => setAdding(false)}>
                Cancel
              </button>
            </div>
          </div>
        </Group>
      )}

      {loading && !list && <p className="muted">Loading people…</p>}

      {!loading && sections.length === 0 && (
        <Group title="People and groups">
          <div className="set-row" style={{ gap: 10 }}>
            <Users size={18} aria-hidden="true" />
            <div>
              <div style={{ fontWeight: 500 }}>No people or groups yet</div>
              <div className="muted">As you chat with your bots, or add people above, they appear here ranked by closeness.</div>
            </div>
          </div>
        </Group>
      )}

      {sections.map((sec) => (
        <Group key={sec.key} title={sec.title}>
          {sec.items.map((item) => {
            const subParts = [];
            if (item.aliases.length) subParts.push(`aka ${item.aliases.join(", ")}`);
            if (item.relation) subParts.push(item.relation);
            subParts.push(`${item.factCount} ${item.factCount === 1 ? "fact" : "facts"}`);
            if (item.lastSeen) subParts.push(formatWhen(item.lastSeen));
            return (
              <button
                key={`${item.kind}:${item.slug}`}
                type="button"
                className="set-row"
                style={{ width: "100%", textAlign: "left", cursor: "pointer", background: "transparent", border: "none" }}
                onClick={() => setSelected({ kind: item.kind, slug: item.slug })}
              >
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontWeight: 500 }}>{item.name}</div>
                  <div className="muted" style={{ fontSize: 12 }}>{subParts.join(" · ")}</div>
                </div>
                <span className="count-badge">{item.closenessTier}</span>
                <ChevronRight size={15} aria-hidden="true" />
              </button>
            );
          })}
        </Group>
      ))}
    </div>
  );
}
