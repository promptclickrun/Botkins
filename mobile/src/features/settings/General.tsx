// Keep the original General URL. ModelPicker owns selecting a different model and clearing overrides.
import { router } from "expo-router";
import { useState } from "react";
import { View } from "react-native";
import { isRouterChoice } from "@/features/models/modelRouter";
import { modelCountLabel } from "@/features/models/providerSummary";
import { defaultProviderOf, describeChoice } from "@/features/models/shared";
import { type SliderTarget, sliderTarget } from "@/features/models/thinking";
import { ThinkingSlider, useThinkingViewport } from "@/features/models/ThinkingSlider";
import { HeldModels } from "@/features/models/Holds";
import { DecisionEntryRow } from "@/features/models/Router";
import type { ModelChoice, ModelInfo, Preferences } from "@/link/types";
import { useBots, useCan, useModelsFor, usePart, useProvidersFor } from "@/state/hooks";
import { useApp } from "@/state/store";
import { api, attempt } from "@/state/link";
import { chooseModel, effortLabel, findModel } from "@/state/models";
import { BotAvatar, Button, Group, Label, Loading, More, Page, ProviderIcon, Row, space, T } from "@/ui";
import { ChoiceMenu } from "./Chat";
import { modelPicker, modelScopes, offersScope } from "./directory";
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

const COMPACT_RESUME_CHOICES = [0, 30, 60, 120, 240];
const compactResumeLabel = (minutes: number) => !minutes ? "Off" : minutes === 60 ? "60 minutes (default)" : minutes % 60 === 0 ? `${minutes / 60} hours` : `${minutes} minutes`;
const AUTO_COMPACT_CHOICES = [30, 40, 50, 60, 70, 80, 90];
const autoCompactLabel = (pct: number) => pct === 50 ? "50% (default)" : `${pct}%`;
const COMPACT_KEEP_CHOICES = [10, 15, 20, 25, 30, 40];
const compactKeepLabel = (pct: number) => pct === 20 ? "20% (default)" : `${pct}%`;
/** A menu's choices in order, the saved one among them even when it was set by hand. */
const withSaved = (choices: number[], saved: number, label: (value: number) => string) =>
  (choices.includes(saved) ? choices : [...choices, saved].sort((x, y) => x - y)).map(value => ({ value: String(value), label: label(value) }));

/** When a chat is shortened and what of it stays. Someone who can't change it now reads the value and why. */
function compactionRows(settings: Preferences, resume: boolean, editable: boolean, why: string) {
  const save = (patch: Partial<Preferences>) => void attempt(api.setPreferences(patch));
  const at = settings.autoCompactPercent, keep = settings.compactKeepPercent, idle = settings.compactOnResumeMinutes;
  return [
    at !== undefined && (editable
      ? <ChoiceMenu key="at" title="Auto-compact at" subtitle="When a chat fills this share of the model's context" value={String(at)} options={withSaved(AUTO_COMPACT_CHOICES, at, autoCompactLabel)} onChange={pct => save({ autoCompactPercent: Number(pct) })} />
      : <Row key="at" title="Auto-compact at" subtitle={why} subtitleLines={0} value={autoCompactLabel(at)} />),
    keep !== undefined && (editable
      ? <ChoiceMenu key="keep" title="Keep newest" subtitle="Share of the context left word for word" value={String(keep)} options={withSaved(COMPACT_KEEP_CHOICES.filter(pct => pct <= Math.min(50, (at ?? 50) - 10)), keep, compactKeepLabel)} onChange={pct => save({ compactKeepPercent: Number(pct) })} />
      : <Row key="keep" title="Keep newest" subtitle={why} subtitleLines={0} value={compactKeepLabel(keep)} />),
    resume && idle !== undefined && (editable
      ? <ChoiceMenu key="idle" title="Compact on resume" subtitle="Shortens a large chat left idle this long, before your next message" subtitleLines={0} value={String(idle)} options={withSaved(COMPACT_RESUME_CHOICES, idle, compactResumeLabel)} onChange={minutes => save({ compactOnResumeMinutes: Number(minutes) })} />
      : <Row key="idle" title="Compact on resume" subtitle={why} subtitleLines={0} value={compactResumeLabel(idle)} />),
  ].filter(row => !!row);
}

/** What both pages read: the computer's default, its models, and the bots that follow it. */
function useDefaults() {
  const access = useSettingsAccess();
  const settings = usePart("settings");
  const meta = usePart("meta");
  const online = useApp(s => s.unified ? s.unifiedHosts.some(host => host.id === meta?.serverId && host.included && host.state === "online") : s.synced && s.link === "online");
  const catalog = useModelsFor(null);
  const providers = useProvidersFor(null);
  const provider = defaultProviderOf(providers.value);
  const describe = (choice?: ModelChoice) => describeChoice(choice, catalog.value, provider);
  const choice = settings?.model;
  const model = catalog.value && findModel(catalog.value, choice, provider);
  return {
    access, settings, meta, online, describe, choice, current: describe(choice),
    slider: choice && model?.available && sliderTarget(choice, model, undefined, undefined),
    bots: useBots().filter(bot => !bot.hostId || bot.hostId === meta?.serverId),
    editable: access.manage && online && !!settings,
    error: catalog.error || providers.error,
    retry: () => { void catalog.reload(); void providers.reload(); },
  };
}

function LoadProblem({ error, retry }: { error: string; retry: () => void }) {
  return <Group><Row title="Couldn't load models" subtitle={error} subtitleLines={0} onPress={retry} trailing={<T color="accentText">Retry</T>} /></Group>;
}

/** Settings › Models & thinking: the default model and its thinking. */
export default function General() {
  const viewport = useThinkingViewport();
  const { access, meta, settings, online, error, retry, choice, current, slider, bots, editable } = useDefaults();
  const overrides = bots.filter(bot => bot.model);
  const routed = access.owner && access.capabilities.includes("model-router-v1");
  return (
    <Page title="Models & thinking" caption={meta?.name} onScroll={viewport.measure} onViewportChange={viewport.measure}>
      {error && <LoadProblem error={error} retry={retry} />}
      {!settings && online && <Loading />}
      <View style={{ gap: space.md }}>
        <Label style={{ marginBottom: 0 }}>Default model</Label>
        <Group>
          <Row leading={choice ? <ProviderIcon provider={current.provider} name={current.providerLabel} size={36} tile /> : undefined}
            title={choice ? current.name : "Default model"} titleLines={0}
            subtitle={choice ? [current.providerLabel, slider && effortLabel(slider.level)].filter(Boolean).join(" · ") : undefined}
            subtitleLines={0} chevron={editable} onPress={editable ? () => router.push(modelPicker("global")) : undefined} />
        </Group>
        {slider && slider.levels.length > 1 && editable && <Effort key={JSON.stringify([choice, slider.levels, slider.level])} slider={slider} viewport={viewport} />}
        <T variant="footnote" color="muted">Bots and chats with their own model keep it.</T>
      </View>
      <Group>
        <Row title="Model defaults" value={overrides.length ? `${overrides.length} of ${bots.length} bots differ` : undefined} titleLines={0} chevron onPress={() => router.push("/settings/defaults")} />
        {routed ? <Row title="Botkins Router" value={settings?.router?.enabled && settings.router.pool?.length ? modelCountLabel(settings.router.pool.length) : "Off"} chevron onPress={() => router.push("/models/router")} />
          : access.owner && access.manage && access.capabilities.includes("decision-routing-v1") && <DecisionEntryRow />}
      </Group>
    </Page>
  );
}

/** Settings › Model defaults: which model each bot and each kind of work uses, then compaction and the rules for delegated work. */
export function ModelDefaults() {
  const { access, meta, settings, online, error, retry, choice, current, describe, bots, editable } = useDefaults();
  const has = (capability: string) => access.capabilities.includes(capability);
  const owner = useCan("settings", "manage") && access.owner;
  const row = ({ scope, title, field, inherit }: (typeof modelScopes)[number], unset: string = inherit) => {
    const own = settings?.[field];
    return <Row key={scope} title={title} titleLines={0} subtitle={own ? describe(own).label : unset} subtitleLines={0}
      chevron={editable} onPress={editable ? () => router.push(modelPicker(scope)) : undefined} />;
  };
  const supported = modelScopes.filter(entry => offersScope(entry, access.capabilities, access.owner));
  const backup = supported.find(entry => entry.scope === "backup");
  const compaction = supported.find(entry => entry.scope === "compaction");
  const byTask = supported.filter(entry => entry !== backup && entry !== compaction);
  const compact = settings ? [compaction && row(compaction), ...compactionRows(settings, !!compaction, owner && online, owner ? "Change it when your computer is back" : "The computer's owner changes it")].filter(Boolean) : [];
  const rules = settings?.orchestrationRules?.length ?? 0;
  const delegation = owner && has("orchestration-rules-v1");
  return (
    <Page title="Model defaults" caption={meta?.name}>
      {error && <LoadProblem error={error} retry={retry} />}
      {!settings && online && <Loading />}
      {access.owner && has("model-failover-v1") && <HeldModels />}
      <Group>
        <Row title="Default model" titleLines={0} subtitle={choice ? current.label : settings ? "Not set" : undefined} subtitleLines={0} chevron={editable} onPress={editable ? () => router.push(modelPicker("global")) : undefined} />
        {backup && row(backup, "Off · Takes over at a usage limit or sign-out")}
      </Group>
      {!!bots.length && <View>
        <Label>By bot</Label>
        <Group>{bots.map(bot => <Row key={bot.id} title={bot.name} titleLines={0} leading={<BotAvatar bot={bot} size={36} still badge={false} />}
          subtitle={bot.model ? describe(bot.model).label : choice ? `Team default · ${current.name}` : "Team default"} subtitleLines={0}
          chevron={editable} onPress={editable ? () => router.push({ pathname: "/chat/model", params: { scope: "bot", id: bot.id } }) : undefined} />)}</Group>
      </View>}
      {!!byTask.length && <View>
        <Label>By task</Label>
        <Group>{byTask.map(entry => row(entry, entry.scope === "upkeep" ? entry.inherit + " · Also decides proactive alerts" : undefined))}</Group>
      </View>}
      {(compact.length > 0 || delegation) && <More>
        {compact.length > 0 && <View>
          <Label>Compaction</Label>
          <Group>{compact}</Group>
        </View>}
        {delegation && <Group><Row title="Orchestration rules" titleLines={0} value={rules ? rules + (rules === 1 ? " rule" : " rules") : "None"} chevron onPress={() => router.push("/models/orchestration")} /></Group>}
      </More>}
    </Page>
  );
}
