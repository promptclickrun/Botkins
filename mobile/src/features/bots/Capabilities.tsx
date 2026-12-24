// Which apps and skills one bot may use (Edit bot › Capabilities; the desktop's src/BotIntegrations.tsx).
import { router, useLocalSearchParams } from "expo-router";
import { Plus } from "lucide-react-native";
import { useState } from "react";
import { View } from "react-native";
import { useBot, usePart, useSkills } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { EmptyState, Field, Group, IconTile, Label, Loading, Page, Row, space, T } from "@/ui";
import { botSkills, isBuiltIn } from "@/features/skills/shared";
import { EDIT_TITLES } from "./botSpace";

/** Skills shown before Show all. */
const PEEK = 6;
const toggle = (list: string[] | undefined, item: string, on: boolean) => (on ? (list ?? []).filter((entry) => entry !== item) : [...(list ?? []).filter((entry) => entry !== item), item]);

export default function Capabilities() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const bot = useBot(id);
  const all = useSkills();
  const offForAll = usePart("skills")?.disabled;
  const servers = usePart("mcp") ?? [];
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  // What was off when the page opened comes first. A switch flipped now leaves its row where it is.
  const [offFirst] = useState(() => new Set(bot?.skillsOff));

  if (!bot)
    return (
      <Page title={EDIT_TITLES.capabilities}>
        <EmptyState title="This bot is gone" />
      </Page>
    );
  const named = all && botSkills(all, bot, offForAll);
  type Skill = NonNullable<typeof named>[number];
  const rank = (skill: Skill) => (offFirst.has(skill.name) ? 0 : skill.shared && isBuiltIn(skill.shared) ? 2 : 1);
  const skills = named?.filter((skill) => skill.enabled).sort((a, b) => rank(a) - rank(b));
  const apps = servers.filter((server) => server.enabled);
  const hidden = (named?.length ?? 0) - (skills?.length ?? 0) + servers.length - apps.length;
  const q = query.trim().toLowerCase();
  const lineOf = (server: (typeof apps)[number]) => server.url ?? [server.command, ...(server.args ?? [])].filter(Boolean).join(" ");
  const found = (skills ?? []).filter((skill) => !q || (skill.name + " " + skill.description).toLowerCase().includes(q));
  // One that is off is never behind Show all.
  const shown = open || q ? found : found.filter((skill, index) => index < PEEK || bot.skillsOff?.includes(skill.name));
  const shownApps = apps.filter((server) => !q || (server.name + " " + lineOf(server)).toLowerCase().includes(q));
  return (
    <Page title={EDIT_TITLES.capabilities} caption={bot.name} keyboard>
      {(skills?.length ?? 0) + apps.length > 8 && (
        <Field placeholder="Filter" value={query} onChangeText={setQuery} accessibilityLabel="Filter skills and apps" autoCapitalize="none" autoCorrect={false} clearButtonMode="while-editing" />
      )}
      {!!q && !!skills && !found.length && !shownApps.length && <T variant="subhead" color="muted" style={{ paddingHorizontal: space.xs }}>Nothing matches.</T>}
      {(!q || found.length > 0) && (
        <View>
          <Label>Skills</Label>
          <Group>
            {!skills && <Loading />}
            {shown.map((skill) => (
              <Row
                key={skill.name}
                title={skill.name}
                subtitle={skill.description}
                value={skill.learned ? "Learned" : skill.market ? "From Marketplace" : !skill.shared ? "Bot template" : undefined}
                toggled={!bot.skillsOff?.includes(skill.name)}
                onToggle={(on) => void attempt(api.setBotIntegrations(bot.id, { skillsOff: toggle(bot.skillsOff, skill.name, on) }))}
              />
            ))}
            {shown.length < found.length && <Row title={"Show all " + found.length} onPress={() => setOpen(true)} />}
            {!!skills && !skills.length && (named?.length ? <Row title="No skills are on in Settings" chevron onPress={() => router.push("/skills")} /> : <Row leading={<IconTile icon={Plus} />} title="Add a skill" tone="accent" chevron onPress={() => router.push("/skills")} />)}
          </Group>
        </View>
      )}
      {(!q || shownApps.length > 0) && (
        <View>
          <Label>MCP servers</Label>
          <Group>
            {shownApps.map((server) => (
              <Row
                key={server.id}
                title={server.name}
                subtitle={lineOf(server)}
                subtitleLines={1}
                toggled={!bot.mcpOff?.includes(server.id)}
                onToggle={(on) => void attempt(api.setBotIntegrations(bot.id, { mcpOff: toggle(bot.mcpOff, server.id, on) }))}
              />
            ))}
            {!apps.length && (servers.length ? <Row title="No MCP servers are on in Settings" chevron onPress={() => router.push("/tools")} /> : <Row leading={<IconTile icon={Plus} />} title="Add a server" tone="accent" chevron onPress={() => router.push("/tools")} />)}
          </Group>
        </View>
      )}
      {hidden > 0 && (
        <T variant="footnote" color="muted" style={{ paddingHorizontal: space.xs }}>
          {(hidden === 1 ? "1 more is" : hidden + " more are") + " switched off in Settings for every bot."}
        </T>
      )}
    </Page>
  );
}
