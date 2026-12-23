import { router, useLocalSearchParams } from "expo-router";
import { useCallback, useEffect, useState } from "react";
import { Alert, View } from "react-native";
import type { MemoryExplainEntry, PeopleEntityKind, PersonFact, PersonPage as PersonPageData } from "@/link/types";
import { useCapability } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { Badge, Button, EmptyState, Field, Group, Label, Loading, More, Page, radius, Row, space, T, useTheme } from "@/ui";

const PEOPLE_CAP = "people-graph-v1";

function formatSource(source: PersonFact["source"] | undefined): string {
  if (!source) return "Unknown source";
  if (source.type === "chat") {
    const title = source.chatTitle ? `"${source.chatTitle}"` : "chat";
    return source.status === "missing" ? `Chat ${title} (removed)` : `Chat ${title}`;
  }
  return source.note || source.type;
}

const sure = (confidence: number | undefined) => Math.round((confidence ?? 0) * 100) + "% sure";

export default function PersonPage() {
  const { slug = "", kind: rawKind = "person" } = useLocalSearchParams<{ slug: string; kind?: string }>();
  const kind: PeopleEntityKind = rawKind === "group" ? "group" : "person";
  const { colors } = useTheme();
  const hasPeopleGraph = useCapability(PEOPLE_CAP);

  const [page, setPage] = useState<PersonPageData | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);

  const [editingMeta, setEditingMeta] = useState(false);
  const [editName, setEditName] = useState("");
  const [editAliases, setEditAliases] = useState("");
  const [editRelation, setEditRelation] = useState("");
  const [editSummary, setEditSummary] = useState("");

  const [newFact, setNewFact] = useState("");
  const [editingFactId, setEditingFactId] = useState<string | null>(null);
  const [editingFactText, setEditingFactText] = useState("");
  const [explainById, setExplainById] = useState<Record<string, MemoryExplainEntry[]>>({});

  const load = useCallback(async () => {
    if (!hasPeopleGraph || !slug) return;
    setLoading(true);
    try {
      const data = await api.peopleRead(kind, String(slug));
      setPage(data);
      setEditName(data.name ?? "");
      setEditAliases((data.aliases ?? []).join(", "));
      setEditRelation(data.relation ?? "");
      setEditSummary(data.summary ?? "");
    } finally {
      setLoading(false);
    }
  }, [hasPeopleGraph, kind, slug]);

  useEffect(() => {
    void load();
  }, [load]);

  async function saveMetadata() {
    if (!page?.found || !page.slug) return;
    setBusy(true);
    try {
      const nextSummary = editSummary.trim();
      const res = await attempt(
        api.peopleSave({
          kind,
          slug: page.slug,
          name: editName.trim() || page.name,
          aliases: editAliases
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean),
          relation: editRelation.trim(),
          ...(nextSummary !== (page.summary ?? "").trim() ? { summary: nextSummary } : {}),
        }),
        "Saved",
      );
      if (res) {
        setEditingMeta(false);
        await load();
      }
    } finally {
      setBusy(false);
    }
  }

  async function addFact() {
    if (!page?.found || !page.slug || !newFact.trim()) return;
    setBusy(true);
    try {
      const res = await attempt(api.peopleSave({ kind, slug: page.slug, fact: newFact.trim() }), "Fact added");
      if (res) {
        setNewFact("");
        await load();
      }
    } finally {
      setBusy(false);
    }
  }

  async function saveSupersede(fact: PersonFact) {
    if (!page?.found || !page.slug || !editingFactText.trim()) return;
    setBusy(true);
    try {
      const res = await attempt(
        api.peopleSave({ kind, slug: page.slug, fact: editingFactText.trim(), replaces: fact.id }),
        "Fact updated",
      );
      if (res) {
        setEditingFactId(null);
        setEditingFactText("");
        await load();
      }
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
    const res = await attempt(api.peopleExplain({ id: factId }));
    if (res) {
      setExplainById((prev) => ({ ...prev, [factId]: res.entries ?? [] }));
    }
  }

  function confirmForgetFact(fact: PersonFact) {
    Alert.alert("Forget this fact?", `"${fact.text.slice(0, 140)}" goes from this page and from what your bots read.`, [
      { text: "Cancel", style: "cancel" },
      {
        text: "Forget",
        style: "destructive",
        onPress: () => {
          setBusy(true);
          void attempt(api.peopleForgetFact(fact.id), "Fact forgotten")
            .then(() => load())
            .finally(() => setBusy(false));
        },
      },
    ]);
  }

  function confirmDeletePage() {
    if (!page?.found || !page.slug) return;
    const targetSlug = page.slug;
    const displayName = page.name ?? targetSlug;
    Alert.alert(`Delete ${displayName}?`, `${displayName} goes from People and from what your bots read, right away.`, [
      { text: "Cancel", style: "cancel" },
      {
        text: "Delete",
        style: "destructive",
        onPress: () => {
          setBusy(true);
          void attempt(api.peopleDelete(kind, targetSlug), `Deleted ${displayName}`)
            .then((res) => {
              if (res) router.back();
            })
            .finally(() => setBusy(false));
        },
      },
    ]);
  }

  function confirmErasePage() {
    if (!page?.found || !page.slug) return;
    const targetSlug = page.slug;
    const displayName = page.name ?? targetSlug;
    Alert.alert(
      `Erase ${displayName} permanently?`,
      `Every copy goes from pages, daily logs, prompts and undo history. Open chats that used it restart, and bots don't learn it again. You can't undo this.`,
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Erase permanently",
          style: "destructive",
          onPress: () => {
            setBusy(true);
            void attempt(api.peopleErase({ kind, slug: targetSlug }), `Erased ${displayName}`)
              .then((res) => {
                if (res) router.back();
              })
              .finally(() => setBusy(false));
          },
        },
      ],
    );
  }

  if (!hasPeopleGraph) {
    return (
      <Page title="Person">
        <EmptyState title="Update your computer" text="Update the app on your computer to view People pages." />
      </Page>
    );
  }

  if (loading && !page) {
    return (
      <Page title={String(slug || "Person")}>
        <Loading />
      </Page>
    );
  }

  if (!page || !page.found) {
    return (
      <Page title="Not found">
        <EmptyState title="Page not found" action="Go back" onAction={() => router.back()} />
      </Page>
    );
  }

  return (
    <Page title={page.name ?? String(slug)}>
      <Group>
        <View style={{ padding: space.md, gap: space.sm }}>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
            {kind === "group" && <Badge label="Group" tone="neutral" />}
            {page.closenessTier && <Badge label={page.closenessTier} tone="neutral" />}
            {page.isChild && <Badge label="Child" tone="warning" />}
          </View>
          {!!page.relation && <T variant="body" color="ink2">{page.relation}</T>}
          {!!page.aliases?.length && <T variant="caption" color="ink2">Also called {page.aliases.join(", ")}</T>}
          {!!page.summary && <T variant="body">{page.summary}</T>}
          <Button
            title={editingMeta ? "Close" : "Edit"}
            accessibilityLabel={editingMeta ? "Close editing" : "Edit details"}
            variant="secondary"
            size="sm"
            onPress={() => setEditingMeta((v) => !v)}
          />
        </View>

        {editingMeta && (
          <View style={{ padding: space.md, gap: space.sm, borderTopWidth: 1, borderTopColor: colors.line }}>
            <Field label="Name" value={editName} onChangeText={setEditName} />
            <Field label="Other names" value={editAliases} onChangeText={setEditAliases} placeholder="Separate with commas" />
            <Field label={kind === "group" ? "What kind of group" : "How you know them"} value={editRelation} onChangeText={setEditRelation} />
            <Field label="In a few words" value={editSummary} onChangeText={setEditSummary} />
            <Button title="Save" disabled={busy} onPress={() => void saveMetadata()} />
          </View>
        )}
      </Group>

      <View style={{ marginTop: space.md }}>
        <Label>{`Facts · ${page.facts?.length ?? 0}`}</Label>
        <Group>
          <View style={{ padding: space.md, gap: space.sm }}>
            <Field accessibilityLabel="Add a fact" value={newFact} onChangeText={setNewFact} placeholder={`Add a fact about ${page.name}`} />
            <Button title="Add" accessibilityLabel="Add fact" variant="secondary" size="sm" disabled={busy || !newFact.trim()} onPress={() => void addFact()} />
          </View>

          {!(page.facts?.length) && (
            <View style={{ padding: space.md }}>
              <T variant="caption" color="ink2">No facts saved yet.</T>
            </View>
          )}

          {(page.facts ?? []).map((fact) => {
            const explained = explainById[fact.id];
            const isEditing = editingFactId === fact.id;
            return (
              <View key={fact.id} style={{ padding: space.md, gap: space.sm, borderTopWidth: 1, borderTopColor: colors.line }}>
                {isEditing ? (
                  <View style={{ gap: space.sm }}>
                    <Field label="Update fact" value={editingFactText} onChangeText={setEditingFactText} />
                    <View style={{ flexDirection: "row", gap: space.sm }}>
                      <Button title="Save" size="sm" disabled={busy} onPress={() => void saveSupersede(fact)} />
                      <Button title="Cancel" size="sm" variant="secondary" disabled={busy} onPress={() => setEditingFactId(null)} />
                    </View>
                  </View>
                ) : (
                  <T variant="body">{fact.text}</T>
                )}

                {fact.sensitivity === "sensitive" && <T variant="caption" color="ink2">Sensitive</T>}

                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
                  <Button
                    title={explained ? "Hide" : "Why?"}
                    accessibilityLabel={explained ? "Hide the reason" : "Why do you think this?"}
                    variant="ghost"
                    size="sm"
                    onPress={() => void toggleExplain(fact.id)}
                  />
                  {!isEditing && (
                    <Button
                      title="Edit"
                      variant="ghost"
                      size="sm"
                      disabled={busy}
                      onPress={() => {
                        setEditingFactId(fact.id);
                        setEditingFactText(fact.text);
                      }}
                    />
                  )}
                  <Button title="Forget…" variant="ghost" size="sm" disabled={busy} onPress={() => confirmForgetFact(fact)} />
                </View>

                {explained && (
                  <View style={{ padding: space.sm, borderRadius: radius.sm, backgroundColor: colors.sunken, gap: space.xs }}>
                    {explained.length === 0 ? (
                      <T variant="caption" color="ink2">No source was saved for this. {sure(fact.confidence)}</T>
                    ) : (
                      explained.map((entry) => (
                        <View key={entry.id} style={{ gap: 2 }}>
                          <T variant="caption">
                            Learned from: {formatSource(entry.source)}
                            {entry.source?.excerpt ? `: "${entry.source.excerpt}"` : ""}
                          </T>
                          <T variant="caption" color="ink2">
                            {[sure(entry.confidence), entry.by === "owner" ? "saved by you" : entry.by === "bot" ? "saved by a bot" : entry.by].filter(Boolean).join(" · ")}
                          </T>
                          {entry.chain?.length > 1 && (
                            <T variant="caption" color="ink2">
                              Earlier: {entry.chain.map((s) => s.text).join(", then ")}
                            </T>
                          )}
                        </View>
                      ))
                    )}
                  </View>
                )}
              </View>
            );
          })}
        </Group>
      </View>

      <More>
        <Group>
          <Row title="Delete from People…" subtitle="Removes them from People and from what your bots read" subtitleLines={2} onPress={confirmDeletePage} />
          <Row title="Erase permanently…" subtitle="Also clears every copy in pages, daily logs, prompts and undo history, and bots don't learn it again" subtitleLines={3} tone="danger" onPress={confirmErasePage} />
        </Group>
      </More>
    </Page>
  );
}
