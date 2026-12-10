// The model picker's rows and provider headings are adapted from T3 Code (MIT):
// apps/mobile/src/features/threads/ThreadSettingsRows.shared.tsx, ThreadSettingsRows.tsx and the
// ProviderHeader in ThreadSettingsSheet.tsx. See THIRD-PARTY-NOTICES.txt.
import { router, useLocalSearchParams } from "expo-router";
import { Check, ChevronDown, ChevronsDownUp, ChevronsUpDown, ChevronUp, Info, Search } from "lucide-react-native";
import { memo, type ReactNode, useMemo, useState } from "react";
import { TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { FastMode, ModelChoice, ModelInfo } from "@/link/types";
import { useBot, useBots, useCan, useChat, useItemListHost, useListHostMeta, useModelsFor, usePart, useProvidersFor, useSettings } from "@/state/hooks";
import { hostListErrorMessage } from "@/state/hostListError";
import { api, attempt } from "@/state/link";
import { setPrefs, usePrefs } from "@/state/prefs";
import { chooseModel, effectiveModel, effortLabel, findModel, groupModels, type ModelGroup, modelKey, routineDefault } from "@/state/models";
import { heldMessageModel } from "@/features/projects/projectChat";
import { heldRoutineModel } from "@/features/work/routineModel";
import { useProviderUsage } from "@/state/providerUsage";
import { Badge, EmptyState, Group, haptic, IconButton, Label, Loading, ProviderIcon, radius, Row, Segmented, Sheet, space, T, Tap, useTheme } from "@/ui";
import { contextFact } from "./facts";
import { isRouterChoice, LEVEL_TEXT, ROUTER_LEVELS, type RouterLevel } from "./modelRouter";
import { fastCanChange, fastFlip, SLIDER, sliderTarget } from "./thinking";
import { FastSwitch, ThinkingSlider } from "./ThinkingSlider";
import { limitLine, limitTone, primaryLimit } from "./limits";
import { moreAccessibilityLabel, moreLabel, pageGroups, pageMatches } from "./pages";
import { defaultProviderOf, describeChoice } from "./shared";

type Section = ModelGroup["sections"][number];
type Scope = "global" | "routines" | "subagents" | "compaction" | "upkeep" | "backup" | "botBackup" | "bot" | "chat" | "routine" | "message";
const SCOPES = ["routines", "subagents", "compaction", "upkeep", "backup", "botBackup", "bot", "chat", "routine", "message"] as const;
const same = (a: ModelChoice | null | undefined, b: ModelChoice | null | undefined) =>
  (a ?? null) === (b ?? null) || (!!a && !!b && a.model === b.model && (a.provider ?? "") === (b.provider ?? "") && (a.reasoningEffort ?? "") === (b.reasoningEffort ?? ""));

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
}: {
  title: string;
  subtitle?: string;
  leading?: ReactNode;
  selected: boolean;
  disabled?: boolean;
  badge?: string;
  onPress: () => void;
  onInfo?: () => void;
}) {
  const { colors } = useTheme();
  return (
    <View style={{ minHeight: 44, flexDirection: "row", alignItems: "center", paddingLeft: space.lg, paddingRight: onInfo ? 0 : space.xs }}>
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
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
            <T variant="callout" weight="500" numberOfLines={1} style={{ flexShrink: 1 }}>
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
        <View style={{ width: 24, alignItems: "center" }}>{selected && <Check size={16} color={colors.accentText} strokeWidth={2.8} />}</View>
      </Tap>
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
  router.push({ pathname: "/chat/model-info", params: { model: model.id, provider: model.provider ?? "", ...(hostId ? { hostId } : {}) } });

/**
 * One model's row. Memoized, with callbacks that take the model, so a keystroke in the search
 * redraws only the rows that come or go, not every row on screen.
 */
const ModelRow = memo(function ModelRow({ model, selected, hostId, onPick }: { model: ModelInfo; selected: boolean; hostId?: string | null; onPick: (model: ModelInfo) => void }) {
  return (
    <Choice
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
  const params = useLocalSearchParams<{ scope?: string }>();
  const canManage = useCan("agents", "manage");
  // A routine's model is part of the routine: whoever may make or change routines picks it.
  const canCreateRoutine = useCan("today", "create");
  const canChangeRoutine = useCan("today", "manage");
  const canRoutine = canCreateRoutine || canChangeRoutine;
  // A project chat's next message ("message", `id` is its agent): whoever may chat there picks it.
  const canChat = useCan("agents", "chat");
  if (!(params.scope === "routine" ? canRoutine : params.scope === "message" ? canChat : canManage)) return <Sheet title="Model"><EmptyState title="Your team role can't change models" /></Sheet>;
  return <Picker />;
}

function Picker() {
  const params = useLocalSearchParams<{ scope?: string; id?: string }>();
  const scope: Scope = SCOPES.find((name) => name === params.scope) ?? "global";
  const chat = useChat(scope === "chat" ? params.id : undefined);
  const bot = useBot(scope === "bot" || scope === "botBackup" || scope === "routine" || scope === "message" ? params.id : chat?.botId);
  // The face on the thinking slider: this chat's or page's bot, otherwise the person's first one.
  const first = useBots()[0];
  const face = bot ?? first;
  const held = scope === "routine" ? heldRoutineModel() : scope === "message" ? heldMessageModel() : null;
  const { colors } = useTheme();
  const settings = useSettings();
  const speedAllowed = !!usePart("meta")?.capabilities?.includes("fast-mode-v1") && ["chat", "bot", "global"].includes(scope);
  const insets = useSafeAreaInsets();
  const savedSpeed = scope === "chat" ? chat?.fastMode : scope === "bot" ? bot?.fastMode : settings?.fastMode;
  const inheritedSpeed = (scope === "chat" ? bot?.fastMode : undefined) ?? settings?.fastMode ?? "off";
  const [speedEdit, setSpeedEdit] = useState<FastMode | null>();
  const speed = speedEdit === undefined ? savedSpeed : speedEdit;
  const effectiveSpeed = speed ?? (scope === "global" ? "off" : inheritedSpeed);
  // A bot's, chat's or routine's own computer runs its turn, so its models are listed (the unified view
  // shows several computers); the defaults in Settings are the Settings computer's.
  const itemHost = ITEM_SCOPES.includes(scope) ? (bot?.hostId ?? chat?.hostId) : undefined;
  const itemHostName = ITEM_SCOPES.includes(scope) ? (bot?.hostName ?? chat?.hostName) : undefined;
  const listHost = useItemListHost(itemHost);
  const modelsState = useModelsFor(itemHost);
  const providersState = useProvidersFor(itemHost);
  const hostMeta = useListHostMeta(listHost, listHost ? itemHostName : undefined);
  const catalog = modelsState.value;
  // Botkins Router ("model-router-v1") is a model choice for chats, bots and the defaults, never a backup, compaction or upkeep model.
  const models = useMemo(() => (["backup", "botBackup", "compaction", "upkeep"].includes(scope) ? catalog?.filter((m) => m.provider !== "botkins-router") : catalog), [catalog, scope]);
  const providers = providersState.value;
  const defaultProvider = defaultProviderOf(providers);
  const retry = () => {
    void modelsState.reload();
    void providersState.reload();
  };

  const saved =
    (scope === "global" ? settings?.model : scope === "routines" ? settings?.routineModel : scope === "subagents" ? settings?.subagentModel : scope === "compaction" ? settings?.compactionModel : scope === "upkeep" ? settings?.upkeepModel : scope === "backup" ? settings?.backupModel : scope === "botBackup" ? bot?.backupModel : scope === "bot" ? bot?.model : scope === "routine" || scope === "message" ? held?.value : chat?.model) ?? null;
  const routineChat = !!chat?.schedules?.some((entry) => entry.routine);
  const inherited =
    scope === "chat"
      ? effectiveModel(settings, bot, chat ? { ...chat, model: undefined } : undefined)
      : scope === "routine"
        ? routineDefault(settings, bot)
        : scope === "message"
          ? effectiveModel(settings, bot)
        : scope === "bot" || scope === "routines"
          ? settings?.model
          : scope === "botBackup"
            ? settings?.backupModel
            : undefined;
  // What "no model of its own" is called here.
  const inheritTitle = scope === "message" ? "Use the agent's default" : scope === "routines" ? "Use the global default" : scope === "subagents" ? "Use the parent chat's model" : scope === "compaction" ? "Use the chat's model" : scope === "upkeep" ? "Use the bot's cheap model" : scope === "backup" ? "No backup model" : scope === "botBackup" ? "Use the Backup model" : scope === "routine" || routineChat ? "Use the routines default" : "Use default";
  const [choice, setChoice] = useState<ModelChoice | null>(saved);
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
    const shown = needle ? (models ?? []).filter((m) => [m.name, m.id, m.providerName, m.group, m.description].some((text) => text?.toLowerCase().includes(needle))) : (models ?? []);
    return groupModels(shown);
  }, [models, query]);

  // A provider folds shut to get its models out of the way. A search opens them all while it lasts.
  const folded = usePrefs((prefs) => prefs.foldedProviders);
  // What is left of each provider's plan, shown under its name while a model is chosen.
  const limits = useProviderUsage(listHost ?? undefined);
  const searching = !!query.trim();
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

  const pick = (model: ModelInfo) => setChoice(chooseModel(model, choice?.reasoningEffort));
  const save = async () => {
    if (scope === "routine" || scope === "message") {
      held?.set(choice);
      router.back();
      return;
    }
    setBusy(true);
    const id = scope === "global" || scope === "routines" || scope === "subagents" || scope === "compaction" || scope === "upkeep" || scope === "backup" ? null : (params.id ?? null);
    const request = speedAllowed && speedEdit !== undefined ? api.setModel(scope, id, choice, speedEdit) : api.setModel(scope, id, choice);
    const done = await attempt(request.then(() => true));
    setBusy(false);
    if (done) router.back();
  };

  const fallback = scope !== "global" ? describeChoice(inherited, models, defaultProvider) : undefined;
  // The level and Fast, side by side under the list. No fill and no line: the sheet's own ground shows through.
  // Even when the chat or bot is on "Use default", show the inherited model's slider so thinking can be
  // adjusted right away without picking a model first.
  const slider = sliderTarget(choice, chosen, inherited, inheritedModel);
  const routerSlider = !!slider && isRouterChoice(slider.model);
  const routerLevel = (routerSlider && ROUTER_LEVELS.includes(slider.level as RouterLevel) ? slider.level : "balanced") as RouterLevel;
  const pickLevel = (next: string) => {
    if (!slider) return;
    if (slider.inherited) {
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
  const fast = speedAllowed && !!models?.length && !routerSlider;
  const footer = (slider || activeModel || fast) ? (
    <View style={{ paddingTop: space.md, paddingHorizontal: space.xl, paddingBottom: insets.bottom + space.sm, gap: space.sm }}>
      {routerSlider ? (
        <View style={{ gap: space.sm }}>
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm }}>
            <T variant="label" color="muted" style={{ textTransform: "uppercase" }} accessibilityRole="header">Level</T>
            <T variant="caption" numberOfLines={1}>
              {LEVEL_TEXT[routerLevel].label + (slider.inherited || routerLevel === slider.model.defaultEffort ? " · Default" : "")}
            </T>
          </View>
          <Segmented
            options={ROUTER_LEVELS.map((l) => ({ value: l, label: LEVEL_TEXT[l].label }))}
            value={routerLevel}
            onChange={pickLevel}
          />
          <T variant="footnote" color="muted" numberOfLines={2}>
            {LEVEL_TEXT[routerLevel].about}
          </T>
        </View>
      ) : (
        <View style={{ flexDirection: "row", gap: space.md }}>
          <View style={{ flex: 1, gap: space.sm }}>
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm }}>
              <T variant="label" color="muted" style={{ textTransform: "uppercase" }} accessibilityRole="header">Thinking</T>
              {!!slider && (
                <T variant="caption" numberOfLines={1}>
                  {effortLabel(slider.level) + (slider.inherited ? " · Default" : slider.level === slider.model.defaultEffort ? " · Default" : "")}
                </T>
              )}
            </View>
            {slider ? (
              <ThinkingSlider
                levels={slider.levels}
                value={slider.level}
                usual={slider.model.defaultEffort}
                bot={face}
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

  return (
    <Sheet title="Model" action={scope === "routine" || scope === "message" ? "Done" : "Save"} onAction={() => void save()} actionDisabled={!models || (same(choice, saved) && (speed ?? null) === (savedSpeed ?? null)) || (scope === "global" && !choice)} actionLoading={busy} footer={footer}>
      {!models ? (
        modelsState.error && !modelsState.loading ? (
          <EmptyState {...hostListErrorMessage(modelsState.error, hostMeta.name, hostMeta.disconnected)} action="Retry" onAction={retry} />
        ) : (
          <Loading label="Loading models" delay={0} />
        )
      ) : models.length === 0 ? (
        <EmptyState title="No models yet" action="Model providers" onAction={() => router.dismissTo("/models")} />
      ) : (
        <>
          {/* T3 Code's sheet: search first, then the provider sections, then the options under the list. */}
          {models.length > 0 && (
            <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
              <View style={{ flex: 1 }}>
                <SearchField value={query} onChange={search} />
              </View>
              {groups.length > 1 && !searching && <IconButton icon={allFolded ? ChevronsUpDown : ChevronsDownUp} label={allFolded ? "Open every provider" : "Fold every provider"} variant="soft" size={44} onPress={foldAll} />}
            </View>
          )}

          {(fallback || savedMissing) && !query && (
            <Group>
              {fallback && (
                <Choice
                  leading={<ProviderIcon provider={fallback.provider} name={fallback.providerLabel} size={16} />}
                  title={inheritTitle}
                  subtitle={scope === "subagents" ? "Whichever model the chat that starts it runs on" : scope === "compaction" ? "Whichever model the chat runs on" : scope === "upkeep" ? "The cheap model chosen from each bot's model" : scope === "backup" ? "A turn whose model can't answer ends and says why" : scope === "botBackup" && !settings?.backupModel ? "None set in Models" : fallback.label}
                  selected={choice === null}
                  onPress={() => setChoice(null)}
                />
              )}
              {savedMissing && saved && (
                <Choice leading={<ProviderIcon provider={saved.provider ?? defaultProvider} size={16} />} title={saved.model} subtitle="Unavailable" selected={same(choice, saved)} onPress={() => setChoice(saved)} />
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
                        <ModelRow key={modelKey(model)} model={model} selected={!!choice && chosen === model} hostId={listHost} onPick={pick} />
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
              No models match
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
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, height: 44, paddingHorizontal: space.md, borderRadius: radius.md, backgroundColor: colors.sunken }}>
      <Search size={17} color={colors.muted} strokeWidth={2.2} />
      <TextInput
        value={value}
        onChangeText={onChange}
        placeholder="Search models"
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
