import { useEffect, useState } from "react";
import { useCapability, useMember, usePart } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { useApp } from "@/state/store";
import { EXTERNAL_AGENTS_CAPABILITY, type ExternalPrincipalSummary } from "../../../../desktop/src/shared/externalAgents";

export function useExternalActors(enabled = true) {
  const supported = useCapability(EXTERNAL_AGENTS_CAPABILITY);
  const synced = useApp(s => s.synced);
  const member = useMember();
  const meta = usePart("meta");
  const host = enabled && supported && synced && !member ? meta?.serverId : undefined;
  const [loaded, setLoaded] = useState<{ host: string; agents: ExternalPrincipalSummary[] }>();
  useEffect(() => {
    if (!host) return;
    let live = true;
    void attempt(api.externalAgentsOverview()).then(result => {
      if (live && result) setLoaded({ host, agents: result.principals });
    });
    return () => { live = false; };
  }, [host]);
  return host && loaded?.host === host ? loaded.agents : [];
}
