import { useEffect, useEffectEvent, useState } from "react";
import type { MarketAgent, MarketAgentTemplate } from "@/link/types";
import type { botTemplateSource } from "@/features/market/agents/calls";
import { BotAvatar, EmptyState, Group, Loading, Row } from "@/ui";

export function MarketTemplates({ source, pick }: { source: ReturnType<typeof botTemplateSource>; pick: (template: MarketAgentTemplate) => void }) {
  const [agents, setAgents] = useState<MarketAgent[]>();
  const [id, setId] = useState("");
  const [readError, setReadError] = useState("");
  const [tries, setTries] = useState(0);
  const apply = useEffectEvent(pick);

  useEffect(() => {
    let live = true;
    setReadError("");
    const failed = (e: unknown) => live && setReadError(e instanceof Error ? e.message : "Couldn't read the marketplace.");
    if (id) void source.read(id).then(template => {
      if (!live) return;
      setId("");
      apply(template);
    }, failed);
    else if (!agents) void source.browse().then(page => live && setAgents(page.agents), failed);
    return () => { live = false; };
  }, [source, id, tries, agents]);

  if (readError) {
    return (
      <EmptyState
        title="Couldn't read the marketplace"
        text={readError}
        action="Try again"
        onAction={() => setTries(tries + 1)}
      />
    );
  }
  if (!agents || id) return <Loading label={id ? "Reading the template…" : "Loading agents…"} />;
  if (!agents.length) return <EmptyState title="No agents here yet" />;
  return (
    <Group>
      {agents.map((agent) => (
        <Row key={agent.id} title={agent.name} titleLines={0} subtitle={[agent.role, agent.summary].filter(Boolean).join("\n")} subtitleLines={0} leading={<BotAvatar bot={agent} size={40} />} onPress={() => setId(agent.id)} />
      ))}
    </Group>
  );
}
