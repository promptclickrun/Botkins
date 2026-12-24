// The model picker: a card with the model, its plan and the thinking slider, then one filter per
// provider over a list that changes in place, and a search of everything. The frame is ModelSheet.tsx;
// the desktop's picker is desktop/src/ModelPicker.tsx, and what both decide is in shared/modelPicker.ts.
// The rows are adapted from T3 Code (MIT): apps/mobile/src/features/threads/ThreadSettingsRows.shared.tsx
// and ThreadSettingsRows.tsx. See THIRD-PARTY-NOTICES.txt.
import { router, useLocalSearchParams } from "expo-router";
import { Check, ChevronDown, ChevronUp, Search, Star, Undo2, Zap } from "lucide-react-native";
import { createContext, memo, useContext, useEffect, useMemo, useRef, useState } from "react";
import { ScrollView, TextInput, View } from "react-native";
import type { Bot, FastMode, ModelChoice, ModelInfo } from "@/link/types";
import { refreshComputerModels, refreshModels, useBot, useChat, useItemListHost, useListHostMeta, useModelsFor, useProvidersFor } from "@/state/hooks";
import { unscopeId } from "@/state/unified";
import { favoriteKey, levelFrom, levelIssue, olderLabel, olderModels, pickerChange, pickerFilters, pickerScopes, pickerTarget, pickerWords, pickModel, planLine, QUICK, quickPicks, rememberPick, routerAllowed, sameChoice, scopeNames, supports, validSelection, type PickerScope as Scope, type PickerTarget } from "../../../../desktop/src/shared/modelPicker";
import { usePickerHost } from "./ModelPickerHost";
import { hostListErrorMessage } from "@/state/hostListError";
import { attempt, callHost } from "@/state/link";
import { useApp } from "@/state/store";
import { setPrefs, usePrefs } from "@/state/prefs";
import { colorOf, lookOf } from "@/data/botLook";
import { faceColors, hexToRgb, mix, modelMaker } from "../../../../desktop/src/shared/face";
import type { FaceRoles } from "../../../../desktop/src/shared/faceTokens";
import { FACE_TOUCH, useFaceRoles, useFaceType } from "@/features/face/tokens";
import { chooseModel, effortLabel, findModel, groupModels, type ModelGroup, modelKey } from "@/state/models";
import { heldMessageModel, releaseMessageModel } from "@/features/projects/projectChat";
import { heldRoutineModel, releaseRoutineModel } from "@/features/work/routineModel";
import { useProviderUsage } from "@/state/providerUsage";
import { EmptyState, HoldMenu, Label, Loading, ProviderIcon, Sheet, space, T, Tap, useTheme } from "@/ui";
import { contextFact } from "./facts";
import { isRouterChoice, LEVEL_TEXT } from "./modelRouter";
import { ModelMark } from "./ModelMark";
import { ModelSheet } from "./ModelSheet";
import { fastCanChange, fastFlip, sliderIndex } from "./thinking";
import { ThinkingSlider } from "./ThinkingSlider";
import { limitLine, limitTone, primaryLimit } from "./limits";
import { moreAccessibilityLabel, moreLabel, pageGroups, pageMatches } from "./pages";
import { defaultProviderOf, describeChoice } from "./shared";

type Section = ModelGroup["sections"][number];
const isScope = (value: string): value is Scope => Object.hasOwn(scopeNames, value);

/** The sheet's color roles: its bot's, or the theme's for a default that belongs to no bot. */
const Roles = createContext<FaceRoles | null>(null);
const useRoles = () => useContext(Roles)!;

/** What happens without a model here, where no one model is inherited. */
const INHERIT_HELP: Partial<Record<Scope, string>> = {
  routines: "Each routine runs on its bot's model", subagents: "Whichever model the chat that starts it runs on", computerUse: "Whichever model the chat that asks for computer use runs on",
  avatar: "A faster model with Low reasoning on your default model's plan, else the default model", compaction: "Whichever model the chat runs on",
  upkeep: "The low-cost model chosen from each bot's model", backup: "A turn whose model can't answer ends and says why",
};

/** Pickers for one bot, chat, routine or message: they list the models of the computer it runs on. */
const ITEM_SCOPES: ReadonlyArray<Scope> = ["chat", "bot", "botBackup", "routine", "message"];
const openInfo = (model: ModelInfo, hostId?: string | null) =>
  router.push({ pathname: "/chat/model-info", params: { model: model.id, provider: model.provider ?? "", ...(model.computerDuplex && { computerUse: "1" }), ...(hostId ? { hostId } : {}) } });

/** What a model's row says under its name: its window when known, then its description. */
const modelSubtitle = (model: ModelInfo) => (model.available ? [contextFact(model), model.description].filter(Boolean).join(" · ") : "Not on this account");

/**
 * One model's row. A tap picks it; a hold stars it or opens what is known about it. Memoized, so a
 * keystroke in the search redraws only the rows that come or go.
 */
const ModelRow = memo(function ModelRow({ model, selected, hostId, note, byProvider, effort, onPick }: {
  model: ModelInfo; selected: boolean; hostId?: string | null; note: string;
  /** Over several providers the mark says who serves the model; over one, who made it. */
  byProvider?: boolean; effort?: string; onPick: (model: ModelInfo, effort?: string) => void;
}) {
  const roles = useRoles();
  const type = useFaceType();
  const key = favoriteKey(hostId ?? "", model);
  const starred = usePrefs((prefs) => prefs.favoriteModels?.includes(key) ?? false);
  const star = () => {
    const keys = usePrefs.getState().favoriteModels ?? [];
    setPrefs({ favoriteModels: starred ? keys.filter((k) => k !== key) : [...keys, key] });
  };
  const starTitle = (starred ? "Remove star from " : "Star ") + model.name;
  const badge = model.recommended && model.available ? "Recommended" : "";
  const subtitle = [badge, note].filter(Boolean).join(" · ");
  const run = (action: string) => (action === "star" ? star() : openInfo(model, hostId));
  return (
    <HoldMenu title={model.name} actions={[{ id: "star", title: starred ? "Remove star" : "Star", image: starred ? "star.slash" : "star" }, { id: "info", title: "About this model", image: "info.circle" }]}
      onPressAction={({ nativeEvent }) => run(nativeEvent.event)}>
      <Tap onPress={() => model.available && onPick(model, effort)} feel="select" sink={1} hitSlop={0}
        accessibilityRole="radio" accessibilityLabel={[model.name, subtitle, starred ? "Starred" : ""].filter(Boolean).join(", ")}
        accessibilityState={{ checked: selected, disabled: !model.available }}
        accessibilityActions={[{ name: "star", label: starTitle }, { name: "info", label: "About " + model.name }]}
        onAccessibilityAction={({ nativeEvent }) => run(nativeEvent.actionName)}
        style={{ minHeight: 54, flexDirection: "row", alignItems: "center", gap: 14, paddingHorizontal: 18, paddingVertical: 6, backgroundColor: selected ? roles.ink + "12" : "transparent" }}>
        <View style={{ width: 24, alignItems: "center" }}>
          {byProvider ? <ProviderIcon provider={model.provider} name={model.providerName} size={22} /> : <ModelMark model={model.id} name={model.name} provider={model.provider} size={22} />}
        </View>
        <View style={{ flex: 1, minWidth: 0 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <T numberOfLines={2} style={[type.label, { flexShrink: 1, fontSize: 16, lineHeight: 21, color: model.available ? roles.ink : roles.muted }]}>{model.name}</T>
            {starred && <Star size={11} color={roles.muted} fill={roles.muted} />}
          </View>
          {!!subtitle && <T variant="footnote" color={roles.muted} numberOfLines={1}>{subtitle}</T>}
        </View>
        {selected && <Check size={18} color={roles.muted} strokeWidth={2.4} />}
      </Tap>
    </HoldMenu>
  );
});

/** A quiet row of the list that does one thing: more models, older ones. */
function ListAction({ label, spoken, open, onPress }: { label: string; spoken?: string; open?: boolean; onPress: () => void }) {
  const roles = useRoles();
  const type = useFaceType();
  const Icon = open ? ChevronUp : ChevronDown;
  return (
    <Tap onPress={onPress} feel="select" sink={1} hitSlop={0} accessibilityRole="button" accessibilityLabel={spoken ?? label} accessibilityState={open === undefined ? undefined : { expanded: open }}
      style={{ minHeight: 48, flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: 18, paddingVertical: 10 }}>
      <T style={[type.label, { flexShrink: 1, color: roles.accentText }]}>{label}</T>
      <Icon size={16} color={roles.accentText} strokeWidth={2.4} />
    </Tap>
  );
}

/**
 * Picks the model and thinking level for the computer, its routines ("routines": the Default
 * routines model), a bot, a chat, a project chat's next message ("message": handed back to the composer; `id` is the agent), or a routine being edited ("routine": the choice goes back to the
 * editor, which saves it with the routine; `id` is the routine's bot).
 */
export default function ModelPicker(props: { scope?: Scope; id?: string; close?: () => void } = {}) {
  const route = useLocalSearchParams<{ scope?: string; id?: string }>();
  // Beside a chat it is told what to pick for and how it closes; as a route it reads its own.
  const { scope = "global", id } = props.scope ? props : route;
  if (!isScope(scope)) return <Sheet title="Model"><EmptyState title="Unknown model setting" /></Sheet>;
  return <Picker key={JSON.stringify([scope, id])} scope={scope} id={id} close={props.close ?? goBack} />;
}

const goBack = () => router.back();

function Picker({ scope, id, close }: { scope: Scope; id?: string; close: () => void }) {
  const chat = useChat(scope === "chat" ? id : undefined);
  const bot = useBot(scope === "chat" ? chat?.botId : ITEM_SCOPES.includes(scope) ? id : undefined);
  const [routine] = useState(() => scope === "routine" ? heldRoutineModel() : null);
  const [message] = useState(() => scope === "message" ? heldMessageModel() : null);
  useEffect(() => () => {
    if (routine) releaseRoutineModel(routine);
    if (message) releaseMessageModel(message);
  }, [routine, message]);
  const held = routine ?? message;
  const itemHost = chat?.hostId ?? bot?.hostId;
  const host = usePickerHost(itemHost);
  const [openedOn] = useState(host.id);
  const context = { settings: host.settings, bot, chat, held, coordinator: message?.coordinator, routineChat: chat?.schedules?.some((entry) => entry.routine) };
  const scopes = pickerScopes(scope, host.access, context);
  if (openedOn && openedOn !== host.id) return <Sheet title="Model"><EmptyState title="Computer changed" text="Close this sheet and choose the model again." /></Sheet>;
  if (!scopes.includes(scope)) return <Sheet title="Model"><EmptyState title="You can't change this model" /></Sheet>;
  return <Editor key={JSON.stringify([host.id, host.access.memberId, bot?.id, scope, host.live])} target={pickerTarget(scope, context)} host={host} itemHost={itemHost} itemHostName={chat?.hostName ?? bot?.hostName} bot={bot} held={held} chatId={chat?.id} close={close} />;
}

type EditorProps = {
  target: PickerTarget; host: ReturnType<typeof usePickerHost>; bot?: Bot; chatId?: string;
  itemHost?: string; itemHostName?: string; held: ReturnType<typeof heldRoutineModel>;
  close: () => void;
};

function Editor({ target, host, itemHost, itemHostName, bot, held, chatId, close }: EditorProps) {
  const { scope, saved, inherited, source, savedSpeed, inheritedSpeed } = target;
  const { colors, dark } = useTheme();
  const type = useFaceType();
  const owner = bot && ITEM_SCOPES.includes(scope) ? bot : undefined;
  const tint = useMemo(() => owner ? faceColors(lookOf(owner), colorOf(owner)) : faceColors({ head: "", palette: "" }, hexToRgb(colors.accent) ? colors.accent : "#6f6f78"), [owner, colors.accent]);
  const roles = useFaceRoles(tint);
  // A reply is under way in this chat: it keeps the model it began on.
  const replying = useApp((s) => !!chatId && s.running?.[chatId]?.status === "Working");
  const words = pickerWords(target, bot?.name);
  const settings = host.settings;
  const speedAllowed = supports(host.access, "fast-mode-v1") && ["chat", "bot", "global"].includes(scope);
  const [speedEdit, setSpeedEdit] = useState<FastMode | null>();
  const speed = speedEdit === undefined ? savedSpeed : speedEdit;
  const effectiveSpeed = speed ?? (scope === "global" ? "off" : inheritedSpeed);
  const listHost = useItemListHost(itemHost);
  const modelsState = useModelsFor(itemHost, scope === "computerUse");
  const providersState = useProvidersFor(itemHost);
  const hostMeta = useListHostMeta(listHost, listHost ? itemHostName : undefined);
  const catalog = modelsState.value;
  // Botkins Router ("model-router-v1") is a model choice for chats, bots and the defaults, never a backup, compaction or upkeep model.
  const allowRouter = routerAllowed(scope, host.access);
  const models = useMemo(() => allowRouter ? catalog : catalog?.filter((m) => m.provider !== "botkins-router"), [catalog, allowRouter]);
  const providers = providersState.value;
  const defaultProvider = defaultProviderOf(providers);
  const retry = () => {
    void modelsState.reload();
    void providersState.reload();
  };

  const [edit, setChoice] = useState<ModelChoice | null>();
  const choice = edit === undefined ? saved : edit;
  const favorites = usePrefs((prefs) => prefs.favoriteModels);
  const picks = usePrefs((prefs) => prefs.modelPicks);
  const [refreshing, setRefreshing] = useState(false);
  const mounted = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const [query, setQuery] = useState("");
  // The filter tapped, the one the picker opened on, and the providers whose older models are open.
  const [tapped, setTapped] = useState<string>();
  const [opened, setOpened] = useState<string>();
  const [expanded, setExpanded] = useState<string[]>([]);
  // How many pages of models each provider shows, and a search's matches: one each when the
  // picker opens, and a new search starts its matches at one.
  const [pages, setPages] = useState<Record<string, number>>({});
  const [searchPages, setSearchPages] = useState(1);
  const search = (text: string) => {
    setQuery(text);
    setSearchPages(1);
  };
  const [busy, setBusy] = useState(false);

  const chosen = findModel(models ?? [], choice ?? undefined, defaultProvider);
  const inheritedModel = findModel(models ?? [], inherited, defaultProvider);
  const activeModel = choice ? chosen : inheritedModel;
  const effective = choice ?? inherited;
  const speeds = activeModel?.fastModes;
  const savedMissing = !!saved && !!models && !findModel(models, saved, defaultProvider);

  const older = useMemo(() => olderModels(models ?? []), [models]);
  const filters = useMemo(() => pickerFilters(models ?? [], (id) => providers?.find((p) => p.id === id)?.name ?? id), [models, providers]);
  const quick = useMemo(() => quickPicks(models ?? [], favorites ?? [], picks, host.id ?? ""), [models, favorites, picks, host.id]);
  // It opens on the quick picks, or else the current model's provider, and stays put as stars change.
  const home = quick.length ? QUICK : activeModel?.provider ?? filters[0]?.provider ?? QUICK;
  if (opened === undefined && models?.length) setOpened(home);
  const wanted = tapped ?? opened ?? home;
  // A list that was replaced may not have that provider any more.
  const filter = wanted === QUICK || filters.some((f) => f.provider === wanted) ? wanted : home;
  const searching = !!query.trim();
  const inList = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (needle) return (models ?? []).filter((m) => [m.name, m.id, m.providerName, m.group, m.description].some((text) => text?.toLowerCase().includes(needle)));
    return filter === QUICK ? [] : (models ?? []).filter((m) => (m.provider ?? "") === filter);
  }, [models, query, filter]);
  const open = expanded.includes(filter);
  // Older versions wait behind a row, but never the one in use.
  const behind = searching ? [] : inList.filter((m) => older.has(m) && m !== activeModel);
  const hasOlder = !searching && (open ? inList.some((m) => older.has(m)) : behind.length > 0);
  const groups = useMemo(() => groupModels(searching ? inList
    : [...inList.filter((m) => !older.has(m) || (!open && m === activeModel)), ...(open ? inList.filter((m) => older.has(m)) : [])]),
    [inList, searching, older, open, activeModel]);
  // Only a page of a long list is drawn (a provider can list hundreds); the chosen one is always among
  // them. A search pages its matches across every provider.
  const paged = useMemo(() => {
    const isChosen = (model: ModelInfo) => !!activeModel && model === activeModel;
    return searching
      ? pageMatches<ModelInfo, Section, ModelGroup>(groups, searchPages, isChosen)
      : { groups: pageGroups<ModelInfo, Section, ModelGroup>(groups, pages, isChosen), rest: 0 };
  }, [groups, searching, searchPages, pages, activeModel]);

  const pick = (model?: ModelInfo, effort?: string) => {
    // A quick pick comes back at the level it was last set at.
    setChoice(model ? pickModel(model, effort ?? effective?.reasoningEffort, activeModel?.provider) : null);
    if (speedEdit && speedEdit !== "off" && !(model ?? inheritedModel)?.fastModes?.[speedEdit]) setSpeedEdit(undefined);
  };
  const fast = speedAllowed && !!models?.length && !isRouterChoice(activeModel);
  const patch = pickerChange(target, choice, fast ? speedEdit : undefined);
  const valid = validSelection(choice, fast ? speedEdit : undefined, activeModel);
  const canApply = !!patch && host.live && !busy && !refreshing && !!models && valid;
  const refresh = async () => {
    setRefreshing(true);
    if (host.access.member || !supports(host.access, "models-refresh-v1")) await modelsState.reload();
    else if (scope === "computerUse") await attempt(refreshComputerModels(host.id));
    else await attempt(refreshModels({ hostId: host.id }));
    setRefreshing(false);
  };
  const keep = () => {
    if (choice && chosen) setPrefs({ modelPicks: rememberPick(usePrefs.getState().modelPicks, favoriteKey(host.id ?? "", chosen), choice.reasoningEffort ?? chosen.defaultEffort, Date.now()) });
  };
  const save = async () => {
    if (!canApply || !patch || !host.id) return;
    if (scope === "routine" || scope === "message") {
      if (!held || held !== (scope === "routine" ? heldRoutineModel() : heldMessageModel())) return;
      held.set(choice);
      keep();
      close();
      return;
    }
    setBusy(true);
    const id = host.unified && patch.id ? unscopeId(patch.id) : patch.id;
    const request = callHost(host.id, "setModel", scope, id, choice, ...(patch.fastMode === undefined ? [] : [patch.fastMode]));
    const done = await attempt(request.then(() => true));
    if (done) keep();
    if (!mounted.current) return;
    setBusy(false);
    if (done) close();
  };

  const levels = activeModel?.available ? activeModel.efforts : [];
  const level = effective?.reasoningEffort ?? "";
  const shownLevel = levels[sliderIndex(levels, level, activeModel?.defaultEffort)];
  const routed = isRouterChoice(activeModel);
  const issue = levelIssue(effective, activeModel, effortLabel);
  const pickLevel = (next: string) => {
    if (!activeModel || !levels.includes(next)) return;
    const made = chooseModel(activeModel, next === activeModel.defaultEffort ? undefined : next);
    // Back on exactly what is inherited, with nothing saved here, is no change at all.
    const same = !saved && inherited && activeModel === inheritedModel && next === (inherited.reasoningEffort ?? inheritedModel?.defaultEffort);
    setChoice(same ? null : made);
  };
  const inheritHelp = inherited ? describeChoice(inherited, models, defaultProvider).label + " · " + source : scope === "botBackup" && !settings?.backupModel ? "None set in Models" : INHERIT_HELP[scope];
  const fastOn = effectiveSpeed !== "off";
  const savedEffective = savedSpeed ?? (scope === "global" ? "off" : inheritedSpeed);
  // Every scope but the global default can go back to what it follows. A named mode (Automatic, No
  // backup model) is a choice of its own, so it stays on show; a default shows only once it can be reset.
  const clears = scope !== "global" && (!!choice || !["chat", "bot", "message", "routine"].includes(scope));

  // The card: the model in force, who serves it and what is left, the level and where it comes from.
  const limits = useProviderUsage(listHost ?? undefined);
  const cardProvider = activeModel?.provider ?? (effective ? effective.provider ?? defaultProvider : undefined);
  const usage = cardProvider ? limits.of(cardProvider) : undefined;
  const status = providers?.find((p) => p.id === cardProvider);
  const left = primaryLimit(usage)?.percentRemaining;
  const described = effective ? describeChoice(effective, models, defaultProvider) : undefined;
  const cardName = described?.name ?? (words.clear || "No model chosen");
  const cardNote = cardProvider
    ? planLine(activeModel?.providerName ?? status?.name ?? described?.providerLabel ?? cardProvider, status?.plan ?? usage?.plan, left, usage?.account === "api-key")
    : INHERIT_HELP[scope] ?? "";
  const lowTone = left === undefined ? "ok" : limitTone(left);
  const whiteMark = !dark || modelMaker(effective?.model, cardProvider)?.mark === "claude";
  // The card says where the level comes from. A model without levels says where it comes from here.
  const origin = levels.length ? (target.kept ? words.own : "") : choice || scope === "global" ? words.own : inherited ? words.inherited : "";

  const card = !!models?.length && (
    <View style={{ gap: space.sm, paddingBottom: 4 }}>
      <View style={{ borderRadius: 24, backgroundColor: roles.surface, padding: 12, gap: 10 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
          <View style={{ width: 38, height: 38, borderRadius: 19, backgroundColor: whiteMark ? "#ffffff" : roles.base, alignItems: "center", justifyContent: "center" }}>
            {!!effective && <ModelMark model={effective.model} name={cardName} provider={cardProvider} size={20} />}
          </View>
          <View style={{ flex: 1, minWidth: 0 }} accessible accessibilityLabel={[cardName, cardNote].filter(Boolean).join(", ")}>
            <T numberOfLines={2} style={[type.title, { fontSize: 20, lineHeight: 24, letterSpacing: -0.2, color: roles.ink }]}>{cardName}</T>
            {!!cardNote && <T variant="footnote" numberOfLines={2} color={lowTone === "out" ? "danger" : lowTone === "low" ? "warning" : roles.muted}>{cardNote}</T>}
          </View>
          {fast && (!!speeds?.fast || !!speeds?.ultrafast || fastOn) && (
            <Tap onPress={() => setSpeedEdit(fastFlip(!fastOn, speeds, savedEffective))} disabled={busy || !fastCanChange(speeds, effectiveSpeed)} feel="select" hitSlop={4}
              accessibilityRole="switch" accessibilityLabel="Fast mode" accessibilityState={{ checked: fastOn, disabled: busy || !fastCanChange(speeds, effectiveSpeed) }}
              accessibilityValue={{ text: fastOn ? effortLabel(effectiveSpeed) : "Off" }}
              style={{ width: 40, height: 40, borderRadius: 20, alignItems: "center", justifyContent: "center", borderWidth: 1, borderColor: fastOn ? roles.solid : roles.boundary, backgroundColor: fastOn ? roles.solid : "transparent" }}>
              <Zap size={17} color={fastOn ? roles.inverse : roles.ink} fill={fastOn ? roles.inverse : "transparent"} strokeWidth={2.2} />
            </Tap>
          )}
          {shownLevel !== undefined && (
            <View style={{ maxWidth: "40%", alignItems: "flex-end" }} accessible accessibilityLabel={issue ? "Choose a level" : effortLabel(shownLevel) + ", " + levelFrom(target, bot?.name, choice)}>
              <T style={[type.label, { fontSize: 16, color: roles.ink, textAlign: "right" }]}>{issue ? "Choose a level" : effortLabel(shownLevel)}</T>
              {!issue && <T variant="footnote" color={roles.muted} numberOfLines={2} style={{ textAlign: "right" }}>{levelFrom(target, bot?.name, choice)}</T>}
            </View>
          )}
        </View>
        {levels.length > 0 ? (
          <ThinkingSlider label={routed ? "Level" : "Reasoning"} levels={levels} value={level} usual={activeModel?.defaultEffort} disabled={busy} onChange={pickLevel}
            colors={{ track: roles.base, line: mix(roles.surface, roles.ink, 0.17), dot: mix(roles.base, roles.ink, 0.25), ball: dark ? "#ffffff" : "#66756f" }} />
        ) : !!activeModel && <T variant="footnote" color={roles.muted}>This model sets its own reasoning.</T>}
        {!!issue && <T variant="footnote" color={roles.ink} accessibilityLiveRegion="polite" accessibilityRole="alert">{issue}</T>}
        {routed && !issue && level in LEVEL_TEXT && <T variant="footnote" color={roles.muted}>{LEVEL_TEXT[level as keyof typeof LEVEL_TEXT].about}</T>}
        {fast && fastOn && <T variant="footnote" color={roles.muted}>
          {speeds?.[effectiveSpeed] ? effortLabel(effectiveSpeed) + " uses your plan allowance much faster."
            : effortLabel(effectiveSpeed) + " is unavailable for this model. Turns use standard speed."}
        </T>}
      </View>
      {clears && (
        <Tap onPress={() => pick()} disabled={busy} feel="select" sink={1} hitSlop={0} accessibilityRole="button" accessibilityLabel={[words.clear, inheritHelp].filter(Boolean).join(", ")} accessibilityState={{ selected: !choice, disabled: busy }}
          style={{ minHeight: 48, paddingVertical: 6, paddingHorizontal: 14, borderRadius: 16, backgroundColor: roles.ink + "0f", flexDirection: "row", alignItems: "center", gap: 12 }}>
          <Undo2 size={18} color={roles.ink} strokeWidth={2.2} />
          <View style={{ flex: 1, minWidth: 0 }}>
            <T style={[type.label, { color: roles.ink }]}>{words.clear}</T>
            {!!inheritHelp && <T variant="footnote" color={roles.muted} numberOfLines={2}>{inheritHelp}</T>}
          </View>
          {!choice && <Check size={18} color={roles.ink} strokeWidth={2.4} />}
        </Tap>
      )}
      {scope === "bot" && <T variant="footnote" color={roles.muted}>For new chats. Chats you already have keep their model.</T>}
      {replying && <T variant="footnote" color={roles.muted}>The reply under way keeps its model. A change starts with your next message.</T>}
      {!!choice && !issue && !valid && <T variant="footnote" color={roles.ink} accessibilityLiveRegion="polite">{describeChoice(choice, models, defaultProvider).name + " isn\u2019t available now. Choose another model."}</T>}
    </View>
  );

  const chip = (value: string, name: string, mark: boolean) => {
    const on = !searching && filter === value;
    return (
      <Tap key={value} onPress={() => { setTapped(value); search(""); }} feel="select" hitSlop={{ top: 4, bottom: 4 }}
        accessibilityRole="button" accessibilityLabel={name} accessibilityState={{ selected: on }}
        style={{ minHeight: 40, minWidth: mark ? undefined : 44, paddingHorizontal: mark ? 13 : 0, borderRadius: 999, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 7, backgroundColor: on ? tint.fill : roles.ink + "12" }}>
        {mark ? <ProviderIcon provider={value} name={name} size={15} /> : <Star size={17} color={on ? tint.ink : roles.ink} fill={on ? tint.ink : roles.ink} />}
        {mark && <T style={[type.label, { color: on ? tint.ink : roles.ink }]}>{name}</T>}
      </Tap>
    );
  };
  const chips = filters.length > 0 && (
    <ScrollView horizontal showsHorizontalScrollIndicator={false} keyboardShouldPersistTaps="handled" style={{ flexGrow: 0 }}
      contentContainerStyle={{ gap: 8, paddingHorizontal: 14, paddingVertical: 8 }}>
      {chip(QUICK, "Quick picks", false)}
      {filters.map((f) => chip(f.provider, f.name || "Other models", true))}
    </ScrollView>
  );

  // What is left of another provider's plan, when it says: "62% of weekly left · resets Mon".
  const listUsage = !searching && filter !== QUICK && filter !== cardProvider ? limits.of(filter) : undefined;
  const listLeft = limitLine(listUsage);
  const listPercent = primaryLimit(listUsage)?.percentRemaining;
  const listTone = listPercent === undefined ? "ok" : limitTone(listPercent);
  const enabled = providers?.filter((p) => p.enabled) ?? [];
  const notes = [
    names(enabled.filter((p) => !p.connected && !p.starting).map((p) => p.name), "not connected."),
    names(enabled.filter((p) => p.starting).map((p) => p.name), "starting…"),
  ].filter(Boolean).join(" ");
  const row = (model: ModelInfo, note: string, byProvider?: boolean, effort?: string) => (
    <ModelRow key={modelKey(model)} model={model} note={note} byProvider={byProvider} effort={effort} selected={activeModel === model} hostId={host.id} onPick={pick} />
  );
  const hint = (text: string) => <T variant="footnote" color={roles.muted} center style={{ paddingHorizontal: 18, paddingVertical: space.xl }}>{text}</T>;

  return (
    <Roles.Provider value={roles}>
    <ModelSheet title={words.title} roles={roles} note={[choice && patch ? "Not applied yet" : origin, hostMeta.name].filter(Boolean).join(" · ")}
      refresh={{ busy: refreshing, disabled: refreshing || !host.live || busy, run: () => void refresh() }}
      card={card} filters={chips} listKey={searching ? "search" : filter}
      search={!!models?.length && <SearchField value={query} onChange={search} close={close} />}
      apply={words.apply} onApply={() => void save()} dirty={!!patch} disabled={!canApply} busy={busy}>
      {!models ? (
        modelsState.error && !modelsState.loading ? (
          <EmptyState {...hostListErrorMessage(modelsState.error, hostMeta.name, hostMeta.disconnected)} action="Retry" onAction={retry} />
        ) : (
          <Loading label="Loading models" delay={0} />
        )
      ) : models.length === 0 && !saved ? (
        <EmptyState title="No models yet" action="Model providers" onAction={() => router.dismissTo("/models")} />
      ) : (
        <View accessibilityRole="radiogroup" accessibilityLabel="Models">
          {!!listLeft && <T variant="footnote" color={listTone === "out" ? "danger" : listTone === "low" ? "warning" : roles.muted} style={{ paddingHorizontal: 18, paddingVertical: 4 }}>{listLeft}</T>}
          {savedMissing && saved && !searching && (
            <Tap onPress={() => setChoice(saved)} disabled sink={1} hitSlop={0} accessibilityRole="radio" accessibilityLabel={saved.model + ", Unavailable"} accessibilityState={{ checked: sameChoice(choice, saved), disabled: true }}
              style={{ minHeight: 54, flexDirection: "row", alignItems: "center", gap: 14, paddingHorizontal: 18 }}>
              <ModelMark model={saved.model} provider={saved.provider} size={22} />
              <View style={{ flex: 1, minWidth: 0 }}>
                <T numberOfLines={2} style={[type.label, { color: roles.muted }]}>{saved.model}</T>
                <T variant="footnote" color={roles.muted}>Unavailable</T>
              </View>
            </Tap>
          )}
          {!searching && filter === QUICK ? (
            quick.length ? quick.map(({ model, effort }) => row(model, [model.providerName, effort && effortLabel(effort)].filter(Boolean).join(" · "), true, effort))
              : hint("Star a model to see it here. Hold a model to star it.")
          ) : (
            <>
              {paged.groups.map(({ group, sections, rest }) => (
                <View key={group.provider}>
                  {searching && <Label style={{ marginTop: space.sm, marginBottom: 2, paddingHorizontal: 18 }}>{group.name}</Label>}
                  {sections.map((section) => (
                    <View key={section.title ?? ""}>
                      {!!section.title && group.sections.length > 1 && <Label style={{ marginTop: space.xs, marginBottom: 2, paddingHorizontal: 18 }}>{section.title}</Label>}
                      {section.models.map((model) => row(model, modelSubtitle(model), searching))}
                    </View>
                  ))}
                  {rest > 0 && <ListAction label={moreLabel(rest)} spoken={moreAccessibilityLabel(rest, group.name)} onPress={() => setPages((all) => ({ ...all, [group.provider]: (all[group.provider] ?? 1) + 1 }))} />}
                </View>
              ))}
              {paged.rest > 0 && <ListAction label={moreLabel(paged.rest)} spoken={moreAccessibilityLabel(paged.rest)} onPress={() => setSearchPages((n) => n + 1)} />}
              {hasOlder && <ListAction label={open ? "Hide older models" : olderLabel(behind.length)} open={open}
                onPress={() => setExpanded(open ? expanded.filter((id) => id !== filter) : [...expanded, filter])} />}
              {searching && !inList.length && hint("No models match")}
            </>
          )}
          {!searching && (
            <Tap onPress={() => router.dismissTo("/models")} feel="select" sink={1} hitSlop={0} accessibilityRole="button" accessibilityLabel={[notes, "Model providers"].filter(Boolean).join(" ")}
              style={{ minHeight: 48, justifyContent: "center", paddingHorizontal: 18, paddingVertical: 8 }}>
              {!!notes && <T variant="footnote" color={roles.muted}>{notes}</T>}
              <T variant="subhead" weight="600" color={roles.accentText}>Model providers</T>
            </Tap>
          )}
        </View>
      )}
    </ModelSheet>
    </Roles.Provider>
  );
}

/** "Claude and Kiro not connected.", or nothing for none. */
const names = (list: string[], rest: string) =>
  list.length ? (list.length < 2 ? list[0] : list.slice(0, -1).join(", ") + " and " + list.at(-1)) + " " + rest : "";

function SearchField({ value, onChange, close }: { value: string; onChange: (text: string) => void; close: () => void }) {
  const { dark, type } = useTheme();
  const roles = useRoles();
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: FACE_TOUCH, paddingHorizontal: 16, borderRadius: 999, backgroundColor: roles.ink + "12" }}>
      <Search size={17} color={roles.muted} strokeWidth={2.4} />
      <TextInput
        value={value}
        onChangeText={onChange}
        onKeyPress={({ nativeEvent }) => { if (nativeEvent.key === "Escape") close(); }}
        placeholder="Search all models"
        placeholderTextColor={roles.muted}
        keyboardAppearance={dark ? "dark" : "light"}
        selectionColor={roles.accent}
        autoCorrect={false}
        autoCapitalize="none"
        clearButtonMode="while-editing"
        returnKeyType="search"
        maxFontSizeMultiplier={1.3}
        accessibilityLabel="Search all models"
        style={[type.callout, { flex: 1, color: roles.ink, paddingVertical: 0 }]}
      />
    </View>
  );
}
