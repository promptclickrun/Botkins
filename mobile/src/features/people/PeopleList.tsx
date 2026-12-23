import { router, useFocusEffect } from "expo-router";
import { useCallback, useMemo, useState } from "react";
import { View } from "react-native";
import type { PeopleEntityKind, PeopleListView, PersonSummary } from "@/link/types";
import { useCapability, usePart, useSettings } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { Button, Chip, EmptyState, Field, Group, Label, Loading, Page, Row, Segmented, space, T } from "@/ui";
import { ChoiceMenu } from "@/features/settings/Chat";
import { SHARE_ITEMS, type ShareMode, SHARING_HELP } from "./sharing";

const PEOPLE_CAP = "people-graph-v1";

const KIND_FILTERS: { value: "all" | PeopleEntityKind; label: string }[] = [
  { value: "all", label: "All" },
  { value: "person", label: "People" },
  { value: "group", label: "Groups" },
];

function groupItems(items: PersonSummary[]) {
  const people = items.filter((i) => i.kind === "person");
  const groups = items.filter((i) => i.kind === "group");
  const sections: { key: string; title: string; items: PersonSummary[] }[] = [];
  const close = people.filter((i) => i.closenessTier === "Close");
  const regular = people.filter((i) => i.closenessTier === "Regular");
  const occasional = people.filter((i) => i.closenessTier === "Occasional");
  if (close.length) sections.push({ key: "close", title: "Close", items: close });
  if (regular.length) sections.push({ key: "regular", title: "Regular", items: regular });
  if (occasional.length) sections.push({ key: "occasional", title: "Now and then", items: occasional });
  if (groups.length) sections.push({ key: "groups", title: "Groups", items: groups });
  return sections;
}

export default function PeopleList() {
  const meta = usePart("meta");
  const settings = useSettings();
  const hasPeopleGraph = useCapability(PEOPLE_CAP);
  const owner = !meta?.you || meta.you.kind === "owner";

  const [list, setList] = useState<PeopleListView | null>(null);
  const [kindFilter, setKindFilter] = useState<"all" | PeopleEntityKind>("all");
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);

  const [adding, setAdding] = useState(false);
  const [newKind, setNewKind] = useState<PeopleEntityKind>("person");
  const [newName, setNewName] = useState("");
  const [newAliases, setNewAliases] = useState("");
  const [newRelation, setNewRelation] = useState("");
  const [newFact, setNewFact] = useState("");

  const load = useCallback(async () => {
    if (!owner || !hasPeopleGraph) return;
    setLoading(true);
    try {
      const res = await api.peopleList({ kind: kindFilter, query: query.trim() || undefined });
      setList(res);
    } finally {
      setLoading(false);
    }
  }, [owner, hasPeopleGraph, kindFilter, query]);

  useFocusEffect(
    useCallback(() => {
      void load();
    }, [load]),
  );

  const sections = useMemo(() => groupItems(list?.items ?? []), [list]);
  const shareMode: ShareMode = settings?.continuityShare ?? "off";

  async function onShareChange(next: ShareMode) {
    await attempt(api.setPreferences({ continuityShare: next }), "Sharing updated");
  }

  async function onCreate() {
    if (!newName.trim()) return;
    setBusy(true);
    try {
      const res = await attempt(
        api.peopleSave({
          kind: newKind,
          name: newName.trim(),
          aliases: newAliases
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean),
          relation: newRelation.trim(),
          fact: newFact.trim() || undefined,
        }),
        "Saved",
      );
      if (res) {
        setAdding(false);
        setNewName("");
        setNewAliases("");
        setNewRelation("");
        setNewFact("");
        await load();
        router.push({ pathname: "/people/[slug]", params: { slug: res.slug, kind: res.kind } });
      }
    } finally {
      setBusy(false);
    }
  }

  if (!owner) {
    return (
      <Page title="People">
        <EmptyState title="Owner only" text="Only the computer's owner can view or manage People." />
      </Page>
    );
  }

  if (!hasPeopleGraph) {
    return (
      <Page title="People">
        <EmptyState title="Update your computer" text="Update the app on your computer to view and edit People here." />
      </Page>
    );
  }

  // Nobody saved yet: there is nothing to search or filter.
  const none = !!list && !list.total && !query.trim();
  return (
    <Page title="People">
      <View style={{ gap: space.sm }}>
        {!none && <Field value={query} onChangeText={setQuery} placeholder="Search people" accessibilityLabel="Search people" autoCorrect={false} />}
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm, alignItems: "center", justifyContent: none ? "flex-end" : "space-between" }}>
          {!none && (
            <View style={{ flexDirection: "row", gap: space.xs }}>
              {KIND_FILTERS.map((opt) => {
                const count = opt.value === "all" ? list?.total : opt.value === "person" ? list?.peopleCount : list?.groupsCount;
                return <Chip key={opt.value} label={count ? opt.label + " " + count : opt.label} selected={kindFilter === opt.value} onPress={() => setKindFilter(opt.value)} />;
              })}
            </View>
          )}
          <Button title={adding ? "Cancel" : "Add"} accessibilityLabel={adding ? "Cancel adding" : "Add a person or group"} variant="secondary" size="sm" onPress={() => setAdding((v) => !v)} />
        </View>
      </View>

      {adding && (
        <Group>
          <View style={{ padding: space.md, gap: space.sm }}>
            <Segmented
              options={[
                { value: "person", label: "Person" },
                { value: "group", label: "Group" },
              ]}
              value={newKind}
              onChange={(v) => setNewKind(v as PeopleEntityKind)}
            />
            <Field label="Name" value={newName} onChangeText={setNewName} />
            <Field label="Other names" value={newAliases} onChangeText={setNewAliases} placeholder="Separate with commas" />
            <Field label={newKind === "group" ? "What kind of group" : "How you know them"} value={newRelation} onChangeText={setNewRelation} placeholder={newKind === "group" ? "Book club, team" : "Partner, coworker, friend"} />
            <Field label="First fact" value={newFact} onChangeText={setNewFact} placeholder="Optional" />
            <Button title="Save" disabled={busy || !newName.trim()} onPress={() => void onCreate()} />
          </View>
        </Group>
      )}

      {loading && !list && <Loading />}

      {!loading && sections.length === 0 && (none || !query.trim() ? <EmptyState title="No one yet" text="People your bots learn about show up here." /> : <EmptyState title="No matches" />)}

      {sections.map((sec) => (
        <View key={sec.key}>
          <Label>{sec.title}</Label>
          <Group>
            {sec.items.map((item) => (
              <Row
                key={`${item.kind}:${item.slug}`}
                title={item.name}
                subtitle={[item.relation, `${item.factCount} ${item.factCount === 1 ? "fact" : "facts"}`].filter(Boolean).join(" · ")}
                chevron
                onPress={() => router.push({ pathname: "/people/[slug]", params: { slug: item.slug, kind: item.kind } })}
              />
            ))}
          </Group>
        </View>
      ))}

      <View style={{ gap: space.sm }}>
        <Group>
          <ChoiceMenu stacked title="Share across your bots" value={shareMode} options={SHARE_ITEMS} onChange={(next) => void onShareChange(next)} />
        </Group>
        <T variant="footnote" color="muted" style={{ paddingHorizontal: space.xs }}>{SHARING_HELP}</T>
      </View>
    </Page>
  );
}
