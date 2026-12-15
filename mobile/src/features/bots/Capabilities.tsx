import { router, useLocalSearchParams, type Href } from "expo-router";
import { Plus, SlidersHorizontal } from "lucide-react-native";
import { View } from "react-native";
import { useBot, useCapability, usePart, useSkills } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { brand, EmptyState, Group, IconTile, Label, Loading, Page, Row } from "@/ui";
import { botSkills } from "@/features/skills/shared";
import { TOOL_POLICY_CAPABILITY } from "./BotTools";

const toggle = (list: string[] | undefined, item: string, on: boolean) => (on ? (list ?? []).filter((entry) => entry !== item) : [...(list ?? []).filter((entry) => entry !== item), item]);

/** Which apps and skills one bot may use. */
export default function Capabilities() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const bot = useBot(id);
  const all = useSkills();
  const offForAll = usePart("skills")?.disabled;
  const skills = all && botSkills(all, bot, offForAll);
  const servers = usePart("mcp");
  const toolPolicySupported = useCapability(TOOL_POLICY_CAPABILITY);

  if (!bot)
    return (
      <Page title="Apps & Skills">
        <EmptyState title="This bot is gone" />
      </Page>
    );
  return (
    <Page title="Apps & Skills" caption={bot.name}>
      <View>
        <Label>Skills</Label>
        {!skills ? (
          <Group>
            <Loading />
          </Group>
        ) : (
          <Group>
            {skills.map((skill) => {
              const everyone = !skill.enabled;
              return (
                <Row
                  key={skill.name}
                  title={skill.name}
                  subtitle={skill.description}
                  value={skill.learned ? "Learned" : skill.market ? "From Market" : !skill.shared ? "Bot template" : everyone ? "Off for everyone" : undefined}
                  toggled={!everyone && !bot.skillsOff?.includes(skill.name)}
                  disabled={everyone}
                  onToggle={(on) => void attempt(api.setBotIntegrations(bot.id, { skillsOff: toggle(bot.skillsOff, skill.name, on) }))}
                />
              );
            })}
            {skills.length === 0 && <Row leading={<IconTile icon={Plus} />} title="Add a skill" tone="accent" chevron onPress={() => router.push("/skills")} />}
          </Group>
        )}
      </View>
      <View>
        <Label>Apps</Label>
        <Group>
          {(servers ?? []).map((server) => {
            const everyone = !server.enabled;
            return (
              <Row
                key={server.id}
                title={server.name}
                subtitle={server.url ?? [server.command, ...(server.args ?? [])].filter(Boolean).join(" ")}
                value={everyone ? "Off for everyone" : undefined}
                toggled={!everyone && !bot.mcpOff?.includes(server.id)}
                disabled={everyone}
                onToggle={(on) => void attempt(api.setBotIntegrations(bot.id, { mcpOff: toggle(bot.mcpOff, server.id, on) }))}
              />
            );
          })}
          {(servers ?? []).length === 0 && <Row leading={<IconTile icon={Plus} />} title="Add an app" tone="accent" chevron onPress={() => router.push("/tools")} />}
        </Group>
      </View>
      {toolPolicySupported && (
        <Group>
          <Row
            leading={<IconTile icon={SlidersHorizontal} color={brand.tide} />}
            title="Tool loading"
            subtitle="Always, on demand or off"
            chevron
            onPress={() => router.push(("/bot/" + encodeURIComponent(bot.id) + "/tools") as Href)}
          />
        </Group>
      )}
    </Page>
  );
}
