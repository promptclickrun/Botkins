// The model picker's rows and provider headings are adapted from T3 Code (MIT):
// apps/mobile/src/features/threads/ThreadSettingsRows.shared.tsx, ThreadSettingsRows.tsx and the
// ProviderHeader in ThreadSettingsSheet.tsx. See THIRD-PARTY-NOTICES.txt.
import { router, useLocalSearchParams } from "expo-router";
import { Check, ChevronDown, ChevronsDownUp, ChevronsUpDown, ChevronUp, Info, RefreshCw, Search, Star, Undo2 } from "lucide-react-native";
import { createContext, memo, type ReactNode, useContext, useEffect, useMemo, useRef, useState } from "react";
import { TextInput, useWindowDimensions, View } from "react-native";
import type { Bot, FastMode, ModelChoice, ModelInfo } from "@/link/types";
import { refreshComputerModels, refreshModels, useBot, useChat, useItemListHost, useListHostMeta, useModelsFor, useProvidersFor } from "@/state/hooks";
import { unscopeId } from "@/state/unified";
import { favoriteKey, levelIssue, pickerChange, pickerScopes, pickerTarget, pickerWords, pickModel, routerAllowed, sameChoice, scopeNames, supports, validSelection, type PickerScope as Scope, type PickerTarget } from "../../../../desktop/src/shared/modelPicker";
import { usePickerHost } from "./ModelPickerHost";
import { hostListErrorMessage } from "@/state/hostListError";
import { attempt, callHost } from "@/state/link";
import { useApp } from "@/state/store";
import { setPrefs, usePrefs } from "@/state/prefs";
import { colorOf, lookOf } from "@/data/botLook";
import { faceColors, hexToRgb } from "../../../../desktop/src/shared/face";
import type { FaceRoles } from "../../../../desktop/src/shared/faceTokens";
import { FACE_TOUCH, useFaceRoles, useFaceType } from "@/features/face/tokens";
import { chooseModel, effortLabel, findModel, groupModels, type ModelGroup, modelKey } from "@/state/models";
import { heldMessageModel, releaseMessageModel } from "@/features/projects/projectChat";
import { heldRoutineModel, releaseRoutineModel } from "@/features/work/routineModel";
import { useProviderUsage } from "@/state/providerUsage";
import { Badge, EmptyState, haptic, IconButton, Label, Loading, ProviderIcon, Sheet, space, T, Tap, useTheme } from "@/ui";
import { contextFact } from "./facts";
import { isRouterChoice, LEVEL_TEXT } from "./modelRouter";
import { ModelMark } from "./ModelMark";
import { ModelSheet } from "./ModelSheet";
import { ReasoningChoice } from "./ReasoningChoice";
import { fastCanChange, fastFlip } from "./thinking";
import { FastSwitch } from "./ThinkingSlider";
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

/**
 * A model's row (T3 Code's): the maker's mark, the name with a muted line under it, a checkmark when it is
 * the one in force, and buttons to star it and read about it.
 */
function Choice({
  title,
  subtitle,
  leading,
  selected,
  disabled,
  badge,
  onPress,
  onInfo,
  favorite,
  onStar,
}: {
  title: string;
  subtitle?: string;
  leading?: ReactNode;
  selected: boolean;
  disabled?: boolean;
  badge?: string;
  onPress: () => void;
  onInfo?: () => void;
  favorite?: boolean;
  onStar?: () => void;
}) {
  const roles = useRoles();
  const type = useFaceType();
  return (
    <View style={{ minHeight: FACE_TOUCH, flexDirection: "row", alignItems: "center", borderBottomWidth: 1, borderBottomColor: roles.hairline }}>
      <Tap
        onPress={onPress}
        disabled={disabled}
        feel="select"
        sink={1}
        hitSlop={0}
        accessibilityRole="radio"
        accessibilityLabel={title + (subtitle ? ", " + subtitle : "") + (badge ? ", " + badge : "")}
        accessibilityState={{ checked: selected, disabled: !!disabled }}
        style={{ flex: 1, minWidth: 0, minHeight: FACE_TOUCH, flexDirection: "row", alignItems: "center", gap: 14 }}
      >
        {leading}
        <View style={{ flex: 1, minWidth: 0, paddingVertical: 6 }}>
          <View style={{ alignItems: "flex-start", gap: space.xs }}>
            <T numberOfLines={2} style={[type.label, { fontSize: 16, lineHeight: 21, color: disabled ? roles.muted : roles.ink }]}>
              {title}
            </T>
            {!!badge && <Badge label={badge} tone="accent" />}
          </View>
          {!!subtitle && (
            <T variant="footnote" color={roles.muted} numberOfLines={1}>
              {subtitle}
            </T>
          )}
        </View>
        {selected && <Check size={20} color={roles.ink} strokeWidth={2.4} />}
      </Tap>
      {onStar && <Tap onPress={onStar} feel="select" hitSlop={0} accessibilityRole="button" accessibilityLabel={"Favorite " + title} accessibilityState={{ selected: favorite }} style={{ width: FACE_TOUCH, minHeight: FACE_TOUCH, alignItems: "center", justifyContent: "center" }}>
        <Star size={18} color={favorite ? roles.accent : roles.muted} fill={favorite ? roles.accent : "none"} />
      </Tap>}
      {onInfo && (
        <Tap onPress={onInfo} feel="select" sink={0.9} hitSlop={0} accessibilityRole="button" accessibilityLabel={"About " + title} style={{ width: FACE_TOUCH, minHeight: FACE_TOUCH, alignItems: "center", justifyContent: "center" }}>
          <Info size={18} color={roles.muted} strokeWidth={2.2} />
        </Tap>
      )}
    </View>
  );
}

/** What a model's row says under its name: its window when known, then its description. */
const modelSubtitle = (model: ModelInfo) => (model.available ? [contextFact(model), model.description].filter(Boolean).join(" · ") || undefined : "Not on this account");

/** Pickers for one bot, chat, routine or message: they list the models of the computer it runs on. */
const ITEM_SCOPES: ReadonlyArray<Scope> = ["chat", "bot", "botBackup", "routine", "message"];
const openInfo = (model: ModelInfo, hostId?: string | null) =>
  router.push({ pathname: "/chat/model-info", params: { model: model.id, provider: model.provider ?? "", ...(model.computerDuplex && { computerUse: "1" }), ...(hostId ? { hostId } : {}) } });

/**
 * One model's row. Memoized, with callbacks that take the model, so a keystroke in the search
 * redraws only the rows that come or go, not every row on screen.
 */
const ModelRow = memo(function ModelRow({ model, selected, hostId, onPick }: { model: ModelInfo; selected: boolean; hostId?: string | null; onPick: (model: ModelInfo) => void }) {
  const key = favoriteKey(hostId ?? "", model);
  const favorite = usePrefs((prefs) => prefs.favoriteModels?.includes(key) ?? false);
  return (
    <Choice
      leading={<ModelMark model={model.id} name={model.name} provider={model.provider} size={22} />}
      favorite={favorite}
      onStar={() => {
        const keys = usePrefs.getState().favoriteModels ?? [];
        setPrefs({ favoriteModels: favorite ? keys.filter((k) => k !== key) : [...keys, key] });
      }}
      title={model.name}
      subtitle={modelSubtitle(model)}
      badge={model.recommended && model.available ? "Recommended" : undefined}
      selected={selected}
      disabled={!model.available}
      onPress={() => onPick(model)}
      onInfo={() => openInfo(model, hostId)}
    />
  );
});

/** The row under a page of models that draws the next page: "Show 25 more", or "Show the last 3". */
function MoreRow({ rest, providerName, onPress }: { rest: number; providerName?: string; onPress: () => void }) {
  const roles = useRoles();
  return (
    <Tap onPress={onPress} feel="select" sink={1} hitSlop={0} accessibilityRole="button" accessibilityLabel={moreAccessibilityLabel(rest, providerName)}>
      <View style={{ minHeight: 48, paddingVertical: 10, flexDirection: "row", alignItems: "center", gap: space.md }}>
        <ChevronDown size={18} color={roles.accent} strokeWidth={2.2} />
        <T variant="callout" color={roles.accentText} weight="500" style={{ flex: 1 }}>
          {moreLabel(rest)}
        </T>
      </View>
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
  const { colors } = useTheme();
  const type = useFaceType();
  const { fontScale, height } = useWindowDimensions();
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
  const [favoritesOnly, setFavoritesOnly] = useState(false);
  const favorites = usePrefs((prefs) => prefs.favoriteModels);
  const [refreshing, setRefreshing] = useState(false);
  const mounted = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const [query, setQuery] = useState("");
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
  const speeds = activeModel?.fastModes;
  const savedMissing = !!saved && !!models && !findModel(models, saved, defaultProvider);
  const groups = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const shown = (models ?? []).filter((m) => (!favoritesOnly || favorites?.includes(favoriteKey(host.id ?? "", m))) &&
      (!needle || [m.name, m.id, m.providerName, m.group, m.description].some((text) => text?.toLowerCase().includes(needle))));
    return groupModels(shown);
  }, [models, query, favoritesOnly, favorites, host.id]);

  // A provider folds shut to get its models out of the way. A search opens them all while it lasts.
  const folded = usePrefs((prefs) => prefs.foldedProviders);
  // What is left of each provider's plan, shown under its name while a model is chosen.
  const limits = useProviderUsage(listHost ?? undefined);
  const searching = !!query.trim() || favoritesOnly;
  // Only a page of each provider's models is drawn (a provider can list hundreds); the chosen one is
  // always among them. A search pages its matches across every provider.
  const pinned = activeModel;
  const paged = useMemo(() => {
    const isChosen = (model: ModelInfo) => !!pinned && model === pinned;
    return searching
      ? pageMatches<ModelInfo, Section, ModelGroup>(groups, searchPages, isChosen)
      : { groups: pageGroups<ModelInfo, Section, ModelGroup>(groups, pages, isChosen), rest: 0 };
  }, [groups, searching, searchPages, pages, pinned]);
  const more = (provider: string) => setPages((all) => ({ ...all, [provider]: (all[provider] ?? 1) + 1 }));
  const isFolded = (provider: string) => !searching && folded.includes(provider);
  const fold = (provider: string) => {
    haptic.select();
    setPrefs({ foldedProviders: folded.includes(provider) ? folded.filter((id) => id !== provider) : [...folded, provider] });
  };
  const allFolded = groups.length > 0 && groups.every((group) => folded.includes(group.provider));
  const foldAll = () => {
    haptic.select();
    setPrefs({ foldedProviders: allFolded ? [] : groups.map((group) => group.provider) });
  };

  const pick = (model?: ModelInfo) => {
    setChoice(model ? pickModel(model, (choice ?? inherited)?.reasoningEffort, activeModel?.provider) : null);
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
  const save = async () => {
    if (!canApply || !patch || !host.id) return;
    if (scope === "routine" || scope === "message") {
      if (!held || held !== (scope === "routine" ? heldRoutineModel() : heldMessageModel())) return;
      held.set(choice);
      close();
      return;
    }
    setBusy(true);
    const id = host.unified && patch.id ? unscopeId(patch.id) : patch.id;
    const request = callHost(host.id, "setModel", scope, id, choice, ...(patch.fastMode === undefined ? [] : [patch.fastMode]));
    const done = await attempt(request.then(() => true));
    if (!mounted.current) return;
    setBusy(false);
    if (done) close();
  };

  const levels = activeModel?.available ? activeModel.efforts : [];
  const level = (choice ?? inherited)?.reasoningEffort ?? "";
  const routed = isRouterChoice(activeModel);
  const issue = levelIssue(choice ?? inherited, activeModel, effortLabel);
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
  const heading = (text: string) => <T accessibilityRole="header" style={[type.title, { flex: 1, fontSize: 18, lineHeight: 23, letterSpacing: -0.2, color: roles.ink }]}>{text}</T>;
  const reasoning = !!models?.length && (
    <View style={{ gap: space.sm }}>
      <View style={{ minHeight: FACE_TOUCH, flexDirection: "row", alignItems: "center", gap: space.sm }}>
        {heading(routed ? "Level" : "Reasoning")}
        {fast && <FastSwitch on={fastOn} name={effortLabel(effectiveSpeed)} disabled={!fastCanChange(speeds, effectiveSpeed)} onChange={(on) => setSpeedEdit(fastFlip(on, speeds, savedEffective))} />}
      </View>
      {levels.length > 0 ? <ReasoningChoice label={routed ? "Level" : "Reasoning"} levels={levels} value={level} defaultEffort={activeModel?.defaultEffort} roles={roles} disabled={busy} onChange={pickLevel} />
        : <T variant="subhead" color={roles.muted}>{activeModel ? "This model sets its own reasoning." : "Choose a model first."}</T>}
      {!!issue && <T variant="footnote" color={roles.ink} accessibilityLiveRegion="polite" accessibilityRole="alert">{issue}</T>}
      {routed && !issue && level in LEVEL_TEXT && <T variant="footnote" color={roles.muted}>{LEVEL_TEXT[level as keyof typeof LEVEL_TEXT].about}</T>}
      {fast && fastOn && <T variant="footnote" color={roles.muted}>
        {speeds?.[effectiveSpeed] ? effortLabel(effectiveSpeed) + " uses your plan allowance much faster."
          : effortLabel(effectiveSpeed) + " is unavailable for this model. Turns use standard speed."}
      </T>}
      {scope !== "global" && (
        <Tap onPress={() => pick()} disabled={busy} feel="select" sink={1} hitSlop={0} accessibilityRole="button" accessibilityLabel={[words.clear, inheritHelp].filter(Boolean).join(", ")} accessibilityState={{ selected: !choice, disabled: busy }}
          style={{ minHeight: 52, paddingVertical: 6, flexDirection: "row", alignItems: "center", gap: 14 }}>
          <Undo2 size={20} color={roles.ink} strokeWidth={2.2} />
          <View style={{ flex: 1, minWidth: 0 }}>
            <T style={[type.label, { fontSize: 16, lineHeight: 21, color: roles.ink }]}>{words.clear}</T>
            {!!inheritHelp && <T variant="footnote" color={roles.muted} numberOfLines={2}>{inheritHelp}</T>}
          </View>
          {!choice && <Check size={20} color={roles.ink} strokeWidth={2.4} />}
        </Tap>
      )}
    </View>
  );
  // Reasoning stays in view beside a long list. A short window or large text scrolls it with the rest.
  const docked = height >= 640 && fontScale <= 1.35;
  return (
    <Roles.Provider value={roles}>
    <ModelSheet title={words.title} roles={roles} apply={words.apply} onApply={() => void save()} disabled={!canApply} busy={busy} footer={docked ? reasoning : undefined}>
      <View style={{ gap: 4 }} accessibilityLiveRegion="polite">
        <T accessibilityRole="header" style={[type.title, { color: roles.ink }]}>Intelligence</T>
        <T variant="subhead" color={roles.muted}>{[choice && patch ? "Not applied yet" : choice || scope === "global" ? words.own : words.inherited, hostMeta.name].filter(Boolean).join(" · ")}</T>
        {scope === "bot" && <T variant="footnote" color={roles.muted}>For new chats. Chats you already have keep their model.</T>}
        {replying && <T variant="footnote" color={roles.muted}>The reply under way keeps its model. A change starts with your next message.</T>}
      </View>
      <View style={{ minHeight: FACE_TOUCH, flexDirection: "row", alignItems: "center", gap: space.sm }}>
        {heading("Model")}
        <IconButton icon={RefreshCw} label={refreshing ? "Refreshing models" : "Refresh models"} disabled={refreshing || !host.live || busy} size={FACE_TOUCH} onPress={() => void refresh()} />
      </View>
      {!!models?.length && !!choice && !issue && !valid && <T variant="footnote" color={roles.ink} accessibilityLiveRegion="polite">{describeChoice(choice, models, defaultProvider).name + " isn\u2019t available now. Choose another model."}</T>}
      {!models ? (
        modelsState.error && !modelsState.loading ? (
          <EmptyState {...hostListErrorMessage(modelsState.error, hostMeta.name, hostMeta.disconnected)} action="Retry" onAction={retry} />
        ) : (
          <Loading label="Loading models" delay={0} />
        )
      ) : models.length === 0 && !saved ? (
        <EmptyState title="No models yet" action="Model providers" onAction={() => router.dismissTo("/models")} />
      ) : (
        <>
          {models.length > 0 && (
            <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
              <View style={{ flex: 1 }}>
                <SearchField value={query} onChange={search} close={close} />
              </View>
              <IconButton icon={Star} label="Favorites only" variant={favoritesOnly ? "accent" : "soft"} accessibilityState={{ selected: favoritesOnly }} size={44} onPress={() => { setFavoritesOnly(!favoritesOnly); setSearchPages(1); }} />
              {groups.length > 1 && !searching && <IconButton icon={allFolded ? ChevronsUpDown : ChevronsDownUp} label={allFolded ? "Open every provider" : "Fold every provider"} size={44} onPress={foldAll} />}
            </View>
          )}

          {savedMissing && saved && !searching && (
            <Choice leading={<ModelMark model={saved.model} provider={saved.provider} size={22} />} title={saved.model} subtitle="Unavailable" selected={sameChoice(choice, saved)} disabled onPress={() => setChoice(saved)} />
          )}

          {paged.groups.map(({ group, sections, rest }) => {
            const shut = isFolded(group.provider);
            const count = group.sections.reduce((sum, section) => sum + section.models.length, 0);
            // A folded provider still says which of its models is chosen.
            const holds = !!activeModel && group.sections.some((section) => section.models.includes(activeModel));
            const Fold = shut ? ChevronDown : ChevronUp;
            const usage = limits.of(group.provider);
            const left = limitLine(usage);
            const leftPercent = primaryLimit(usage)?.percentRemaining;
            const leftTone = leftPercent === undefined ? "ok" : limitTone(leftPercent);
            return (
              <View key={group.provider} style={{ gap: space.xs }}>
                <Tap
                  onPress={() => !searching && fold(group.provider)}
                  sink={1}
                  hitSlop={0}
                  accessibilityRole="button"
                  accessibilityLabel={group.name + ", " + count + (count === 1 ? " model" : " models") + (holds ? ", holds the chosen model" : "") + (left ? ", " + left : "")}
                  accessibilityState={{ expanded: !shut }}
                  style={{ minHeight: 44, flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.xs, paddingTop: space.sm }}
                >
                  {/* T3 Code's section heading: the provider's mark, its name muted, the count while folded. */}
                  <ProviderIcon provider={group.provider} name={group.name} size={15} />
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
                      <T variant="subhead" weight="500" color={roles.muted} numberOfLines={1} style={{ flexShrink: 1 }}>
                        {group.name}
                      </T>
                      <T variant="footnote" color={shut && holds ? roles.accentText : roles.muted} weight={shut && holds ? "600" : "500"} numberOfLines={1} style={{ flex: 1, textAlign: "right" }}>
                        {shut ? (holds && activeModel ? activeModel.name : String(count)) : ""}
                      </T>
                    </View>
                    {/* What is left of the provider's plan, when it says: "62% of weekly left · resets Mon". */}
                    {!!left && (
                      <T variant="footnote" color={leftTone === "out" ? "danger" : leftTone === "low" ? "warning" : roles.muted} numberOfLines={1}>
                        {left}
                      </T>
                    )}
                  </View>
                  {!searching && <Fold size={14} color={roles.muted} strokeWidth={2.6} />}
                </Tap>
                {!shut && sections.map((section, at) => (
                  <View key={section.title ?? ""}>
                    {!!section.title && group.sections.length > 1 && <Label style={{ marginTop: space.xs }}>{section.title}</Label>}
                    <View>
                      {section.models.map((model) => (
                        <ModelRow key={modelKey(model)} model={model} selected={activeModel === model} hostId={host.id} onPick={pick} />
                      ))}
                      {at === sections.length - 1 && rest > 0 && <MoreRow key="more" rest={rest} providerName={group.name} onPress={() => more(group.provider)} />}
                    </View>
                  </View>
                ))}
              </View>
            );
          })}
          {paged.rest > 0 && (
            <MoreRow rest={paged.rest} onPress={() => setSearchPages((n) => n + 1)} />
          )}
          {groups.length === 0 && (
            <T variant="subhead" color="muted" center style={{ paddingVertical: space.xl }}>
              {favoritesOnly && !query.trim() ? "Star a model to see it here." : "No models match"}
            </T>
          )}

          <Tap onPress={() => router.dismissTo("/models")} feel="select" sink={1} hitSlop={0} accessibilityRole="button" accessibilityLabel="Model providers" style={{ minHeight: FACE_TOUCH, justifyContent: "center" }}>
            <T variant="subhead" weight="600" color={roles.accentText}>Model providers</T>
          </Tap>
        </>
      )}
      {!docked && reasoning}
    </ModelSheet>
    </Roles.Provider>
  );
}

function SearchField({ value, onChange, close }: { value: string; onChange: (text: string) => void; close: () => void }) {
  const { dark, type } = useTheme();
  const roles = useRoles();
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: FACE_TOUCH, paddingHorizontal: 14, borderRadius: FACE_TOUCH / 2, borderWidth: 1, borderColor: roles.boundary, backgroundColor: roles.surface }}>
      <Search size={17} color={roles.muted} strokeWidth={2.2} />
      <TextInput
        value={value}
        onChangeText={onChange}
        onKeyPress={({ nativeEvent }) => { if (nativeEvent.key === "Escape") close(); }}
        placeholder="Search"
        placeholderTextColor={roles.muted}
        keyboardAppearance={dark ? "dark" : "light"}
        selectionColor={roles.accent}
        autoCorrect={false}
        autoCapitalize="none"
        clearButtonMode="while-editing"
        returnKeyType="search"
        maxFontSizeMultiplier={1.3}
        accessibilityLabel="Search models"
        style={[type.callout, { flex: 1, color: roles.ink, paddingVertical: 0 }]}
      />
    </View>
  );
}
