// Keep the original General URL. ModelPicker owns selecting a different model and clearing overrides.
import { router } from "expo-router";
import { useState } from "react";
import { View } from "react-native";
import { isRouterChoice } from "@/features/models/modelRouter";
import { defaultProviderOf, describeChoice } from "@/features/models/shared";
import { type SliderTarget, sliderTarget } from "@/features/models/thinking";
import { ThinkingSlider, useThinkingViewport } from "@/features/models/ThinkingSlider";
import { DecisionEntryRow } from "@/features/models/Router";
import type { ModelChoice, ModelInfo } from "@/link/types";
import { useBots, useModelsFor, usePart, useProvidersFor } from "@/state/hooks";
import { useApp } from "@/state/store";
import { api, attempt } from "@/state/link";
import { chooseModel, effortLabel, findModel } from "@/state/models";
import { BotAvatar, Button, Group, Label, Loading, Page, ProviderIcon, Row, space, T } from "@/ui";
import { modelPicker, modelScopes, ownerScopes } from "./directory";
import { useSettingsAccess } from "./SettingsGate";

function Effort({ slider, viewport }: { slider: SliderTarget & { model: ModelInfo }; viewport: ReturnType<typeof useThinkingViewport> }) {
  const [level, setLevel] = useState(slider.level);
  const [saving, setSaving] = useState(false);
  const routed = isRouterChoice(slider.model);
  const save = async () => {
    if (saving || !slider.levels.includes(level)) return;
    setSaving(true);
    const choice = chooseModel(slider.model, level === slider.model.defaultEffort ? undefined : level);
    const ok = await attempt(api.setModel("global", null, choice).then(() => true));
    if (!ok) setLevel(slider.level);
    setSaving(false);
  };
  return <View style={{ gap: space.md }}>
    <ThinkingSlider viewport={viewport} label={routed ? "Routing level" : "Thinking"} levels={slider.levels} value={level} usual={slider.model.defaultEffort} onChange={next => { if (!saving) setLevel(next); }} />
    {level !== slider.level && <Button title={routed ? "Save level" : "Save thinking"} loading={saving} onPress={() => void save()} />}
  </View>;
}

function Models({ defaults = false }: { defaults?: boolean }) {
  const access = useSettingsAccess();
  const settings = usePart("settings");
  const meta = usePart("meta");
  const online = useApp(s => s.unified ? s.unifiedHosts.some(host => host.id === meta?.serverId && host.included && host.state === "online") : s.synced && s.link === "online");
  const catalog = useModelsFor(null);
  const providers = useProvidersFor(null);
  const provider = defaultProviderOf(providers.value);
  const viewport = useThinkingViewport();
  const describe = (choice?: ModelChoice) => describeChoice(choice, catalog.value, provider);
  const choice = settings?.model;
  const current = describe(choice);
  const model = catalog.value && findModel(catalog.value, choice, provider);
  const slider = choice && model?.available && sliderTarget(choice, model, undefined, undefined);
  const bots = useBots().filter(bot => !bot.hostId || bot.hostId === meta?.serverId);
  const overrides = bots.filter(bot => bot.model);
  const supported = modelScopes.filter(entry => access.capabilities.includes(entry.capability) && (!ownerScopes.includes(entry.scope) || access.owner));
  const editable = access.manage && online && !!settings;
  const error = catalog.error || providers.error;
  return (
    <Page title={defaults ? "Model defaults" : "Models & thinking"} caption={meta?.name} onScroll={viewport.measure} onViewportChange={viewport.measure}>
      {error && <Group><Row title="Couldn't load models" subtitle={error} subtitleLines={0} onPress={() => { void catalog.reload(); void providers.reload(); }} trailing={<T color="accentText">Retry</T>} /></Group>}
      {!settings && online && <Loading />}
      {!defaults && <View style={{ gap: space.md }}>
        <Label style={{ marginBottom: 0 }}>Team default</Label>
        <Group>
          <Row leading={choice ? <ProviderIcon provider={current.provider} name={current.providerLabel} size={36} tile /> : undefined}
            title={choice ? current.name : "Default model"} titleLines={0}
            subtitle={choice ? [current.providerLabel, slider && effortLabel(slider.level)].filter(Boolean).join(" · ") : undefined}
            subtitleLines={0} chevron={editable} onPress={editable ? () => router.push(modelPicker("global")) : undefined} />
        </Group>
        {slider && slider.levels.length > 1 && editable && <Effort key={JSON.stringify([choice, slider.levels, slider.level])} slider={slider} viewport={viewport} />}
        <T variant="footnote" color="muted">Bots and chats with their own model keep it.</T>
      </View>}
      {!defaults && <Group>
        <Row title="Model defaults" subtitle={overrides.length ? `${overrides.length} of ${bots.length} bots use their own model` : "Overrides and inheritance"} titleLines={0} subtitleLines={0} chevron onPress={() => router.push("/settings/defaults")} />
        {access.owner && access.capabilities.includes("model-router-v1") && <Row title="Botkins Router" value={settings?.router?.enabled && settings.router.pool?.length ? "On" : "Off"} chevron onPress={() => router.push("/models/router")} />}
      </Group>}
      {!!supported.length && <View>
        <Label>{defaults ? "By task" : "Overrides"}</Label>
        <Group>
          {supported.map(({ scope, title, field, inherit }) => {
            const own = settings?.[field];
            return <Row key={scope} title={title + " model"} titleLines={0} subtitle={own ? describe(own).label : inherit} subtitleLines={0}
              chevron={editable} onPress={editable ? () => router.push(modelPicker(scope)) : undefined} />;
          })}
          {access.owner && access.capabilities.includes("model-failover-v1") && <Row title="On hold" chevron onPress={() => router.push("/models/holds")} />}
        </Group>
      </View>}
      {defaults && access.owner && access.manage && access.capabilities.includes("decision-routing-v1") && <Group><DecisionEntryRow /></Group>}
      {defaults && !!bots.length && <View>
        <Label>By bot</Label>
        <Group>{bots.map(bot => <Row key={bot.id} title={bot.name} titleLines={0} leading={<BotAvatar bot={bot} size={36} still badge={false} />}
          subtitle={bot.model ? describe(bot.model).label : choice ? `Team default · ${current.name}` : "Team default"} subtitleLines={0}
          chevron={editable} onPress={editable ? () => router.push({ pathname: "/chat/model", params: { scope: "bot", id: bot.id } }) : undefined} />)}</Group>
      </View>}
      <Group>
        <Row title="Model providers" subtitle="Accounts and compaction settings" titleLines={0} subtitleLines={0} chevron onPress={() => router.push("/models")} />
        {access.owner && <Row title="Plans & limits" titleLines={0} chevron onPress={() => router.push("/settings/limits")} />}
        {!defaults && access.owner && <Row title="Harness and tool loading" titleLines={0} chevron onPress={() => router.push("/settings/harness")} />}
      </Group>
    </Page>
  );
}

export default function General() {
  return <Models />;
}

export function ModelDefaults() {
  return <Models defaults />;
}
