import { router, useFocusEffect } from "expo-router";
import { useCallback, useMemo, useState } from "react";
import { View } from "react-native";
import type { PeopleEntityKind, PeopleListView, PersonSummary, Preferences } from "@/link/types";
import { useCapability, usePart, useSettings } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { Badge, Button, Chip, EmptyState, Field, Group, Label, Loading, Page, Row, Segmented, space, T, useTheme } from "@/ui";

const PEOPLE_CAP = "people-graph-v1";
type ShareMode = NonNullable<Preferences["continuityShare"]>;

const SHARE_ITEMS: { value: ShareMode; label: string }[] = [
  { value: "off", label: "Off" },
  { value: "people", label: "People" },
  { value: "all", label: "All" },
];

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
  if (close.length) sections.push({ key: "close", title: `Close · ${close.length}`, items: close });
  if (regular.length) sections.push({ key: "regular", title: `Regular · ${regular.length}`, items: regular });
  if (occasional.length) sections.push({ key: "occasional", title: `Occasional · ${occasional.length}`, items: occasional });
  if (groups.length) sections.push({ key: "groups", title: `Groups · ${groups.length}`, items: groups });
  return sections;
}

export default function PeopleList() {
  const { colors } = useTheme();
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

  return (
    <Page title="People">
      <Label>Share across your bots</Label>
      <Group>
        <View style={{ padding: space.md, gap: space.sm }}>
          <Segmented options={SHARE_ITEMS} value={shareMode} onChange={(v) => void onShareChange(v as ShareMode)} />
          <T variant="caption" color="ink2">
            Off by default. Sensitive facts and children's details stay private to the bot that learned them.
          </T>
        </View>
      </Group>

      <View style={{ gap: space.sm, marginTop: space.md }}>
        <Field label="Search" value={query} onChangeText={setQuery} placeholder="Name, alias, relation, or fact" />
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm, alignItems: "center", justifyContent: "space-between" }}>
          <View style={{ flexDirection: "row", gap: space.xs }}>
            {KIND_FILTERS.map((opt) => (
              <Chip
                key={opt.value}
                label={
                  opt.value === "all"
                    ? `All (${list?.total ?? 0})`
                    : opt.value === "person"
                      ? `People (${list?.peopleCount ?? 0})`
                      : `Groups (${list?.groupsCount ?? 0})`
                }
                selected={kindFilter === opt.value}
                onPress={() => setKindFilter(opt.value)}
              />
            ))}
          </View>
          <Button title={adding ? "Cancel" : "Add"} variant={adding ? "secondary" : "primary"} size="sm" onPress={() => setAdding((v) => !v)} />
        </View>
      </View>

      {adding && (
        <View style={{ marginTop: space.md }}>
          <Label>New person or group</Label>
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
              <Field label="Name" value={newName} onChangeText={setNewName} placeholder={newKind === "group" ? "Group name" : "Person's name"} />
              <Field label="Aliases" value={newAliases} onChangeText={setNewAliases} placeholder="Comma-separated nicknames" />
              <Field label="Relation" value={newRelation} onChangeText={setNewRelation} placeholder={newKind === "group" ? "book club, team..." : "partner, coworker, friend..."} />
              <Field label="First fact (optional)" value={newFact} onChangeText={setNewFact} placeholder="Something worth remembering" />
              <Button title="Save" disabled={busy || !newName.trim()} onPress={() => void onCreate()} />
            </View>
          </Group>
        </View>
      )}

      {loading && !list && <Loading />}

      {!loading && sections.length === 0 && (
        <EmptyState
          title="No people or groups yet"
          text="People and groups your bots learn from your own chats appear here, ranked by closeness."
        />
      )}

      {sections.map((sec) => (
        <View key={sec.key} style={{ marginTop: space.md }}>
          <Label>{sec.title}</Label>
          <Group>
            {sec.items.map((item) => {
              const subParts = [];
              if (item.aliases.length) subParts.push(`aka ${item.aliases.join(", ")}`);
              if (item.relation) subParts.push(item.relation);
              subParts.push(`${item.factCount} ${item.factCount === 1 ? "fact" : "facts"}`);
              return (
                <Row
                  key={`${item.kind}:${item.slug}`}
                  title={item.name}
                  subtitle={subParts.join(" · ")}
                  trailing={<Badge label={item.closenessTier} tone={item.closenessTier === "Close" ? "accent" : "neutral"} />}
                  chevron
                  onPress={() => router.push({ pathname: "/people/[slug]", params: { slug: item.slug, kind: item.kind } })}
                />
              );
            })}
          </Group>
        </View>
      ))}
      <View style={{ height: space.xxl, backgroundColor: colors.canvas }} />
    </Page>
  );
}
