import { router } from "expo-router";
import { useEffect, useState } from "react";
import { View } from "react-native";
import { SENSITIVITY_OPTIONS } from "@/features/projects/coordinator";
import type { DecisionModel, DecisionModelEntry } from "@/link/types";
import { useCan, useHostCapability, useHostMember, useListHostMeta, useOnline, useSettings } from "@/state/hooks";
import { api, attempt, callHost } from "@/state/link";
import { useApp } from "@/state/store";
import { EmptyState, Group, Label, Loading, Page, Row, space, T } from "@/ui";
import { ChoiceRow } from "../settings/shared";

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
  const pick = (choice: DecisionModel | null) => !busy && void save(host ? callHost(host, "setModel", "decision", null, choice) : api.setModel("decision", null, choice));
  return (
    <>
      <View>
        <Group>
          <ChoiceRow title="Off" selected={!current} onPress={() => pick(null)} />
          {current && !models.some(matches) && <ChoiceRow title={current.model} subtitle="Unavailable" warning selected onPress={() => {}} />}
          {models.map((m) => (
            <ChoiceRow key={m.provider + "/" + m.model} title={m.name} subtitle={m.providerName} selected={matches(m)} onPress={() => pick({ provider: m.provider, model: m.model })} />
          ))}
          {!models.length && <Row title="Model providers" chevron onPress={() => router.push("/models")} />}
        </Group>
        <T variant="footnote" color="muted" style={{ marginTop: space.sm, paddingHorizontal: space.lg }}>
          {models.length
            ? "Judges the work for Router and project coordinators. Off keeps each turn on one model."
            : "Needs OpenRouter, Azure Foundry or an OpenAI endpoint."}
        </T>
      </View>
      {current && (
        <View>
          <Label>Sensitivity</Label>
          <Group>
            {SENSITIVITY_OPTIONS.map((s) => (
              <ChoiceRow
                key={s.id}
                title={s.label}
                subtitle={s.detail}
                selected={sensitivity === s.id}
                onPress={() => !busy && void save(host ? callHost(host, "setPreferences", { decisionSensitivity: s.id }) : api.setPreferences({ decisionSensitivity: s.id }))}
              />
            ))}
          </Group>
        </View>
      )}
    </>
  );
}
