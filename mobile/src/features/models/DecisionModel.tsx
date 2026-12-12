import { Check } from "lucide-react-native";
import { useEffect, useState } from "react";
import { SENSITIVITY_OPTIONS } from "@/features/projects/coordinator";
import type { DecisionModel, DecisionModelEntry } from "@/link/types";
import { useCan, useHostCapability, useHostMember, useListHostMeta, useOnline, useSettings } from "@/state/hooks";
import { api, attempt, callHost } from "@/state/link";
import { useApp } from "@/state/store";
import { EmptyState, Group, Label, Loading, Page, ProviderIcon, Row, T, useTheme } from "@/ui";

export default function DecisionModelPage() {
  const host = useApp((s) => (s.unified ? (s.settingsHostId ?? s.pairing?.serverId) : null));
  const synced = useApp((s) => s.synced);
  const supported = useHostCapability("decision-routing-v1", host);
  const member = useHostMember(host);
  const manage = useCan("agents", "manage");
  const online = useOnline();
  const meta = useListHostMeta(host);
  const gate =
    !online || meta.disconnected
      ? "Your computer is offline"
      : !synced
        ? null
        : member || !manage
          ? "The computer's owner sets the decision model"
          : !supported
            ? "Update Botkins on your computer to choose a decision model"
            : null;
  return <Page title="Decision model">{gate ? <EmptyState title={gate} /> : !synced ? <Loading /> : <Choices key={host} host={host} />}</Page>;
}

function Choices({ host }: { host?: string | null }) {
  const settings = useSettings();
  const revision = useApp((s) => s.parts.revs?.providers);
  const [models, setModels] = useState<DecisionModelEntry[]>();
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const [busy, setBusy] = useState(false);
  const { colors } = useTheme();
  useEffect(() => {
    let live = true;
    setFailed(false);
    const request = host ? callHost<DecisionModelEntry[]>(host, "decisionModels") : api.decisionModels();
    void request.then(
      (items) => live && setModels(items),
      () => live && setFailed(true),
    );
    return () => {
      live = false;
    };
  }, [host, revision, retry]);
  if (failed) return <EmptyState title="Couldn't load decision models" action="Retry" onAction={() => setRetry(retry + 1)} />;
  if (!models || !settings) return <Loading />;
  const current = settings.decisionModel;
  const sensitivity = settings.decisionSensitivity ?? "conservative";
  const matches = (m: DecisionModel) => current?.provider === m.provider && current.model === m.model;
  const save = async (request: Promise<unknown>) => {
    setBusy(true);
    await attempt(request);
    setBusy(false);
  };
  const pick = (choice: DecisionModel | null) => void save(host ? callHost(host, "setModel", "decision", null, choice) : api.setModel("decision", null, choice));
  const check = <Check size={18} color={colors.accent} />;
  return (
    <>
      <Group>
        <Row title="Off" subtitle={!current ? "Selected" : undefined} trailing={!current ? check : undefined} onPress={() => pick(null)} disabled={busy} />
        {current && !models.some(matches) && <Row title={current.model} titleLines={0} subtitle="Unavailable" />}
        {models.map((m) => (
          <Row
            key={m.provider + "/" + m.model}
            title={m.name}
            titleLines={0}
            subtitleLines={0}
            leading={<ProviderIcon provider={m.provider} name={m.providerName} size={28} tile />}
            subtitle={m.providerName + (matches(m) ? " · Selected" : "")}
            trailing={matches(m) ? check : undefined}
            disabled={busy}
            onPress={() => pick({ provider: m.provider, model: m.model })}
          />
        ))}
      </Group>
      <T variant="footnote" color="muted">
        {models.length
          ? "Router and project coordinators use this model to judge the work. With it off, Router uses one model per turn."
          : "Set up OpenRouter, Azure Foundry or an OpenAI endpoint in Model providers."}
      </T>
      {current && (
        <>
          <Label>Sensitivity</Label>
          <Group>
            {SENSITIVITY_OPTIONS.map((s) => (
              <Row
                key={s.id}
                title={s.label}
                titleLines={0}
                subtitleLines={0}
                subtitle={(sensitivity === s.id ? "Selected · " : "") + s.detail}
                trailing={sensitivity === s.id ? check : undefined}
                disabled={busy}
                onPress={() => void save(host ? callHost(host, "setPreferences", { decisionSensitivity: s.id }) : api.setPreferences({ decisionSensitivity: s.id }))}
              />
            ))}
          </Group>
        </>
      )}
    </>
  );
}
