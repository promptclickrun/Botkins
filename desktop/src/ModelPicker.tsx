import { useContext, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent, type ReactNode } from "react";
import { Check, ChevronDown, ChevronRight, ChevronsDownUp, ChevronsUpDown, LayoutGrid, RefreshCw, RotateCcw, Search, Star } from "lucide-react";
import { Button } from "glisse";
import type { Bot, Chat, FastMode, ModelChoice, ModelInfo, Preferences, ProviderStatus } from "./types";
import ProviderIcon from "./ProviderIcon";
import { effortLabel, findModel, modelFacts, modelName, plainError, PROVIDER_NAMES, refreshModels, useModelCatalog, useProviders, useProviderUsage } from "./providers";
import { ModelPickerState, pickerHost } from "./ModelPickerHost";
import { favoriteKey, pickerChange, pickerScopes, pickerTarget, routerAllowed, scopeNames, supports, validSelection, type PickerScope, type PickerTarget } from "./shared/modelPicker";
import { pickerLine, useNow } from "./ProviderLimits";
import { moreAccessibilityLabel, moreLabel, PAGE_SIZE, pageGroups, pageMatches } from "./modelPages";
import { areAllProvidersFolded, isProviderFolded, modelMatchesQuery, readFoldedProviders, toggleAllProvidersFold, toggleProviderFold, writeFoldedProviders } from "./modelFold";
import { storageKey } from "./storage";
import { railFilter, railProviders, railStep } from "./modelRail";
import { isRoutineChat } from "../desktop/link/routine-chat.mjs";
import { FastSwitch, ThinkingSlider } from "./ThinkingSlider";
import { fastFlip } from "./thinking";
import { LoadingGrid } from "./LoadingGrid";
import "./models.css";

const FOLDED_KEY = storageKey("foldedProviders");
const FAVORITES_KEY = storageKey("favoriteModels");
const foldListeners = new Set<() => void>();
let foldedCache: string[] | undefined;

function getFoldedSnapshot(): string[] {
  if (foldedCache === undefined) {
    foldedCache = readFoldedProviders(typeof localStorage === "undefined" ? null : localStorage, FOLDED_KEY);
  }
  return foldedCache;
}

function setFoldedProviders(next: string[]) {
  foldedCache = next;
  writeFoldedProviders(next, typeof localStorage === "undefined" ? null : localStorage, FOLDED_KEY);
  for (const listener of foldListeners) listener();
}

function subscribeFolded(listener: () => void) {
  foldListeners.add(listener);
  return () => {
    foldListeners.delete(listener);
  };
}

let favoritesCache: string[] | undefined;
function getFavorites() {
  if (!favoritesCache) favoritesCache = readFoldedProviders(typeof localStorage === "undefined" ? null : localStorage, FAVORITES_KEY);
  return favoritesCache;
}
function toggleFavorite(key: string) {
  favoritesCache = toggleProviderFold(getFavorites(), key);
  writeFoldedProviders(favoritesCache, localStorage, FAVORITES_KEY);
  for (const listener of foldListeners) listener();
}

/** A model choice as plain text: "Claude Opus 5.5 · High". Pass the catalog for friendly names. */
export function modelLabel(choice: ModelChoice, models?: ModelInfo[], defaultProvider?: string) {
  return [modelName(choice, models, defaultProvider), choice.reasoningEffort && effortLabel(choice.reasoningEffort)]
    .filter(Boolean)
    .join(" · ");
}

/** Whether a chat is a routine's own chat (desktop/routines.mjs). */
export { isRoutineChat };

/**
 * What a chat runs on when it has no model of its own: for a routine's chat the Default routines
 * model, then its bot's, then the default model. Mirrors effectiveModel in desktop/workspace.mjs.
 */
export function chatDefault(settings: Preferences, chat: Chat | undefined, bot: Bot | undefined) {
  return (isRoutineChat(chat) ? settings.routineModel : undefined) ?? bot?.model ?? settings.model;
}

/** The provider used for choices saved without one, on that computer (`hostId` from listHost; none: the Settings computer). */
export function useDefaultProvider(hostId?: string) {
  return useProviders(hostId).providers?.find((p) => p.default)?.id;
}

/**
 * A model with its provider's mark and friendly name, and its thinking level. Falls back to the raw
 * id while the catalog loads. Uses the shared catalog unless `models` is given.
 */
export function ModelBadge({
  choice,
  models,
  effort = true,
  size = 14,
  className,
  hostId,
}: {
  choice: ModelChoice;
  models?: ModelInfo[];
  /** The computer the choice runs on, in the unified view (listHost). */
  hostId?: string;
  /** Show the thinking level after the name. */
  effort?: boolean;
  size?: number;
  className?: string;
}) {
  const catalog = useModelCatalog(hostId);
  const fallback = useDefaultProvider(hostId);
  const list = models ?? catalog.models;
  const info = findModel(list, choice, fallback);
  const provider = info?.provider ?? choice.provider ?? fallback;
  const providerName = info?.providerName ?? (provider ? PROVIDER_NAMES[provider] : undefined);
  return (
    <span className={"model-badge" + (className ? " " + className : "")}>
      {provider && <ProviderIcon provider={provider} name={providerName} size={size} />}
      <span className="model-badge-name">{modelName(choice, list, fallback)}</span>
      {effort && choice.reasoningEffort && <span className="model-badge-effort">{effortLabel(choice.reasoningEffort)}</span>}
    </span>
  );
}

const keyFor = (m: ModelInfo) => JSON.stringify([m.id, m.provider ?? ""]);
const INHERIT = "";
const SAVED = "saved";
/** "A", "A and B", "A, B and C". */
export const names = (list: string[]) =>
  list.length < 2 ? list.join("") : list.slice(0, -1).join(", ") + " and " + list[list.length - 1];

type Row = { m: ModelInfo; index: number };
type Group = { provider: string; name: string; group?: string; models: Row[] };
/** A provider's groups (one per service, or just one), for paging the provider as a whole. */
type ProviderGroups = { provider: string; name: string; sections: Group[] };
/** The key of a "Show more" row: a provider's, or the search's (MORE alone). */
const MORE = "more:";
const isMore = (key: string) => key.startsWith(MORE);

/** Groups of the same provider, which groupModels keeps side by side, together. */
function byProvider(groups: Group[]): ProviderGroups[] {
  const out: ProviderGroups[] = [];
  for (const g of groups) {
    const last = out[out.length - 1];
    if (last?.provider === g.provider) last.sections.push(g);
    else out.push({ provider: g.provider, name: g.name, sections: [g] });
  }
  return out;
}

/** Models under their provider, in the catalog's order; a provider with services (OpenCode) is split by service. */
function groupModels(models: ModelInfo[], query: string, include: (model: ModelInfo) => boolean): Group[] {
  const groups: Group[] = [];
  models.forEach((m, index) => {
    if (!include(m) || !modelMatchesQuery(m, query)) return;
    const provider = m.provider ?? "";
    let g = groups.find((g) => g.provider === provider && g.group === m.group);
    if (!g) {
      g = { provider, name: m.providerName ?? PROVIDER_NAMES[provider] ?? provider, group: m.group, models: [] };
      // A provider's services stay together, after the provider's first one.
      const last = groups.map((x) => x.provider).lastIndexOf(provider);
      groups.splice(last < 0 ? groups.length : last + 1, 0, g);
    }
    g.models.push({ m, index });
  });
  return groups;
}

/** Keeps `el` in view inside the scrolling list, below the sticky provider heading. */
function reveal(list: HTMLElement | null, el: HTMLElement | null) {
  if (!list || !el) return;
  const head = 30;
  if (el.offsetTop - head < list.scrollTop) list.scrollTop = Math.max(0, el.offsetTop - head);
  else if (el.offsetTop + el.offsetHeight > list.scrollTop + list.clientHeight)
    list.scrollTop = el.offsetTop + el.offsetHeight - list.clientHeight;
}

/** What the choice of no model of its own is called, by scope. */
const INHERIT_LABELS = {
  routines: "Use each bot's default",
  subagents: "Use the parent chat's model",
  computerUse: "Use the current chat's model",
  avatar: "Automatic",
  compaction: "Use the chat's model",
  upkeep: "Use the bot's cheap model",
  backup: "No backup model",
  botBackup: "Use the Backup model in Settings",
  bot: "Use the global default",
  chat: "Use the bot's default",
  routine: "Use the routines default",
  message: "Use the agent's default",
} as const;

type PickerProps = {
  /** "message": the model for one message in a project chat, held like a routine's and given by `onChange`. */
  scope: PickerScope;
  id: string | null;
  value?: ModelChoice;
  inherited?: ModelChoice;
  coordinator?: ModelChoice;
  /** The words for "no model of its own", when the scope's usual ones don't fit (a routine's chat). */
  inheritLabel?: string;
  speedSettings?: { value?: FastMode; inherited?: FastMode };
  /** Bot shown on the thinking slider knob. */
  bot?: Bot;
  done?: () => void;
  /** A routine or next message receives its choice only on Apply. */
  onChange?: (choice: ModelChoice | undefined) => void;
  /** Opens Settings › Model providers. Without it the picker names the providers but offers no link. */
  openProviders?: () => void;
  /** A rail of provider marks beside the list, to show one provider's models (the chat's model dialog). */
  rail?: boolean;
  /**
   * The computer the bot, chat, routine or task runs on, in the unified view (listHost): its own models
   * are listed, since its providers run the turn. None: the computer Settings applies to.
   */
  hostId?: string;
};

export default function ModelPicker(props: PickerProps) {
  const state = useContext(ModelPickerState);
  const host = pickerHost(state, props.hostId);
  const chat = props.scope === "chat" ? state?.chats.find((c) => c.id === props.id) : undefined;
  const botId = chat?.botId ?? (props.scope === "bot" || props.scope === "botBackup" ? props.id : props.bot?.id);
  const bot = state?.bots.find((b) => b.id === botId) ?? props.bot;
  const context = { settings: host.settings, chat, bot, routineChat: isRoutineChat(chat), held: props.onChange ? { value: props.value } : null, coordinator: props.coordinator };
  const scopes = state ? pickerScopes(props.scope, host.access, context) : [props.scope];
  if (!host.online) return <p role="status">{host.name ?? "This computer"} isn't connected.</p>;
  if (!scopes.length) return <p role="status">You can't change this model.</p>;
  const targets = scopes.map((scope) => {
    const target = pickerTarget(scope, context);
    if (state) return target;
    return { ...target, id: props.id, saved: props.value ?? null, inherited: props.inherited, savedSpeed: props.speedSettings?.value, inheritedSpeed: props.speedSettings?.inherited ?? "off" };
  });
  const key = JSON.stringify([host.key, host.access.memberId, state?.remote?.selection, props.scope, props.id, bot?.id, scopes]);
  return <Destination key={key} {...props} bot={bot} host={host} targets={targets} />;
}

type DestinationProps = PickerProps & { host: ReturnType<typeof pickerHost>; targets: PickerTarget[] };
function Destination(props: DestinationProps) {
  const [index, setIndex] = useState(0);
  const target = props.targets[index];
  return <Editor key={target.scope} {...props} target={target} switchTo={setIndex} />;
}

function Editor({ target, host, targets, switchTo, inheritLabel, bot, done, onChange, openProviders, rail = false, hostId, speedSettings: initialSpeed }:
  DestinationProps & { target: PickerTarget; switchTo: (index: number) => void }) {
  const { scope, inherited, source, saved: value } = target;
  const speedSettings = ["global", "chat", "bot"].includes(scope) && (initialSpeed || host.settings) && supports(host.access, "fast-mode-v1")
    ? { value: target.savedSpeed, inherited: target.inheritedSpeed } : undefined;
  const catalog = useModelCatalog(hostId, scope === "computerUse");
  const { providers } = useProviders(hostId);
  // What is left of each provider's plan, for the line under its name.
  const { usage } = useProviderUsage(hostId);
  const now = useNow();
  // Botkins Router ("model-router-v1") is a model choice for chats, bots and the defaults, never a backup or compaction model.
  const allowRouter = routerAllowed(scope, host.access);
  const models = useMemo(() => allowRouter ? catalog.models : catalog.models.filter((m) => m.provider !== "botkins-router"), [allowRouter, catalog.models]);
  const fallback = providers?.find((p) => p.default)?.id;
  const [edit, setEdit] = useState<ModelChoice | null>();
  const draft = (edit === undefined ? value : edit) ?? undefined;
  const [following, setFollowing] = useState<boolean>();
  const [favoritesOnly, setFavoritesOnly] = useState(false);
  const favorites = useSyncExternalStore(subscribeFolded, getFavorites);
  const [refreshing, setRefreshing] = useState(false);
  const [speedEdit, setSpeedEdit] = useState<FastMode | null>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(""),
    [saved, setSaved] = useState(false),
    [query, setQuery] = useState("");
  // How many pages of models each provider shows, and a search's matches; both start at one when
  // the picker opens, and a new search starts its matches at one.
  const [pages, setPages] = useState<Record<string, number>>({});
  const [searchPages, setSearchPages] = useState(1);
  // The row the arrow keys are on when it isn't the chosen one: a "Show more" row, or the first
  // model it revealed. Undefined follows the chosen row.
  const [cursor, setCursor] = useState<string>();
  const uid = useId();
  const list = useRef<HTMLDivElement>(null);
  const mounted = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  const info = findModel(models, draft, fallback);
  const inheritedInfo = findModel(models, inherited, fallback);
  const effective = draft ?? inherited;
  const effectiveInfo = draft ? info : inheritedInfo;
  const speed = speedEdit === undefined ? speedSettings?.value : speedEdit;
  const effectiveSpeed = speed ?? speedSettings?.inherited ?? "off";
  const speeds = effectiveInfo?.fastModes;
  const supportsFast = Boolean(speeds?.fast || speeds?.ultrafast);
  const preferredFast: FastMode = speeds?.fast ? "fast" : "ultrafast";
  const level = effective?.reasoningEffort ?? "";
  const providerOf = (choice?: ModelChoice) => providers?.find((p) => p.id === (choice?.provider ?? fallback));
  // A saved choice whose provider is still starting isn't unavailable yet; its models are on the way.
  const pending = !!draft && !info && !!providerOf(draft)?.starting;
  const valid = validSelection(draft, speedSettings ? speedEdit : undefined, effectiveInfo);
  const unavailable = models.length > 0 && !pending && !valid;
  const ready = !catalog.loading && !saving && !refreshing;
  const selected = !draft ? INHERIT : info ? keyFor(info) : SAVED;

  const groups = useMemo(() => groupModels(models, query, (m) => !favoritesOnly || favorites.includes(favoriteKey(host.key, m))), [models, query, favoritesOnly, favorites, host.key]);
  const allGroups = useMemo(() => byProvider(groups), [groups]);
  const searching = !!query.trim() || favoritesOnly;
  const railList = useMemo(() => railProviders(models, (id) => PROVIDER_NAMES[id] ?? id), [models]);
  const showRail = rail && railList.length > 1;
  const [railPick, setRailPick] = useState<string>();
  const railed = railFilter(allGroups, showRail ? railPick : undefined, searching);
  const providerGroups = railed.groups;
  // One provider on its own, or a search, shows every model with no folding.
  const unfolded = searching || railed.only;
  const folded = useSyncExternalStore(subscribeFolded, getFoldedSnapshot);
  const providerIds = useMemo(() => providerGroups.map((p) => p.provider), [providerGroups]);
  const allFolded = areAllProvidersFolded(folded, providerIds);
  const canFoldAll = providerGroups.length > 1 && !unfolded;
  // Only a page of each provider's models is drawn (a provider can list hundreds); the chosen one
  // is always among them. A search pages its matches across every provider.
  const chosenInfo = draft ? info : undefined;
  const paged = useMemo(() => {
    const isChosen = (row: Row) => !!chosenInfo && row.m === chosenInfo;
    return searching
      ? pageMatches<Row, Group, ProviderGroups>(providerGroups, searchPages, isChosen)
      : { groups: pageGroups<Row, Group, ProviderGroups>(providerGroups, pages, isChosen), rest: 0 };
  }, [providerGroups, searching, searchPages, pages, chosenInfo]);
  const railButtons = useRef<(HTMLButtonElement | null)[]>([]);
  const railAt = showRail ? Math.max(0, railPick === undefined ? 0 : railList.findIndex((p) => p.provider === railPick) + 1) : 0;
  function pickRail(provider: string | undefined) {
    setRailPick(provider);
    setCursor(undefined);
    if (list.current) list.current.scrollTop = 0;
  }
  // The rows in the order arrow keys move through them: the choices, and the "Show more" rows.
  const order = [
    ...(scope !== "global" && !searching ? [INHERIT] : []),
    ...(draft && !info && !searching ? [SAVED] : []),
    ...paged.groups.flatMap((p) =>
      isProviderFolded(folded, p.group.provider, unfolded)
        ? []
        : [
            ...p.sections.flatMap((g) => g.models.filter(({ m }) => m.available).map(({ m }) => keyFor(m))),
            ...(p.rest > 0 ? [MORE + p.group.provider] : []),
          ],
    ),
    ...(paged.rest > 0 ? [MORE] : []),
  ];
  const optionId = (key: string) => {
    if (key === INHERIT) return uid + "-inherit";
    if (key === SAVED) return uid + "-saved";
    if (isMore(key)) return uid + "-more-" + key.slice(MORE.length).replace(/[^\w-]/g, "_");
    return uid + "-m" + models.findIndex((m) => keyFor(m) === key);
  };
  const active = cursor !== undefined && order.includes(cursor) ? cursor : selected;
  const visible = order.includes(active);
  useEffect(() => {
    if (visible) reveal(list.current, document.getElementById(optionId(active)));
  }, [active, visible, groups]);

  /**
   * Draws the next page behind a "Show more" row. From the keyboard, the arrow keys go on from the
   * first model it revealed (or stay on the row when none of them can be chosen).
   */
  function showMore(key: string, fromKeys: boolean) {
    const provider = key.slice(MORE.length);
    const entry = paged.groups.find((p) => p.group.provider === provider);
    const rows = key === MORE ? paged.groups.flatMap((p) => p.group.sections) : (entry?.group.sections ?? []);
    const from = (key === MORE ? searchPages : (pages[provider] ?? 1)) * PAGE_SIZE;
    if (key === MORE) setSearchPages((n) => n + 1);
    else setPages((all) => ({ ...all, [provider]: (all[provider] ?? 1) + 1 }));
    if (!fromKeys) return setCursor(undefined);
    // Under a search, the providers' later matches aren't in paged.groups yet: count them from groups.
    const flat = key === MORE ? groups.flatMap((g) => g.models) : rows.flatMap((g) => g.models);
    const next = flat.slice(from, from + PAGE_SIZE).find(({ m }) => m.available);
    setCursor(next ? keyFor(next.m) : key);
  }

  const change = (choice?: ModelChoice, fromSlider = false) => {
    setCursor(undefined);
    setEdit(choice ?? null);
    if (!fromSlider) {
      setFollowing(!choice);
      if (speedEdit && speedEdit !== "off" && !findModel(models, choice ?? inherited, fallback)?.fastModes?.[speedEdit]) setSpeedEdit(undefined);
    }
    setSaved(false);
    setError("");
  };
  const inheritText = scope === "global" ? "" : scope === "message" && source === "Project coordinator" ? "Use the project coordinator's model"
    : scope === "chat" && source === "Routines default" ? "Use the routines default" : (targets.length === 1 && inheritLabel) || INHERIT_LABELS[scope];
  /** Picks a model; a thinking level the new model doesn't have is dropped. */
  function pick(key: string) {
    if (key === INHERIT) return change(undefined);
    if (key === SAVED) return;
    const m = models.find((m) => keyFor(m) === key);
    if (!m || !m.available) return;
    const keep = level && m.efforts.includes(level) ? level : undefined;
    change({ model: m.id, provider: m.provider, ...(m.source && { source: m.source }), ...(keep && { reasoningEffort: keep }) });
  }
  function keys(e: KeyboardEvent<HTMLDivElement>) {
    if ((e.target as HTMLElement).closest("button")) return;
    if (!ready) return;
    const at = order.indexOf(active);
    const next =
      e.key === "ArrowDown"
        ? Math.min(order.length - 1, at + 1)
        : e.key === "ArrowUp"
          ? Math.max(0, at < 0 ? 0 : at - 1)
          : e.key === "Home"
            ? 0
            : e.key === "End"
              ? order.length - 1
              : -2;
    if (next === -2) {
      if (e.key === "Enter" && active !== selected && visible) {
        // On a "Show more" row, or a model the arrow keys reached through one.
        e.preventDefault();
        if (isMore(active)) showMore(active, true);
        else pick(active);
      } else if (e.key === "Enter" && visible) {
        e.preventDefault();
        void apply();
      }
      return;
    }
    e.preventDefault();
    const key = order[next];
    if (key === undefined) return;
    if (isMore(key)) setCursor(key);
    else pick(key);
  }
  function setLevel(effort: string) {
    const m = effectiveInfo;
    if (!m || (effort && !m.efforts.includes(effort))) return;
    if ((following ?? !value) && inherited && (effort || m.defaultEffort) === (inherited.reasoningEffort ?? m.defaultEffort)) return change(undefined, true);
    change({
      model: m.id,
      provider: m.provider,
      ...(m.source && { source: m.source }),
      ...(effort && { reasoningEffort: effort }),
    }, true);
  }

  const enabled = providers?.filter((p) => p.enabled) ?? [];
  const waiting = enabled.filter((p) => p.starting);
  const missing = enabled.filter((p) => !p.connected && !p.starting);
  const empty = !value && !catalog.loading && !catalog.error && models.length === 0 && !waiting.length;
  const setup = (label: string) =>
    openProviders ? (
      <button type="button" className="set-link" onClick={openProviders}>
        {label}
      </button>
    ) : null;

  const levels = effectiveInfo?.efforts ?? [];
  const fast = speedSettings && effectiveInfo?.provider !== "botkins-router";
  const patch = pickerChange(target, draft ?? null, fast ? speedEdit : undefined);
  const canApply = ready && !!patch && valid;
  const cancel = () => {
    setEdit(undefined);
    setFollowing(undefined);
    setSpeedEdit(undefined);
    setSaved(false);
    setError("");
    setQuery("");
    setFavoritesOnly(false);
    done?.();
  };
  async function apply() {
    if (!patch || !canApply) return;
    setSaving(true);
    setError("");
    try {
      if (patch.scope === "routine" || patch.scope === "message") onChange?.(draft);
      else {
        const id = patch.id ?? (host.hostId ? { hostId: host.hostId } : null);
        if (patch.fastMode !== undefined) await window.botkins.setModel(patch.scope, id, patch.value, patch.fastMode);
        else await window.botkins.setModel(patch.scope, id, patch.value);
      }
      if (!mounted.current) return;
      setEdit(undefined);
      setFollowing(undefined);
      setSpeedEdit(undefined);
      setSaved(true);
      done?.();
    } catch (e) {
      setError(plainError(e));
    } finally {
      setSaving(false);
    }
  }
  async function refresh() {
    setRefreshing(true);
    setError("");
    try {
      if (!host.access.member && supports(host.access, "models-refresh-v1")) await refreshModels({ hostId, computerUse: scope === "computerUse" });
      else await catalog.reload();
    } catch (e) {
      setError(plainError(e));
    } finally {
      setRefreshing(false);
    }
  }
  return (
    <div
      className="model-picker"
      onKeyDown={(e) => {
        if (e.key !== "Escape" || e.nativeEvent.isComposing) return;
        e.preventDefault();
        e.stopPropagation();
        cancel();
      }}
    >
      <div className="mp-head">
        <span className="visually-hidden" id={uid + "-label"}>Model</span>
        <div className="mp-summary" aria-live="polite">
          <span className="mp-label">{[bot && ["chat", "bot", "message", "botBackup", "routine"].includes(scope) && bot.name, host.name, draft || scope === "global" ? scopeNames[scope] : `From: ${source}`].filter(Boolean).join(" · ")}</span>
          {effective ? <ModelBadge choice={effective} models={models} hostId={hostId} size={18} /> : <strong>{inheritText || "Choose a model"}</strong>}
        </div>
        <button type="button" className="mp-fold-all" aria-label="Refresh models" title="Refresh models" disabled={!ready} onClick={() => void refresh()}>
          <RefreshCw className={refreshing ? "mp-refreshing" : ""} size={16} />
        </button>
        {canFoldAll && (
          <div className="mp-head-actions">
            <button
              type="button"
              className="mp-fold-all"
              aria-label={allFolded ? "Open every provider" : "Fold every provider"}
              title={allFolded ? "Open every provider" : "Fold every provider"}
              onClick={() => setFoldedProviders(toggleAllProvidersFold(folded, providerIds))}
            >
              {allFolded ? <ChevronsUpDown size={15} aria-hidden="true" /> : <ChevronsDownUp size={15} aria-hidden="true" />}
            </button>
          </div>
        )}
      </div>
      {targets.length > 1 && <div className="mp-scope" role="group" aria-label="Change for">
        {targets.map((item, i) => <button key={item.scope} type="button" disabled={saving} aria-pressed={scope === item.scope} onClick={() => switchTo(i)}>{scopeNames[item.scope]}</button>)}
      </div>}
      {empty ? (
        <div className="mp-empty" role="status">
          <strong>No provider connected.</strong>
          {openProviders && <small>{setup("Set up providers")}</small>}
        </div>
      ) : (
        <div className={"mp-panel" + (showRail ? " has-rail" : "")}>
          {showRail && (
            // T3 Code's provider rail: one mark per provider, and All. Arrow keys move along it.
            <div
              className="mp-rail"
              role="toolbar"
              aria-label="Providers"
              aria-orientation="vertical"
              onKeyDown={(e) => {
                if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
                if (e.key === "ArrowRight") {
                  e.preventDefault();
                  list.current?.focus();
                  return;
                }
                const at = railButtons.current.indexOf(e.target as HTMLButtonElement);
                const next = railStep(at < 0 ? railAt : at, railList.length + 1, e.key);
                if (next < 0) return;
                e.preventDefault();
                railButtons.current[next]?.focus();
              }}
            >
              {[undefined, ...railList.map((p) => p.provider)].map((provider, i) => {
                const entry = railList[i - 1];
                const label = entry ? entry.name || "Other models" : "All providers";
                const on = provider === undefined ? !railed.only : railed.only && railPick === provider;
                return (
                  <button
                    key={provider === undefined ? "*" : "p:" + provider}
                    ref={(el) => {
                      railButtons.current[i] = el;
                    }}
                    type="button"
                    className="mp-rail-button"
                    aria-pressed={on}
                    aria-label={label}
                    title={label}
                    tabIndex={i === railAt ? 0 : -1}
                    onClick={() => pickRail(provider)}
                  >
                    {entry ? <ProviderIcon provider={entry.provider} name={entry.name} size={20} /> : <LayoutGrid size={18} strokeWidth={2.2} aria-hidden="true" />}
                    <span className="mp-rail-label">{label}</span>
                  </button>
                );
              })}
            </div>
          )}
          <div className="mp-column">
            <div className="mp-find">
              <span className="mp-find-line">
                <Search size={16} aria-hidden="true" />
                <input
                  type="text"
                  aria-label="Search models"
                  aria-controls={uid + "-list"}
                  placeholder="Search models"
                  autoComplete="off"
                  spellCheck={false}
                  value={query}
                  onChange={(e) => {
                    setQuery(e.target.value);
                    setSearchPages(1);
                    setCursor(undefined);
                  }}
                  onKeyDown={(e) => {
                    if (!e.nativeEvent.isComposing && (e.key === "ArrowDown" || e.key === "Enter")) {
                      e.preventDefault();
                      if (!visible && order.length && !isMore(order[0])) setCursor(order[0]);
                      list.current?.focus();
                    }
                  }}
                />
                <button type="button" className="mp-star" aria-label="Favorites only" title="Favorites only" aria-pressed={favoritesOnly} onClick={() => { setFavoritesOnly(!favoritesOnly); setSearchPages(1); }}>
                  <Star size={17} fill={favoritesOnly ? "currentColor" : "none"} />
                </button>
              </span>
            </div>
        <div
          ref={list}
          id={uid + "-list"}
          className="mp-list"
          role="listbox"
          aria-labelledby={uid + "-label"}
          aria-activedescendant={visible ? optionId(active) : undefined}
          aria-busy={catalog.loading || undefined}
          tabIndex={0}
          onKeyDown={keys}
        >
          {scope !== "global" && !searching && (
            <div
              role="option"
              id={optionId(INHERIT)}
              aria-selected={selected === INHERIT}
              aria-label={inheritText}
              aria-describedby={uid + "-inherit-desc"}
              className={"mp-option mp-inherit" + (active === INHERIT ? " active" : "")}
              onClick={() => ready && pick(INHERIT)}
            >
              <span className="mp-lead" aria-hidden="true" />
              <span className="mp-text">
                <span className="mp-name">
                  <span className="mp-name-text">{inheritText}</span>
                  {selected === INHERIT && <Check size={14} className="mp-check" aria-hidden="true" />}
                </span>
                <small id={uid + "-inherit-desc"}>
                  {inherited
                    ? <ModelBadge choice={inherited} models={models} hostId={hostId} size={12} />
                    : scope === "subagents"
                      ? "Whichever model the chat that starts it runs on"
                      : scope === "computerUse"
                        ? "Whichever model the chat that asks for computer use runs on"
                      : scope === "avatar"
                        ? "A faster model with Low thinking on your default model's plan, else the default model"
                      : scope === "compaction"
                        ? "Whichever model the chat runs on"
                        : scope === "upkeep"
                          ? "The cheap model chosen from each bot's model"
                          : scope === "backup"
                            ? "A turn whose model can't answer ends and says why"
                            : "Not set"}
                </small>
              </span>
            </div>
          )}
          {draft && !info && !searching && (
            <div
              role="option"
              id={optionId(SAVED)}
              aria-selected={selected === SAVED}
              aria-label={modelName(draft, models, fallback)}
              aria-describedby={uid + "-saved-desc"}
              className={"mp-option unavailable" + (active === SAVED ? " active" : "")}
            >
              <span className="mp-lead" aria-hidden="true" />
              <span className="mp-text">
                <span className="mp-name">
                  <ModelBadge choice={draft} models={models} hostId={hostId} size={13} effort={false} />
                  <Check size={14} className="mp-check" aria-hidden="true" />
                </span>
                <small id={uid + "-saved-desc"}>
                  {catalog.loading
                    ? ""
                    : pending
                      ? (providerOf(draft)?.name ?? "Its provider") + " is still starting."
                      : models.length
                        ? "Not available now"
                        : ""}
                </small>
              </span>
            </div>
          )}
          {catalog.loading && !models.length && (
            <div className="mp-note mp-loading" role="presentation">
              <LoadingGrid compact delay={0} label="Loading models" caption="Loading models…" />
            </div>
          )}
          {paged.groups.map((entry) => {
            const provider = entry.group.provider;
            const shut = isProviderFolded(folded, provider, unfolded);
            const count = entry.group.sections.reduce((sum, s) => sum + s.models.length, 0);
            const holds = !!chosenInfo && entry.group.sections.some((s) => s.models.some((r) => r.m === chosenInfo));
            const left = pickerLine(usage?.find((u) => u.provider === provider), now);
            const headLabel = [
              entry.group.name,
              `${count} ${count === 1 ? "model" : "models"}`,
              holds && chosenInfo ? `${chosenInfo.name} selected` : "",
              left?.text ?? "",
            ]
              .filter(Boolean)
              .join(", ");
            return (
              <div
                key={provider}
                role="group"
                aria-label={entry.group.name}
                aria-describedby={left ? uid + "-left-" + provider : undefined}
              >
                <button
                  type="button"
                  className={"mp-group-head" + (shut ? " folded" : "") + (unfolded ? " static" : "")}
                  aria-expanded={unfolded ? undefined : !shut}
                  aria-label={headLabel}
                  tabIndex={unfolded ? -1 : 0}
                  onClick={() => !unfolded && setFoldedProviders(toggleProviderFold(folded, provider))}
                >
                  <ProviderIcon provider={provider} name={entry.group.name} size={14} />
                  <span className="mp-group-name">{entry.group.name}</span>
                  <span className={"mp-group-count" + (shut && holds ? " chosen" : "")}>
                    {shut && holds && chosenInfo ? chosenInfo.name : count}
                  </span>
                  {left && (
                    <span className={"mp-left" + (left.low ? " low" : "")} id={uid + "-left-" + provider}>
                      {left.text}
                    </span>
                  )}
                  {!unfolded && (
                    <span className="mp-group-chevron" aria-hidden="true">
                      {shut ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
                    </span>
                  )}
                </button>
                {!shut &&
                  entry.sections.map((g) => (
                    <div
                      key={g.group ?? ""}
                      role={g.group ? "group" : undefined}
                      aria-label={g.group ? g.name + ", " + g.group : undefined}
                    >
                      {g.group && (
                        <div className="mp-subhead" aria-hidden="true">
                          {g.group}
                        </div>
                      )}
                      {g.models.map(({ m, index }) => {
                        const key = keyFor(m);
                        const on = selected === key;
                        const current = active === key;
                        const starKey = favoriteKey(host.key, m);
                        const favorite = favorites.includes(starKey);
                        const facts = modelFacts(m);
                        const meta = [facts[0]?.text, m.description].filter(Boolean).join(" · ");
                        const desc = [
                          m.recommended && uid + "-r" + index,
                          meta && uid + "-d" + index,
                          !m.available && uid + "-u" + index,
                        ]
                          .filter(Boolean)
                          .join(" ");
                        return (
                          <div key={key} className="mp-model-line">
                          <div
                            role="option"
                            id={uid + "-m" + index}
                            aria-selected={on}
                            aria-disabled={!m.available || undefined}
                            aria-label={m.name}
                            aria-describedby={desc || undefined}
                            className={"mp-option" + (m.available ? "" : " unavailable") + (current ? " active" : "")}
                            onClick={() => ready && pick(key)}
                          >
                            {/* T3 Code's row: the provider's mark, the name, a check when chosen. */}
                            <span className="mp-lead" aria-hidden="true">
                              <ProviderIcon provider={provider} name={entry.group.name} size={16} />
                            </span>
                            <span className="mp-text">
                              <span className="mp-name">
                                <span className="mp-name-text">{m.name}</span>
                                {on && <Check size={14} className="mp-check" aria-hidden="true" />}
                                {m.recommended && (
                                  <span className="mp-tag" id={uid + "-r" + index}>
                                    Recommended
                                  </span>
                                )}
                              </span>
                              {meta && (
                                <small className="mp-meta" id={uid + "-d" + index} title={meta}>
                                  {meta}
                                </small>
                              )}
                              {!m.available && <small id={uid + "-u" + index}>Unavailable</small>}
                            </span>
                          </div>
                          <button type="button" className="mp-star" aria-pressed={favorite} aria-label={`Favorite ${m.name} from ${entry.group.name}`} onClick={() => toggleFavorite(starKey)}>
                            <Star size={16} fill={favorite ? "currentColor" : "none"} />
                          </button>
                          </div>
                        );
                      })}
                    </div>
                  ))}
                {!shut && entry.rest > 0 && (
                  <MoreRow
                    id={optionId(MORE + provider)}
                    rest={entry.rest}
                    providerName={entry.group.name}
                    active={active === MORE + provider}
                    onClick={() => showMore(MORE + provider, false)}
                  />
                )}
              </div>
            );
          })}
          {paged.rest > 0 && (
            <MoreRow id={optionId(MORE)} rest={paged.rest} active={active === MORE} onClick={() => showMore(MORE, false)} />
          )}
          {searching && !groups.length && (
            <div className="mp-note" role="status">
              {query.trim() ? `No models match “${query.trim()}”.` : "Star a model to see it here."}
            </div>
          )}
        </div>
          </div>
        </div>
      )}
      {!empty && (waiting.length > 0 || missing.length > 0) && (
        <ProvidersNote waiting={waiting} missing={missing} setup={setup("Providers")} />
      )}

      {!empty && (
        <div className="mp-dock">
          <div className="mp-controls-row">
            <div className="mp-thinking-col">
              <div className="mp-controls-head">
                <span id={uid + "-thinking"} className="mp-controls-title">
                  Thinking
                </span>
                {levels.length > 0 && (
                  <span className="mp-controls-val">
                    {level && levels.includes(level)
                      ? effortLabel(level)
                      : effectiveInfo?.defaultEffort
                        ? `Default (${effortLabel(effectiveInfo.defaultEffort)})`
                        : "Default"}
                    {level && levels.includes(level) && (
                      <button type="button" className="mp-effort-reset" disabled={!ready} onClick={() => setLevel("")} aria-label="Reset thinking to default" title="Use default">
                        <RotateCcw size={13} aria-hidden="true" />
                      </button>
                    )}
                  </span>
                )}
              </div>
              {levels.length && effectiveInfo ? (
                <ThinkingSlider
                  levels={levels}
                  value={levels.includes(level) ? level : ""}
                  defaultEffort={effectiveInfo.defaultEffort}
                  bot={scope === "global" ? undefined : bot}
                  disabled={!ready || !effectiveInfo.available}
                  onChange={setLevel}
                />
              ) : (
                <div className="mp-thinking-auto">
                  {catalog.loading ? "Loading…" : effectiveInfo ? "Automatic" : "Choose a model"}
                </div>
              )}
            </div>
            {fast && (
              <div className="mp-fast-wrap">
                <div className="mp-controls-head mp-fast-head">
                  <span className="mp-controls-title">Fast</span>
                </div>
                <FastSwitch
                  effective={effectiveSpeed}
                  supported={supportsFast}
                  disabled={!ready}
                  onToggle={() => {
                    const next = fastFlip(
                      effectiveSpeed,
                      speedSettings.inherited,
                      scope === "chat" || scope === "bot" ? scope : "global",
                      preferredFast,
                    );
                    setSpeedEdit((next ?? target.inheritedSpeed) === (target.savedSpeed ?? target.inheritedSpeed) ? undefined : next);
                    setSaved(false);
                    setError("");
                  }}
                />
              </div>
            )}
          </div>
          {fast && effectiveSpeed !== "off" && (
            <small role="status" className={speeds?.[effectiveSpeed] ? "mp-speed-note warn" : "mp-speed-note"}>
              {speeds?.[effectiveSpeed]
                ? "Fast uses plan allowance faster."
                : "Unavailable for this model."}
            </small>
          )}
        </div>
      )}
      {unavailable && (
        <p role="alert">Saved model unavailable. Pick another.</p>
      )}
      {(error || catalog.error) && (
        <p role="alert">
          {error || catalog.error}{" "}
          <button type="button" className="set-link" onClick={() => void catalog.reload()}>
            Reload
          </button>
        </p>
      )}
      <div className="model-save">
        {saved && <small role="status">Saved.</small>}
        <button type="button" className="secondary" onClick={cancel} disabled={saving}>Cancel</button>
        <Button type="button" variant="filled" className="lg-compact" onClick={() => void apply()} disabled={!canApply}>
          {saving ? "Saving…" : "Apply"}
        </Button>
      </div>
    </div>
  );
}

/** The row under a page of models that draws the next page: "Show 25 more", or "Show the last 3". */
function MoreRow({ id, rest, providerName, active, onClick }: { id: string; rest: number; providerName?: string; active: boolean; onClick: () => void }) {
  return (
    <div
      role="option"
      id={id}
      aria-selected={false}
      aria-label={moreAccessibilityLabel(rest, providerName)}
      className={"mp-option mp-more" + (active ? " active" : "")}
      onClick={onClick}
    >
      <span className="mp-lead" aria-hidden="true">
        <ChevronDown size={14} />
      </span>
      <span className="mp-text">
        <span className="mp-name">{moreLabel(rest)}</span>
      </span>
    </div>
  );
}

/** One quiet line about providers that are on but have no models here yet. */
function ProvidersNote({
  waiting,
  missing,
  setup,
}: {
  waiting: ProviderStatus[];
  missing: ProviderStatus[];
  setup: ReactNode;
}) {
  const parts = [];
  if (missing.length)
    parts.push(names(missing.map((p) => p.name)) + " not connected.");
  if (waiting.length)
    parts.push(names(waiting.map((p) => p.name)) + " starting…");
  return (
    <p className="mp-providers">
      {parts.join(" ")}
      {setup && <> {setup}</>}
    </p>
  );
}
