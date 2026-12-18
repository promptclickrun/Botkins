import { useEffect, useRef, useState } from "react";
import { ChevronRight, X } from "lucide-react";
import { BotAvatar } from "./Avatar";
import { hasDecisionRouting } from "./DecisionRouting";
import ModelHolds from "./ModelHolds";
import { OrchestrationRules } from "./OrchestrationRules";
import { ORCHESTRATION_RULES_CAP } from "./shared/orchestrationRules";
import ModelPicker, { ModelBadge } from "./ModelPicker";
import { pickerHost } from "./ModelPickerHost";
import { CompactOnResumeSettings } from "./Preferences";
import ProviderIcon from "./ProviderIcon";
import { effortLabel, findModel, isConnected, modelName, PROVIDER_NAMES, tokenCount, useModelCatalog, useProviders } from "./providers";
import { hasModelRouter, RouterRow } from "./RouterSettings";
import { SettingsLink } from "./SettingsNavigation";
import { COMPUTER_USE_MODEL_CAP, MODEL_HELP, MODEL_INHERIT, MODEL_TITLE } from "./shared/computerUseMode";
import { memberTeam } from "./teamAccess";
import { Group, SwitchRow } from "./SettingsRows";
import { fastFlip } from "./thinking";
import { thinkingStyleOf, thinkingStyles } from "./shared/thinkingScene";
import { quietLabel, type SectionId } from "./settingsLayout";
import { ThinkingSlider } from "./ThinkingSlider";
import { BACKDROPS, backdropOf } from "./themes";
import type { Bot, ModelChoice, ModelHold, ModelInfo, Preferences, State } from "./types";

/** The owner's Avatar generation model ("avatar-generation-v2", on a computer with Bot Studio's generated avatars). */
const AVATAR_MODEL_CAPS = ["avatar-generation-v2", "generated-avatars-v1"] as const;
const AVATAR_MODEL_TITLE = "Avatar generation";
const AVATAR_MODEL_AUTO = "Automatic";
const AVATAR_MODEL_HELP = "Bot Studio draws avatars with it. Automatic uses a faster model with Low thinking on your default model's plan when it can.";

type Target = {
  scope: "global" | "bot" | "routines" | "subagents" | "computerUse" | "avatar" | "compaction" | "upkeep" | "backup";
  title: string; value?: ModelChoice; inherited?: ModelChoice; help?: string; bot?: Bot; capability?: string | readonly string[]; ownerOnly?: boolean;
};

function PickerSheet({ target, state, bot, close, open }: {
  target: Target; state: State; bot?: Bot; close: () => void; open: (page: SectionId) => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  const speed = !state.remote?.using || state.remote.using.capabilities?.includes("fast-mode-v1");
  const speedSettings = target.scope === "global" ? { value: state.settings.fastMode } :
    target.bot ? { value: target.bot.fastMode, inherited: state.settings.fastMode } : undefined;
  return <dialog ref={ref} aria-label={target.title} className="set-model-dialog" onCancel={close}>
    <header><h3>{target.title}</h3><button type="button" className="icon-btn" aria-label="Close picker" onClick={close}><X size={18} /></button></header>
    <ModelPicker scope={target.scope} id={target.bot?.id ?? null} value={target.value} inherited={target.inherited} bot={target.bot ?? bot} hostId={target.bot?.hostId}
      speedSettings={speed ? speedSettings : undefined} rail done={close} openProviders={() => open("account")} />
  </dialog>;
}

function DefaultThinking({ choice, info, bot, hostId, fail }: { choice: ModelChoice; info: ModelInfo; bot?: Bot; hostId?: string; fail: (error: unknown) => void }) {
  const [draft, setDraft] = useState<string>();
  const [saving, setSaving] = useState(false);
  const dragging = useRef(false);
  const pending = useRef<string | undefined>(undefined);
  const levels = info.efforts;
  const effort = draft ?? (choice.reasoningEffort && levels.includes(choice.reasoningEffort) ? choice.reasoningEffort : "");
  const finish = () => {
    dragging.current = false;
    const next = pending.current;
    pending.current = undefined;
    if (next === undefined || next === (choice.reasoningEffort ?? "")) { setDraft(undefined); return; }
    setSaving(true);
    const { reasoningEffort, ...model } = choice;
    void window.botkins.setModel("global", hostId ? { hostId } : null, next ? { ...model, reasoningEffort: next } : model)
      .catch(fail).finally(() => { setSaving(false); setDraft(undefined); });
  };
  return <div className="set-thinking" onPointerDownCapture={(e) => {
    dragging.current = !saving && e.button === 0 && e.isPrimary && !!(e.target as Element).closest(".ts-track");
  }} onPointerUp={finish} onLostPointerCapture={() => { if (dragging.current) finish(); }} onPointerCancel={() => {
    dragging.current = false; pending.current = undefined; setDraft(undefined);
  }}>
    <div className="set-thinking-title">Thinking <span>{effort ? effortLabel(effort) : info.defaultEffort ? `Default (${effortLabel(info.defaultEffort)})` : "Default"}</span></div>
    <ThinkingSlider levels={levels} value={effort} defaultEffort={info.defaultEffort} bot={bot} disabled={saving} onChange={(level) => {
      pending.current = level;
      setDraft(level);
      if (!dragging.current) finish();
    }} />
    <small>{!effort ? "Uses the model's default thinking level." : <>Bots with their own model keep their settings. <button type="button" className="set-link" disabled={saving} onClick={() => { pending.current = ""; finish(); }}>Use default</button></>}</small>
  </div>;
}

export function SettingsModels({ page, state, bots, preferences, bot, change, open, fail }: {
  page: "overview" | "general" | "defaults"; state: State; bots: Bot[]; preferences: Preferences; bot?: Bot;
  change: (patch: Parameters<typeof window.botkins.setPreferences>[0]) => Promise<void>;
  open: (page: SectionId) => void; fail: (error: unknown) => void;
}) {
  const [target, edit] = useState<Target>();
  const [savingSpeed, setSavingSpeed] = useState(false);
  const [holds, setHolds] = useState<ModelHold[]>([]);
  const { hostId } = pickerHost(state);
  const catalog = useModelCatalog(hostId);
  const { providers, error } = useProviders(hostId);
  const { settings } = state;
  const fallback = providers?.find((item) => item.default)?.id;
  const choice = settings.modelUnset ? undefined : settings.model;
  const info = findModel(catalog.models, choice, fallback);
  const provider = info?.provider ?? choice?.provider ?? fallback;
  const providerName = info?.providerName ?? providers?.find((item) => item.id === provider)?.name ?? (provider && PROVIDER_NAMES[provider]);
  const supports = (cap: string) => !state.remote?.using || state.remote.using.capabilities?.includes(cap);
  const readHolds = page === "defaults" && !!state.remote?.using && supports("model-failover-v1");
  useEffect(() => {
    if (!readHolds) return;
    let alive = true;
    void window.botkins.modelHolds().then((list) => { if (alive) setHolds(list); }, fail);
    return () => { alive = false; };
  }, [readHolds, fail]);
  const speed = settings.fastMode ?? "off";
  const fast = info?.fastModes;
  const connected = error ? "Unavailable" : providers ? providers.filter(isConnected).length + " connected" : "Loading…";
  const global: Target = { scope: "global", title: "Default model", value: choice };
  const overrides: Target[] = [
    { scope: "routines", title: "Default routines model", value: settings.routineModel, inherited: choice, capability: "routine-models-v1", help: "Otherwise follows the routine's bot." },
    { scope: "subagents", title: "Default subagents model", value: settings.subagentModel, capability: "subagent-models-v1", help: "Otherwise follows the parent chat." },
    { scope: "computerUse", title: MODEL_TITLE, value: settings.computerUseModel, capability: COMPUTER_USE_MODEL_CAP, help: MODEL_HELP, ownerOnly: true },
    { scope: "avatar", title: AVATAR_MODEL_TITLE, value: settings.avatarModel, capability: AVATAR_MODEL_CAPS, help: AVATAR_MODEL_HELP, ownerOnly: true },
    { scope: "backup", title: "Backup model", value: settings.backupModel, capability: "model-failover-v1", help: "Takes over at a usage limit or sign-out when it can handle the work." },
    { scope: "compaction", title: "Default compaction model", value: settings.compactionModel, capability: "compaction-models-v1", help: "Otherwise uses the chat's model to summarize it." },
    { scope: "upkeep", title: "Default upkeep model", value: settings.upkeepModel, capability: "upkeep-v1", help: "Upkeep and proactive alerts use the bot's low-cost model if you leave this unset." },
  ];
  const owner = !state.remote?.using?.member && !memberTeam(state);
  const available = overrides.filter((item) => [item.capability ?? []].flat().every(supports) && (!item.ownerOnly || owner));
  const count = bots.filter((item) => !item.model).length;
  const { appearance, notifications } = preferences;
  const backdrop = BACKDROPS.find((item) => item.id === backdropOf(appearance.backdrop));
  const row = (item: Target) => <button type="button" key={item.bot?.id ?? item.scope} className="set-row set-row-link" onClick={() => edit(item)}>
    {item.bot && <BotAvatar bot={item.bot} size={32} />}
    <span className="set-label"><span>{item.title}</span>{item.help && <small>{item.help}</small>}</span>
    <span className="set-value">{item.value ? <ModelBadge choice={item.value} hostId={hostId} /> : item.scope === "backup" ? "Off" : item.scope === "computerUse" ? MODEL_INHERIT : item.scope === "avatar" ? AVATAR_MODEL_AUTO : "Default"}</span>
    <ChevronRight size={16} className="set-chevron" />
  </button>;
  const modelDetail = !choice ? "Connect a provider or choose a model" : !info && catalog.loading ? "Loading models…" : !info?.available ? "Saved model unavailable" :
    [providerName, info.contextWindow && tokenCount(info.contextWindow) + " context"].filter(Boolean).join(" · ");
  return <>
    {page !== "defaults" ? <Group title={page === "general" ? "Team default" : "Default for " + count + (count === 1 ? " bot" : " bots")} aside={
      <button type="button" className="set-link" onClick={() => open("defaults")}>Manage overrides <ChevronRight size={14} /></button>
    }>
      <button type="button" className="set-row set-row-link set-default" onClick={() => edit(global)}>
        <span className="set-model-mark"><ProviderIcon provider={provider} name={providerName} size={26} /></span>
        <span className="set-label"><strong>{choice ? modelName(choice, catalog.models, fallback) : "Choose a model"}</strong><small>{modelDetail}</small></span>
        <span className="set-change">Change</span><ChevronRight size={16} className="set-chevron" />
      </button>
      {choice && info?.available && (info.efforts.length > 1 ? <DefaultThinking key={JSON.stringify([choice.provider, choice.model, choice.source])} choice={choice} info={info} bot={bot} hostId={hostId} fail={fail} /> :
        <div className="set-row">Thinking <span className="set-value">{info.efforts[0] ? effortLabel(info.efforts[0]) : "Automatic"}</span></div>)}
      {page === "general" && supports("fast-mode-v1") && choice && info?.available && (fast?.fast || fast?.ultrafast || speed !== "off") && (
        <SwitchRow label="Fast mode" help={fast?.fast || fast?.ultrafast ? "Uses more of your plan." : "Unavailable for this model."} checked={speed !== "off"} disabled={savingSpeed} onChange={() => {
          setSavingSpeed(true);
          void window.botkins.setModel("global", hostId ? { hostId } : null, choice, fastFlip(speed, undefined, "global", fast?.fast ? "fast" : "ultrafast"))
            .catch(fail).finally(() => setSavingSpeed(false));
        }} />
      )}
    </Group> : <Group title="Team">{row(global)}</Group>}
    {(catalog.error || error) && <p role="alert" className="set-foot error-text">{catalog.error || error}</p>}
    {page === "overview" ? <Group title="Quick settings">
      <SettingsLink page="account" tile="violet" value={connected} open={open} />
      <SettingsLink page="appearance" tile="rose" value={backdrop?.name + " · " + effortLabel(appearance.theme)} open={open} />
      {notifications && <SettingsLink page="quiet" tile="blue" value={quietLabel(notifications.quietHours)} open={open} />}
    </Group> : <>
      {page === "defaults" && !!available.length && <Group title="By task">{available.map(row)}</Group>}
      <Group title={page === "defaults" ? "By bot" : "Overrides"} footer={page === "defaults" ? "Choose ‘Use the global default’ to remove a model override." : "Chats and bots with their own model keep it."}>
        {bots.filter((item) => page === "defaults" || item.id === bot?.id || item.model || item.fastMode).map((item) => row({ scope: "bot", title: item.name, value: item.model, inherited: choice, bot: item,
          help: item.fastMode ? (item.fastMode === "off" ? "Standard speed" : "Fast mode") : undefined }))}
        {page === "general" && available.filter((item) => item.scope === "routines" || item.scope === "subagents").map(row)}
        {page === "general" && <SettingsLink page="defaults" open={open} value={count + " following the team"} />}
        {page === "defaults" && !bots.length && <div className="set-row">No visible bots on this computer.</div>}
      </Group>
      {page === "general" && <Group title="More">
        <SettingsLink page="account" open={open} value={connected} />
        {supports("provider-usage-v1") && <SettingsLink page="limits" open={open} />}
        {hasModelRouter(state) && <RouterRow state={state} open={() => open("router")} />}
        <SettingsLink page="sliders" open={open} value={thinkingStyles.find((item) => item.id === thinkingStyleOf(appearance.thinkingStyle))?.name} />
      </Group>}
      {page === "defaults" && <>
        {hasDecisionRouting(state) && <Group><SettingsLink page="decision" open={open} value={state.settings.decisionModel?.model ?? "Off"} /></Group>}
        {supports("compaction-models-v1") && <Group title="Compaction"><CompactOnResumeSettings settings={preferences} change={change} fail={fail} /></Group>}
        {owner && <OrchestrationRules rules={settings.orchestrationRules ?? []} models={catalog.models} bots={bots} supported={supports(ORCHESTRATION_RULES_CAP) && !!window.botkins.previewOrchestration}
          hostName={state.remote?.using?.name} hostId={hostId} save={(orchestrationRules) => change({ orchestrationRules })} />}
        {supports("model-failover-v1") && <ModelHolds holds={readHolds ? holds : state.modelHolds ?? []} models={catalog.models} onClear={setHolds} canClear fail={fail} />}
      </>}
    </>}
    {target && <PickerSheet target={target} bot={bot} state={state} close={() => edit(undefined)} open={open} />}
  </>;
}
