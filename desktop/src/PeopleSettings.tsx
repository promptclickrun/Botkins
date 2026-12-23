import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { ArrowLeft, ChevronRight, Plus, RotateCw, Search } from "lucide-react";
import type {
  Bot,
  MemoryExplainEntry,
  PeopleEntityKind,
  PeopleListView,
  PersonFact,
  PersonPage,
  PersonSummary,
  State,
} from "./types";
import { useAsk } from "./Pages";
import { EmptyRow, Group, More, Row, errorText } from "./SettingsRows";
import { UpdateHost } from "./UpdateHost";
import "./integrations.css";

const api = window.botkins;

function formatSource(source: PersonFact["source"] | undefined): string {
  if (!source) return "Unknown source";
  if (source.type === "chat") {
    const title = source.chatTitle ? `"${source.chatTitle}"` : "chat";
    return source.status === "missing" ? `Chat ${title} (message removed)` : `Chat ${title}`;
  }
  return source.note || source.type;
}

const sure = (confidence: number | undefined) => `${Math.round((confidence ?? 0) * 100)}% sure`;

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
  sharing,
}: {
  state: State;
  bots: Bot[];
  /** Share across your bots, drawn at the end of the list (src/Preferences.tsx SharingRow). */
  sharing: ReactNode;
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
      setNote("Saved. The earlier version is under Why.");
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
      body: `"${fact.text.slice(0, 140)}" goes from this page and from what your bots read.`,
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
      body: `Everything about ${page.name} moves to ${targetItem?.name ?? mergeTarget}, and ${page.name} becomes one of its other names.`,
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
      body: `${page.name} goes from People and from what your bots read, right away.`,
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
      body: `Every copy goes from pages, daily logs, prompts and undo history. Open chats that used it restart, and bots don't learn it again. You can't undo this.`,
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
        {dialogs.node}
        <div className="set-toolbar" style={{ justifyContent: "space-between" }}>
          <button type="button" className="set-button" onClick={() => setSelected(null)}>
            <ArrowLeft size={14} /> People
          </button>
          <div>
            <button
              type="button"
              className="set-button"
              disabled={busy || !page?.found}
              onClick={() => setEditingMeta((v) => !v)}
            >
              {editingMeta ? "Close edit" : "Edit details"}
            </button>
          </div>
        </div>

        {error && <p className="field-error" role="alert">{error}</p>}
        {note && <p className="field-note" role="status">{note}</p>}

        {pageLoading && !page && <p className="muted">Loading page…</p>}

        {page && !page.found && (
          <Group><EmptyRow>This page isn't here any more.</EmptyRow></Group>
        )}

        {page?.found && (
          <>
            <Group title={page.name ?? selected.slug}>
              <div className="set-row stacked" style={{ gap: 6 }}>
                <p style={{ margin: 0 }}>
                  {[page.relation || (page.kind === "group" ? "Group" : "Person"), page.closenessTier].filter(Boolean).join(" · ")}
                  {page.isChild && " · Child (name and relation only in prompts)"}
                </p>
                {!!page.aliases?.length && (
                  <p className="muted" style={{ margin: 0 }}>Also called {page.aliases.join(", ")}</p>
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
                    Other names
                    <input value={editAliases} onChange={(e) => setEditAliases(e.target.value)} placeholder="Separate with commas" />
                  </label>
                  <label className="field-label">
                    {selected.kind === "group" ? "What kind of group" : "How you know them"}
                    <input value={editRelation} onChange={(e) => setEditRelation(e.target.value)} placeholder={selected.kind === "group" ? "Book club, team" : "Partner, coworker, friend"} />
                  </label>
                  <label className="field-label">
                    In a few words
                    <input value={editSummary} maxLength={80} onChange={(e) => setEditSummary(e.target.value)} />
                  </label>
                  {selected.kind === "person" && (
                    <label style={{ display: "flex", alignItems: "center", gap: 8 }}>
                      <input type="checkbox" checked={editIsChild} onChange={(e) => setEditIsChild(e.target.checked)} />
                      <span>Child (show only name and relation in prompts)</span>
                    </label>
                  )}
                  <div style={{ display: "flex", gap: 8 }}>
                    <button type="button" className="set-button primary" disabled={busy} onClick={() => void saveMetadata()}>
                      Save changes
                    </button>
                    <button type="button" className="set-button" disabled={busy} onClick={() => setEditingMeta(false)}>
                      Cancel
                    </button>
                  </div>
                </div>
              )}
            </Group>

            <Group title="Facts">
              <div className="set-row" style={{ gap: 8 }}>
                <input
                  style={{ flex: 1 }}
                  value={addFactText}
                  onChange={(e) => setAddFactText(e.target.value)}
                  placeholder={`Add a fact about ${page.name}`}
                  aria-label="Add a fact"
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      void addFact();
                    }
                  }}
                />
                <button type="button" className="set-button" disabled={busy || !addFactText.trim()} onClick={() => void addFact()}>
                  Add fact
                </button>
              </div>

              {!(page.facts?.length) && (
                <EmptyRow>No facts yet.</EmptyRow>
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
                          aria-label="Edit fact"
                          value={editingFactText}
                          onChange={(e) => setEditingFactText(e.target.value)}
                        />
                        <button type="button" className="set-button primary" disabled={busy} onClick={() => void saveSupersedeFact(fact)}>
                          Save
                        </button>
                        <button type="button" className="set-button" disabled={busy} onClick={() => setEditingFactId(null)}>
                          Cancel
                        </button>
                      </div>
                    ) : (
                      <p style={{ margin: 0 }}>{fact.text}</p>
                    )}

                    <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", width: "100%" }}>
                      <span className="muted" style={{ fontSize: 12 }}>
                        {[fact.updatedAt ? formatWhen(fact.updatedAt) : "", fact.sensitivity === "sensitive" ? "sensitive" : ""].filter(Boolean).join(" · ")}
                      </span>
                      <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                        <button type="button" className="set-button" aria-label="Why do you think this?" aria-expanded={!!explained} onClick={() => void toggleExplain(fact.id)}>
                          Why?
                        </button>
                        {!isEditingThis && (
                          <button
                            type="button"
                            className="set-button"
                            disabled={busy}
                            onClick={() => {
                              setEditingFactId(fact.id);
                              setEditingFactText(fact.text);
                            }}
                          >
                            Edit
                          </button>
                        )}
                        <button type="button" className="set-button" disabled={busy} onClick={() => void forgetFact(fact)}>
                          Forget
                        </button>
                      </div>
                    </div>

                    {explained && (
                      <div className="muted" style={{ display: "grid", gap: 4, fontSize: 12, width: "100%" }}>
                        {explained.length === 0 && <span>No source was saved for this. {sure(fact.confidence)}</span>}
                        {explained.map((entry) => (
                          <div key={entry.id} style={{ display: "grid", gap: 4 }}>
                            <span>
                              Learned from: {formatSource(entry.source)}
                              {entry.source?.excerpt ? `, "${entry.source.excerpt}"` : ""}
                            </span>
                            <span>{[sure(entry.confidence), entry.by === "owner" ? "saved by you" : entry.by === "bot" ? "saved by a bot" : entry.by].filter(Boolean).join(" · ")}</span>
                            {entry.chain?.length > 1 && <span>Earlier: {entry.chain.map((step) => step.text).join(" → ")}</span>}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })}
            </Group>

            <More>
              <Group>
                {mergeChoices.length > 0 && (
                  <Row label={page.kind === "group" ? "Merge into another group" : "Merge into another person"}>
                    {(id) => (
                      <>
                        <select id={id} value={mergeTarget} onChange={(e) => setMergeTarget(e.target.value)}>
                          <option value="">Choose…</option>
                          {mergeChoices.map((c) => (
                            <option key={c.slug} value={c.slug}>
                              {c.name} {c.relation ? `(${c.relation})` : ""}
                            </option>
                          ))}
                        </select>
                        <button type="button" className="set-button" disabled={busy || !mergeTarget} onClick={() => void mergeCurrent()}>
                          Merge…
                        </button>
                      </>
                    )}
                  </Row>
                )}
                <Row label="Delete" help="Removes them from People and from what your bots read.">
                  {(id, describedBy) => (
                    <button id={id} aria-describedby={describedBy} type="button" className="set-button danger" disabled={busy} onClick={() => void deletePage()}>
                      Delete…
                    </button>
                  )}
                </Row>
                <Row
                  label="Erase permanently"
                  help="Also clears every copy in pages, daily logs, prompts and undo history, and bots don't learn it again."
                >
                  {(id, describedBy) => (
                    <button
                      id={id}
                      aria-describedby={describedBy}
                      type="button"
                      className="set-button danger"
                      disabled={busy}
                      onClick={() => void erasePage()}
                    >
                      Erase…
                    </button>
                  )}
                </Row>
              </Group>
            </More>
          </>
        )}
      </div>
    );
  }

  // ── Top-level grouped People & Groups list ──
  const sections = groupPeopleItems(list?.items ?? []);
  const nobody = !!list && !list.total && !query.trim() && kindFilter === "all";

  return (
    <div className="set-stack">
      {dialogs.node}
      {/* Nobody yet, and nothing searched for: the empty line below is enough. */}
      {!nobody && (
        <div className="set-toolbar" style={{ gap: 8, flexWrap: "wrap", justifyContent: "space-between" }}>
          <div style={{ display: "flex", gap: 6, alignItems: "center", flex: 1, minWidth: 200 }}>
            <label className="set-search" style={{ flex: 1 }}>
              <Search size={14} aria-hidden="true" />
              <input
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search people"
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
            <button type="button" className="set-button" aria-label="Refresh people" title="Refresh" onClick={() => void loadList()} disabled={loading}>
              <RotateCw size={14} />
            </button>
            <button type="button" className="set-button" aria-expanded={adding} onClick={() => setAdding((v) => !v)}>
              <Plus size={14} /> Add
            </button>
          </div>
        </div>
      )}

      {error && <p className="field-error" role="alert">{error}</p>}
      {note && <p className="field-note" role="status">{note}</p>}

      {adding && (
        <Group title="Add person or group">
          <div className="set-row stacked" style={{ gap: 8 }}>
            <div style={{ display: "flex", gap: 8 }}>
              <select aria-label="Person or group" value={newKind} onChange={(e) => setNewKind(e.target.value as PeopleEntityKind)}>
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
              placeholder="Other names, separated with commas"
            />
            <input
              value={newRelation}
              onChange={(e) => setNewRelation(e.target.value)}
              placeholder={newKind === "group" ? "What kind of group: book club, team" : "How you know them: partner, coworker, friend"}
            />
            <input
              value={newFact}
              onChange={(e) => setNewFact(e.target.value)}
              placeholder="First fact, optional"
            />
            {newKind === "person" && (
              <label style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <input type="checkbox" checked={newIsChild} onChange={(e) => setNewIsChild(e.target.checked)} />
                <span>Child (show only name and relation in prompts)</span>
              </label>
            )}
            <div style={{ display: "flex", gap: 8 }}>
              <button type="button" className="set-button primary" disabled={busy || !newName.trim()} onClick={() => void createEntry()}>
                Save
              </button>
              <button type="button" className="set-button" disabled={busy} onClick={() => setAdding(false)}>
                Cancel
              </button>
            </div>
          </div>
        </Group>
      )}

      {loading && !list && <p className="muted">Loading people…</p>}

      {nobody && !adding && (
        <Group><EmptyRow action={<button type="button" className="set-button" onClick={() => setAdding(true)}>Add</button>}>No one yet. People your bots learn about show up here.</EmptyRow></Group>
      )}
      {!loading && list && !nobody && sections.length === 0 && <Group><EmptyRow>No matches.</EmptyRow></Group>}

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
                className="set-row set-row-link"
                onClick={() => setSelected({ kind: item.kind, slug: item.slug })}
              >
                <span className="set-label"><span>{item.name}</span><small>{subParts.join(" · ")}</small></span>
                <ChevronRight size={15} aria-hidden="true" />
              </button>
            );
          })}
        </Group>
      ))}

      <Group>{sharing}</Group>
    </div>
  );
}
