// Host-scoped client cache and shared helpers for Settings › Team › External agents.
// Cleared automatically whenever the selected computer changes; never stores invitation codes or tokens.
import { create } from "zustand";
import { api } from "@/state/link";
import { onComputerChange } from "@/state/store";
import type { ExternalAgentDetail, ExternalAgentsOverview } from "../../../desktop/src/shared/externalAgents";

export * from "../../../desktop/src/shared/externalAgents";

type ExternalAgentsState = {
  overview: ExternalAgentsOverview | null;
  details: Record<string, ExternalAgentDetail>;
  loading: boolean;
  error: string;
};

const initial: ExternalAgentsState = {
  overview: null,
  details: {},
  loading: false,
  error: "",
};

export const useExternalAgentsStore = create<ExternalAgentsState>(() => ({ ...initial }));

let overviewSeq = 0;
let detailSeq = 0;

onComputerChange(() => {
  overviewSeq++;
  detailSeq++;
  useExternalAgentsStore.setState({ ...initial });
});

export function setExternalAgentsOverview(overview: ExternalAgentsOverview) {
  useExternalAgentsStore.setState({ overview, loading: false, error: "" });
}

export function setExternalAgentDetail(detail: ExternalAgentDetail) {
  useExternalAgentsStore.setState((state) => ({
    details: { ...state.details, [detail.principal.id]: detail },
    overview: state.overview
      ? {
          ...state.overview,
          principals: state.overview.principals.map((p) => (p.id === detail.principal.id ? detail.principal : p)),
        }
      : state.overview,
    error: "",
  }));
}

export async function refreshExternalAgentsOverview(): Promise<ExternalAgentsOverview | null> {
  const token = ++overviewSeq;
  useExternalAgentsStore.setState({ loading: true, error: "" });
  try {
    const overview = await api.externalAgentsOverview();
    if (token !== overviewSeq) return null;
    setExternalAgentsOverview(overview);
    return overview;
  } catch (cause) {
    if (token !== overviewSeq) return null;
    const message = cause instanceof Error ? cause.message : String(cause);
    useExternalAgentsStore.setState({ loading: false, error: message });
    return null;
  }
}

export async function refreshExternalAgentDetail(principalId: string): Promise<ExternalAgentDetail | null> {
  const token = ++detailSeq;
  try {
    const detail = await api.externalAgentDetail(principalId);
    if (token !== detailSeq) return null;
    setExternalAgentDetail(detail);
    return detail;
  } catch (cause) {
    if (token !== detailSeq) return null;
    const message = cause instanceof Error ? cause.message : String(cause);
    useExternalAgentsStore.setState({ error: message });
    return null;
  }
}
