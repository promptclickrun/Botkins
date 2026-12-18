// The model picker's rows and provider headings are adapted from T3 Code (MIT):
// apps/mobile/src/features/threads/ThreadSettingsRows.shared.tsx, ThreadSettingsRows.tsx and the
// ProviderHeader in ThreadSettingsSheet.tsx. See THIRD-PARTY-NOTICES.txt.
import { router, useLocalSearchParams } from "expo-router";
import { Check, ChevronDown, ChevronsDownUp, ChevronsUpDown, ChevronUp, Info, RefreshCw, Search, Star } from "lucide-react-native";
import { memo, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { Bot, FastMode, ModelChoice, ModelInfo } from "@/link/types";
import { refreshComputerModels, refreshModels, useBot, useChat, useItemListHost, useListHostMeta, useModelsFor, useProvidersFor } from "@/state/hooks";
import { unscopeId } from "@/state/unified";
import { favoriteKey, pickerChange, pickerScopes, pickerTarget, routerAllowed, sameChoice, scopeNames, supports, validSelection, type PickerScope as Scope, type PickerTarget } from "../../../../desktop/src/shared/modelPicker";
import { usePickerHost } from "./ModelPickerHost";
import { hostListErrorMessage } from "@/state/hostListError";
import { attempt, callHost } from "@/state/link";
import { setPrefs, usePrefs } from "@/state/prefs";
import { chooseModel, effortLabel, findModel, groupModels, type ModelGroup, modelKey } from "@/state/models";
import { heldMessageModel, releaseMessageModel } from "@/features/projects/projectChat";
import { heldRoutineModel, releaseRoutineModel } from "@/features/work/routineModel";
import { useProviderUsage } from "@/state/providerUsage";
import { Badge, EmptyState, Group, haptic, IconButton, Label, Loading, ProviderIcon, radius, Row, Sheet, space, T, Tap, useTheme } from "@/ui";
import { contextFact } from "./facts";
import { isRouterChoice, LEVEL_TEXT, ROUTER_LEVELS } from "./modelRouter";
import { fastCanChange, fastFlip, SLIDER, sliderTarget } from "./thinking";
import { FastSwitch, ThinkingSlider } from "./ThinkingSlider";
import { limitLine, limitTone, primaryLimit } from "./limits";
import { moreAccessibilityLabel, moreLabel, pageGroups, pageMatches } from "./pages";
import { defaultProviderOf, describeChoice } from "./shared";

type Section = ModelGroup["sections"][number];
const isScope = (value: string): value is Scope => Object.hasOwn(scopeNames, value);

/**
 * A row in the list: a model, or "Use default" (T3 Code's model row). A 44pt row with the name and a
 * muted line under it, and a checkmark at its end when chosen. A model's row also has an info button.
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
  const { colors } = useTheme();
  return (
    <View style={{ minHeight: 44, flexDirection: "row", alignItems: "center", paddingLeft: space.sm, paddingRight: onInfo ? 0 : space.xs, backgroundColor: selected ? colors.sunken : undefined, borderRadius: radius.md }}>
      <Tap
        onPress={onPress}
        disabled={disabled}
        feel="select"
        sink={1}
        hitSlop={0}
        accessibilityRole="radio"
        accessibilityLabel={title + (subtitle ? ", " + subtitle : "") + (badge ? ", " + badge : "")}
        accessibilityState={{ checked: selected, disabled: !!disabled }}
        style={{ flex: 1, minWidth: 0, minHeight: 44, flexDirection: "row", alignItems: "center", gap: 10 }}
      >
        {leading}
        <View style={{ flex: 1, minWidth: 0, paddingVertical: 6 }}>
          <View style={{ alignItems: "flex-start", gap: space.xs }}>
            <T variant="callout" weight="500" numberOfLines={2}>
              {title}
            </T>
            {!!badge && <Badge label={badge} tone="accent" />}
          </View>
          {!!subtitle && (
            <T variant="footnote" color="muted" numberOfLines={1}>
              {subtitle}
            </T>
          )}
        </View>
        {selected && <Check size={16} color={colors.accentText} strokeWidth={2.8} />}
      </Tap>
      {onStar && <Tap onPress={onStar} feel="select" hitSlop={0} accessibilityRole="button" accessibilityLabel={"Favorite " + title} accessibilityState={{ selected: favorite }} style={{ width: 44, minHeight: 44, alignItems: "center", justifyContent: "center" }}>
        <Star size={18} color={favorite ? colors.accentText : colors.muted} fill={favorite ? colors.accentText : "none"} />
      </Tap>}
      {onInfo && (
        <Tap onPress={onInfo} feel="select" sink={0.9} hitSlop={0} accessibilityRole="button" accessibilityLabel={"About " + title} style={{ width: 44, minHeight: 44, alignItems: "center", justifyContent: "center" }}>
          <Info size={18} color={colors.faint} strokeWidth={2.2} />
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
      leading={<ProviderIcon provider={model.provider} name={model.providerName} size={18} />}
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
  const { colors } = useTheme();
  return (
    <Tap onPress={onPress} feel="select" sink={1} hitSlop={0} accessibilityRole="button" accessibilityLabel={moreAccessibilityLabel(rest, providerName)}>
      <View style={{ minHeight: 48, paddingHorizontal: space.lg, paddingVertical: 10, flexDirection: "row", alignItems: "center", gap: space.md }}>
        <ChevronDown size={18} color={colors.accentText} strokeWidth={2.2} />
        <T variant="callout" color="accentText" weight="500" style={{ flex: 1 }}>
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
export default function ModelPicker() {
  const { scope = "global", id } = useLocalSearchParams<{ scope?: string; id?: string }>();
  if (!isScope(scope)) return <Sheet title="Model"><EmptyState title="Unknown model setting" /></Sheet>;
  return <Picker key={JSON.stringify([scope, id])} scope={scope} id={id} />;
}

function Picker({ scope, id }: { scope: Scope; id?: string }) {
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
  if (!scopes.length) return <Sheet title="Model"><EmptyState title="You can't change this model" /></Sheet>;
  return <Destination key={JSON.stringify([host.id, host.access.memberId, bot?.id, scopes, host.live])} targets={scopes.map((s) => pickerTarget(s, context))} host={host} itemHost={itemHost} itemHostName={chat?.hostName ?? bot?.hostName} bot={bot} held={held} />;
}

type DestinationProps = {
  targets: PickerTarget[]; host: ReturnType<typeof usePickerHost>; bot?: Bot;
  itemHost?: string; itemHostName?: string; held: ReturnType<typeof heldRoutineModel>;
};

function Destination(props: DestinationProps) {
  const [index, setIndex] = useState(0);
  const target = props.targets[index];
  return <Editor key={target.scope} {...props} target={target} switchTo={setIndex} />;
}

function Editor({ targets, target, host, itemHost, itemHostName, bot, held, switchTo }: DestinationProps & { target: PickerTarget; switchTo: (index: number) => void }) {
  const { scope, saved, inherited, source, savedSpeed, inheritedSpeed } = target;
  const { colors } = useTheme();
  const settings = host.settings;
  const speedAllowed = supports(host.access, "fast-mode-v1") && ["chat", "bot", "global"].includes(scope);
  const insets = useSafeAreaInsets();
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

  const inheritTitle = source === "No backup model" || scope === "avatar" ? source : `Use ${scope === "routines" ? "" : "the "}${source.charAt(0).toLowerCase()}${source.slice(1)}`;
  const [edit, setChoice] = useState<ModelChoice | null>();
  const choice = edit === undefined ? saved : edit;
  const [following, setFollowing] = useState<boolean>();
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
  const pinned = choice ? chosen : undefined;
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
    setFollowing(!model);
    setChoice(model ? chooseModel(model, (choice ?? inherited)?.reasoningEffort) : null);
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
      router.back();
      return;
    }
    setBusy(true);
    const id = host.unified && patch.id ? unscopeId(patch.id) : patch.id;
    const request = callHost(host.id, "setModel", scope, id, choice, ...(patch.fastMode === undefined ? [] : [patch.fastMode]));
    const done = await attempt(request.then(() => true));
    if (!mounted.current) return;
    setBusy(false);
    if (done) router.back();
  };

  const fallback = scope !== "global" ? describeChoice(inherited, models, defaultProvider) : undefined;
  // The level and Fast, side by side under the list. No fill and no line: the sheet's own ground shows through.
  // Even when the chat or bot is on "Use default", show the inherited model's slider so thinking can be
  // adjusted right away without picking a model first.
  const slider = sliderTarget(choice, chosen, inherited, inheritedModel);
  const routerSlider = !!slider && isRouterChoice(slider.model);
  const routerLevel = ROUTER_LEVELS.find((level) => level === slider?.level);
  const pickLevel = (next: string) => {
    if (!slider || !slider.levels.includes(next)) return;
    if (following ?? !saved) {
      const inheritedEffort = inherited?.reasoningEffort ?? slider.model.defaultEffort;
      if (next === inheritedEffort) {
        setChoice(null);
        return;
      }
    }
    setChoice(chooseModel(slider.model, next === slider.model.defaultEffort ? undefined : next));
  };
  const fastOn = effectiveSpeed !== "off";
  const savedEffective = savedSpeed ?? (scope === "global" ? "off" : inheritedSpeed);
  const footer = (slider || activeModel || fast) ? (
    <View style={{ paddingTop: space.md, paddingHorizontal: slider && slider.levels.length >= 5 ? space.md : space.xl, paddingBottom: insets.bottom + space.sm, gap: space.sm }}>
      {routerSlider && routerLevel ? (
        <View style={{ gap: space.sm }}>
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm }}>
            <T variant="label" color="muted" style={{ textTransform: "uppercase" }} accessibilityRole="header">Level</T>
            <T variant="caption" style={{ flexShrink: 1 }}>
              {LEVEL_TEXT[routerLevel].label + (slider.inherited || routerLevel === slider.model.defaultEffort ? " · Default" : "")}
            </T>
          </View>
          <ThinkingSlider label="Level" levels={slider.levels} value={routerLevel} usual={slider.model.defaultEffort} bot={scope === "global" ? undefined : bot} onChange={pickLevel} />
          <T variant="footnote" color="muted">
            {LEVEL_TEXT[routerLevel].about}
          </T>
        </View>
      ) : (
        <View style={{ flexDirection: "row", gap: space.md }}>
          <View style={{ flex: 1, gap: space.sm }}>
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm }}>
              <T variant="label" color="muted" style={{ textTransform: "uppercase" }} accessibilityRole="header">Thinking</T>
              {!!slider && (
                <T variant="caption" style={{ flexShrink: 1 }}>
                  {effortLabel(slider.level) + (slider.inherited ? " · Default" : slider.level === slider.model.defaultEffort ? " · Default" : "")}
                </T>
              )}
            </View>
            {slider ? (
              <ThinkingSlider
                levels={slider.levels}
                value={slider.level}
                usual={slider.model.defaultEffort}
                bot={scope === "global" ? undefined : bot}
                // Dragging back to what was inherited restores "Use default"; picking the model's own
                // default on an explicit choice saves no effort override so it follows the model.
                onChange={pickLevel}
              />
            ) : (
              <View style={{ height: SLIDER.height, justifyContent: "center" }}>
                <T variant="subhead" color="muted">{activeModel ? "This model manages its own thinking." : "Follows the default."}</T>
              </View>
            )}
          </View>
          {fast && (
            <View style={{ gap: space.sm, alignItems: "center" }}>
              <T variant="label" color="muted" style={{ textTransform: "uppercase" }} accessibilityRole="header">Fast</T>
              <FastSwitch
                on={fastOn}
                name={effortLabel(effectiveSpeed)}
                disabled={!fastCanChange(speeds, effectiveSpeed)}
                onChange={(on) => setSpeedEdit(fastFlip(on, speeds, savedEffective))}
              />
            </View>
          )}
        </View>
      )}
      {fast && fastOn && <T variant="footnote" color={speeds?.[effectiveSpeed] ? "warning" : "muted"}>
        {speeds?.[effectiveSpeed] ? effortLabel(effectiveSpeed) + " uses your plan allowance much faster."
          : effortLabel(effectiveSpeed) + " is unavailable for this model. Turns use standard speed."}
      </T>}
    </View>
  ) : null;

  const current = describeChoice(choice ?? inherited, models, defaultProvider);
  return (
    <Sheet title="Model" action="Apply" onAction={() => void save()} actionDisabled={!canApply} actionLoading={busy} footer={footer} contentStyle={{ gap: space.md, paddingHorizontal: space.lg }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
        <ProviderIcon provider={current.provider} name={current.providerLabel} size={24} />
        <View style={{ flex: 1 }} accessibilityLiveRegion="polite">
          <T variant="headline">{choice || inherited ? current.label : scope === "global" ? "Choose a model" : source}</T>
          <T variant="footnote" color="muted">{[scopeNames[scope], scope !== "global" && bot?.name, !choice && scope !== "global" && `From: ${source}`, hostMeta.name].filter(Boolean).join(" · ")}</T>
        </View>
        <IconButton icon={RefreshCw} label={refreshing ? "Refreshing models" : "Refresh models"} disabled={refreshing || !host.live || busy} size={44} onPress={() => void refresh()} />
      </View>
      {targets.length > 1 && <View style={{ flexDirection: "row", borderRadius: radius.md, backgroundColor: colors.sunken, padding: 3 }}>
        {targets.map((item, i) => <Tap key={item.scope} onPress={() => switchTo(i)} feel="select" hitSlop={0} disabled={busy} accessibilityRole="radio" accessibilityState={{ checked: item.scope === scope }} accessibilityLabel={scopeNames[item.scope]}
          style={{ flex: 1, minHeight: 44, padding: space.xs, justifyContent: "center", borderRadius: radius.md, backgroundColor: scope === item.scope ? colors.surface : undefined }}>
          <T variant="footnote" weight="600" center color={item.scope === scope ? "ink" : "muted"}>{scopeNames[item.scope]}</T>
        </Tap>)}
      </View>}
      {models && !valid && <T variant="footnote" color="muted" accessibilityLiveRegion="polite">This selection is unavailable. Choose another model or level.</T>}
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
                <SearchField value={query} onChange={search} />
              </View>
              <IconButton icon={Star} label="Favorites only" variant={favoritesOnly ? "accent" : "soft"} accessibilityState={{ selected: favoritesOnly }} size={44} onPress={() => { setFavoritesOnly(!favoritesOnly); setSearchPages(1); }} />
              {groups.length > 1 && !searching && <IconButton icon={allFolded ? ChevronsUpDown : ChevronsDownUp} label={allFolded ? "Open every provider" : "Fold every provider"} size={44} onPress={foldAll} />}
            </View>
          )}

          {(fallback || savedMissing) && !searching && (
            <Group>
              {fallback && (
                <Choice
                  leading={<ProviderIcon provider={fallback.provider} name={fallback.providerLabel} size={16} />}
                  title={inheritTitle}
                  subtitle={scope === "subagents" ? "Whichever model the chat that starts it runs on" : scope === "computerUse" ? "Whichever model the chat that asks for computer use runs on" : scope === "avatar" ? "A faster model with Low thinking on your default model's plan, else the default model" : scope === "compaction" ? "Whichever model the chat runs on" : scope === "upkeep" ? "The cheap model chosen from each bot's model" : scope === "backup" ? "A turn whose model can't answer ends and says why" : scope === "botBackup" && !settings?.backupModel ? "None set in Models" : fallback.label}
                  selected={choice === null}
                  onPress={() => pick()}
                />
              )}
              {savedMissing && saved && (
                <Choice leading={<ProviderIcon provider={saved.provider ?? defaultProvider} size={16} />} title={saved.model} subtitle="Unavailable" selected={sameChoice(choice, saved)} disabled onPress={() => setChoice(saved)} />
              )}
            </Group>
          )}

          {paged.groups.map(({ group, sections, rest }) => {
            const shut = isFolded(group.provider);
            const count = group.sections.reduce((sum, section) => sum + section.models.length, 0);
            // A folded provider still says which of its models is chosen.
            const holds = !!choice && !!chosen && group.sections.some((section) => section.models.includes(chosen));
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
                      <T variant="subhead" weight="500" color="muted" numberOfLines={1} style={{ flexShrink: 1 }}>
                        {group.name}
                      </T>
                      <T variant="footnote" color={shut && holds ? "accentText" : "faint"} weight={shut && holds ? "600" : "500"} numberOfLines={1} style={{ flex: 1, textAlign: "right" }}>
                        {shut ? (holds && chosen ? chosen.name : String(count)) : ""}
                      </T>
                    </View>
                    {/* What is left of the provider's plan, when it says: "62% of weekly left · resets Mon". */}
                    {!!left && (
                      <T variant="footnote" color={leftTone === "out" ? "danger" : leftTone === "low" ? "warning" : "muted"} numberOfLines={1}>
                        {left}
                      </T>
                    )}
                  </View>
                  {!searching && <Fold size={12} color={colors.faint} strokeWidth={2.6} />}
                </Tap>
                {!shut && sections.map((section, at) => (
                  <View key={section.title ?? ""}>
                    {!!section.title && group.sections.length > 1 && <Label style={{ marginTop: space.xs }}>{section.title}</Label>}
                    <Group>
                      {section.models.map((model) => (
                        <ModelRow key={modelKey(model)} model={model} selected={!!choice && chosen === model} hostId={host.id} onPick={pick} />
                      ))}
                      {at === sections.length - 1 && rest > 0 && <MoreRow key="more" rest={rest} providerName={group.name} onPress={() => more(group.provider)} />}
                    </Group>
                  </View>
                ))}
              </View>
            );
          })}
          {paged.rest > 0 && (
            <Group>
              <MoreRow rest={paged.rest} onPress={() => setSearchPages((n) => n + 1)} />
            </Group>
          )}
          {groups.length === 0 && (
            <T variant="subhead" color="muted" center style={{ paddingVertical: space.xl }}>
              {favoritesOnly && !query.trim() ? "Star a model to see it here." : "No models match"}
            </T>
          )}

          <Group>
            <Row title="Model providers" chevron onPress={() => router.dismissTo("/models")} />
          </Group>
        </>
      )}
    </Sheet>
  );
}

function SearchField({ value, onChange }: { value: string; onChange: (text: string) => void }) {
  const { colors, dark, type } = useTheme();
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 44, paddingHorizontal: space.md, borderRadius: radius.md, backgroundColor: colors.sunken }}>
      <Search size={17} color={colors.muted} strokeWidth={2.2} />
      <TextInput
        value={value}
        onChangeText={onChange}
        onKeyPress={({ nativeEvent }) => { if (nativeEvent.key === "Escape") router.back(); }}
        placeholder="Search"
        placeholderTextColor={colors.faint}
        keyboardAppearance={dark ? "dark" : "light"}
        selectionColor={colors.accent}
        autoCorrect={false}
        autoCapitalize="none"
        clearButtonMode="while-editing"
        returnKeyType="search"
        maxFontSizeMultiplier={1.3}
        accessibilityLabel="Search models"
        style={[type.callout, { flex: 1, color: colors.ink, paddingVertical: 0 }]}
      />
    </View>
  );
}
