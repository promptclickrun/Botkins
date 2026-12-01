import { useEffect, useEffectEvent, useState } from "react";
import type { MarketAgentTemplate } from "@/link/types";
import { useCapability, useOnline } from "@/state/hooks";
import { readAgentTemplate } from "@/features/market/agents/calls";
import { useTemplates } from "@/features/market/data";
import { BotAvatar, EmptyState, Group, Loading, Row } from "@/ui";
import { AGENT_TEMPLATE_BUNDLES, AGENTS_CAPABILITY, templateAvailability } from "@/features/market/agents/logic";

export function MarketTemplates({ pick }: { pick: (template: MarketAgentTemplate) => void }) {
  const unavailable = templateAvailability(useCapability(AGENTS_CAPABILITY), useOnline());
  const bundlesSupported = useCapability(AGENT_TEMPLATE_BUNDLES);
  const templates = useTemplates();
  const [id, setId] = useState("");
  const [readError, setReadError] = useState("");
  const [tries, setTries] = useState(0);
  const apply = useEffectEvent(pick);

  useEffect(() => {
    if (unavailable || !id) return;
    let live = true;
    setReadError("");
    readAgentTemplate(id, bundlesSupported)
      .then((template) => live && apply(template))
      .catch((e: unknown) => live && setReadError(e instanceof Error ? e.message : "Couldn't read the marketplace."));
    return () => { live = false; };
  }, [unavailable, id, tries, bundlesSupported]);

  if (unavailable) return <EmptyState title={unavailable} />;
  const error = readError || templates.error;
  if (error) {
    return (
      <EmptyState
        title="Couldn't read the marketplace"
        text={error}
        action="Try again"
        onAction={() => {
          if (id) setTries(tries + 1);
          else void templates.retry();
        }}
      />
    );
  }
  const agents = templates.value;
  if (!agents || id) return <Loading label={id ? "Reading the template…" : "Loading agents…"} />;
  if (!agents.length) return <EmptyState title="No agents here yet" />;
  return (
    <Group>
      {agents.map((agent) => (
        <Row key={agent.id} title={agent.name} subtitle={[agent.role, agent.summary].filter(Boolean).join("\n")} subtitleLines={3} leading={<BotAvatar bot={agent} size={40} />} onPress={() => setId(agent.id)} />
      ))}
    </Group>
  );
}
