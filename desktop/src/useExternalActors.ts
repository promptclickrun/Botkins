import { useEffect, useState } from "react";
import { EXTERNAL_AGENTS_CAPABILITY, type ExternalPrincipalSummary } from "./shared/externalAgents";
import type { State } from "./types";

export function useExternalActors(host: NonNullable<State["remote"]>["using"] | undefined, key: string | undefined) {
  const supported = !host || host.capabilities.includes(EXTERNAL_AGENTS_CAPABILITY);
  const scope = supported && key ? `${host?.id ?? "local"}:${key}` : null;
  const [loaded, setLoaded] = useState<{ scope: string; agents: ExternalPrincipalSummary[]; error?: string }>();
  useEffect(() => {
    if (!scope || !window.botkins.externalAgentsOverview) return;
    let live = true;
    void window.botkins.externalAgentsOverview().then(result => {
      if (live) setLoaded({ scope, agents: result.principals });
    }, error => {
      if (live) setLoaded({ scope, agents: [], error: String(error) });
    });
    return () => { live = false; };
  }, [scope]);
  return loaded?.scope === scope ? loaded : { agents: [], error: undefined };
}
