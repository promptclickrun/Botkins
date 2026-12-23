// The model picker (Face spec page 29): a card with the model, its plan and the thinking slider, then
// one filter per provider over a list that changes in place, and a search of everything. The phone's is
// mobile/src/features/models/ModelPicker.tsx; what both decide is in shared/modelPicker.ts.
import { useContext, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent, type ReactNode } from "react";
import { Check, ChevronDown, ChevronUp, RefreshCw, Search, Star, Undo2, X } from "lucide-react";
import type { Bot, Chat, FastMode, ModelChoice, ModelInfo, Preferences, ProviderStatus } from "./types";
import ProviderIcon from "./ProviderIcon";
import { ModelMark } from "./ModelMark";
import { faceVars } from "./face/FaceChat";
import { colorOf, lookOf } from "./botkins";
import { faceColors } from "./shared/face";
import { LEVEL_TEXT, type RouterLevel } from "./shared/modelRouter";
import { effortLabel, findModel, modelFacts, modelName, plainError, PROVIDER_NAMES, refreshModels, useModelCatalog, useProviders, useProviderUsage } from "./providers";
import { ModelPickerState, pickerHost } from "./ModelPickerHost";
import { cleanPicks, favoriteKey, levelFrom, levelIssue, olderLabel, olderModels, pickerChange, pickerFilters, pickerScopes, pickerTarget, pickerWords, pickModel, planLine, QUICK, quickPicks, rememberPick, routerAllowed, supports, validSelection, type ModelPicks, type PickerScope, type PickerTarget } from "./shared/modelPicker";
import { moreAccessibilityLabel, moreLabel, PAGE_SIZE, pageGroups, pageMatches } from "./modelPages";
import { modelMatchesQuery, readFoldedProviders, toggleProviderFold, writeFoldedProviders } from "./modelFold";
import { storageKey } from "./storage";
import { isRoutineChat } from "../desktop/link/routine-chat.mjs";
import { FastSwitch, ThinkingSlider } from "./ThinkingSlider";
import { fastFlip, sliderIndex } from "./thinking";
import { LoadingGrid } from "./LoadingGrid";
import "./models.css";
import { useUnfold } from "./SettingsRows";
import "./modelSheet.css";

/* What this window remembers for the picker: the starred models and the ones set lately. */
const FAVORITES_KEY = storageKey("favoriteModels");
const PICKS_KEY = storageKey("modelPicks");
const listeners = new Set<() => void>();
const stored = () => (typeof localStorage === "undefined" ? null : localStorage);
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}
let favoritesCache: string[] | undefined;
function getFavorites() {
  if (!favoritesCache) favoritesCache = readFoldedProviders(stored(), FAVORITES_KEY);
  return favoritesCache;
}
function toggleFavorite(key: string) {
  favoritesCache = toggleProviderFold(getFavorites(), key);
  writeFoldedProviders(favoritesCache, stored(), FAVORITES_KEY);
  for (const listener of listeners) listener();
}
let picksCache: ModelPicks | undefined;
function getPicks() {
  if (!picksCache) {
    try {
      picksCache = cleanPicks(JSON.parse(stored()?.getItem(PICKS_KEY) ?? "{}"));
    } catch {
      picksCache = {};
    }
  }
  return picksCache;
}
function keepPick(key: string, effort: string | undefined) {
  picksCache = rememberPick(getPicks(), key, effort, Date.now());
  try {
    stored()?.setItem(PICKS_KEY, JSON.stringify(picksCache));
  } catch {
    // Storage may be unavailable; the pick still shows until the window closes.
  }
  for (const listener of listeners) listener();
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
  return (
    <span className={"model-badge" + (className ? " " + className : "")}>
      <ModelMark model={choice.model} name={info?.name} provider={provider} size={size} />
      <span className="model-badge-name">{modelName(choice, list, fallback)}</span>
      {effort && choice.reasoningEffort && <span className="model-badge-effort">{effortLabel(choice.reasoningEffort)}</span>}
    </span>
  );
}

const keyFor = (m: ModelInfo) => JSON.stringify([m.id, m.provider ?? ""]);
const SAVED = "saved";
/** "A", "A and B", "A, B and C". */
export const names = (list: string[]) =>
  list.length < 2 ? list.join("") : list.slice(0, -1).join(", ") + " and " + list[list.length - 1];

/** A row's model and the line under its name. `effort` is the level a quick pick was last set at. */
type Row = { m: ModelInfo; note: string; effort?: string };
type Section = { group?: string; models: Row[] };
type Group = { provider: string; name: string; sections: Section[] };
/** The key of a "Show more" row: a provider's, or the search's (MORE alone). */
const MORE = "more:";
const isMore = (key: string) => key.startsWith(MORE);
/** The row that shows a provider's older models, or puts them away. */
const OLDER = "older";

/** Rows under their provider, in the order given; a provider with services (OpenCode) is split by service. */
function groupRows(rows: Row[]): Group[] {
  const groups: Group[] = [];
  for (const row of rows) {
    const provider = row.m.provider ?? "";
    let group = groups.find((g) => g.provider === provider);
    if (!group) groups.push((group = { provider, name: row.m.providerName ?? PROVIDER_NAMES[provider] ?? provider, sections: [] }));
    let section = group.sections.find((s) => s.group === row.m.group);
    if (!section) group.sections.push((section = { group: row.m.group, models: [] }));
    section.models.push(row);
  }
  return groups;
}

/** Keeps `el` in view inside the scrolling list. */
function reveal(list: HTMLElement | null, el: HTMLElement | null) {
  if (!list || !el) return;
  if (el.offsetTop < list.scrollTop) list.scrollTop = el.offsetTop;
  else if (el.offsetTop + el.offsetHeight > list.scrollTop + list.clientHeight)
    list.scrollTop = el.offsetTop + el.offsetHeight - list.clientHeight;
}

/** What happens without a model here, where no one model is inherited. */
const INHERIT_HELP: Partial<Record<PickerScope, string>> = {
  routines: "Each routine runs on its bot's model", subagents: "Whichever model the chat that starts it runs on", computerUse: "Whichever model the chat that asks for computer use runs on",
  avatar: "A faster model with Low reasoning on your default model's plan, else the default model", compaction: "Whichever model the chat runs on",
  upkeep: "The low-cost model chosen from each bot's model", backup: "A turn whose model can't answer ends and says why",
};

type PickerProps = {
  /** "message": the model for one message in a project chat, held like a routine's and given by `onChange`. */
  scope: PickerScope;
  id: string | null;
  value?: ModelChoice;
  inherited?: ModelChoice;
  coordinator?: ModelChoice;
  speedSettings?: { value?: FastMode; inherited?: FastMode };
  /** The bot whose model this is; the sheet wears its color. */
  bot?: Bot;
  done?: () => void;
  /** A routine or next message receives its choice only on Apply. */
  onChange?: (choice: ModelChoice | undefined) => void;
  /** Opens Settings › Model providers. Without it the picker names the providers but offers no link. */
  openProviders?: () => void;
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
  const allowed = !state || pickerScopes(props.scope, host.access, context).includes(props.scope);
  if (!host.online) return <p role="status">{host.name ?? "This computer"} isn't connected.</p>;
  if (!allowed) return <p role="status">You can't change this model.</p>;
  const target = pickerTarget(props.scope, context);
  if (!state) Object.assign(target, { id: props.id, saved: props.value ?? null, inherited: props.inherited, savedSpeed: props.speedSettings?.value, inheritedSpeed: props.speedSettings?.inherited ?? "off" });
  const key = JSON.stringify([host.key, host.access.memberId, state?.remote?.selection, props.scope, props.id, bot?.id]);
  return <Editor key={key} {...props} bot={bot} host={host} target={target} busy={!!chat && state?.streams?.[chat.id] !== undefined} />;
}

function Editor({ target, host, bot, busy, done, onChange, openProviders, hostId, speedSettings: initialSpeed }:
  PickerProps & { host: ReturnType<typeof pickerHost>; target: PickerTarget; /** A reply is under way in this chat. */ busy: boolean }) {
  const { scope, inherited, saved: value } = target;
  const speedSettings = ["global", "chat", "bot"].includes(scope) && (initialSpeed || host.settings) && supports(host.access, "fast-mode-v1")
    ? { value: target.savedSpeed, inherited: target.inheritedSpeed } : undefined;
  const catalog = useModelCatalog(hostId, scope === "computerUse");
  const { providers } = useProviders(hostId);
  // What is left of each provider's plan, for the card.
  const { usage } = useProviderUsage(hostId);
  // Botkins Router ("model-router-v1") is a model choice for chats, bots and the defaults, never a backup or compaction model.
  const allowRouter = routerAllowed(scope, host.access);
  const models = useMemo(() => allowRouter ? catalog.models : catalog.models.filter((m) => m.provider !== "botkins-router"), [allowRouter, catalog.models]);
  const fallback = providers?.find((p) => p.default)?.id;
  const [edit, setEdit] = useState<ModelChoice | null>();
  const draft = (edit === undefined ? value : edit) ?? undefined;
  const favorites = useSyncExternalStore(subscribe, getFavorites);
  const picks = useSyncExternalStore(subscribe, getPicks);
  const [refreshing, setRefreshing] = useState(false);
  const [speedEdit, setSpeedEdit] = useState<FastMode | null>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(""),
    [saved, setSaved] = useState(false),
    [query, setQuery] = useState("");
  // The filter the person tapped, the one the picker opened on, and the providers whose older models are open.
  const [tapped, setTapped] = useState<string>();
  const [opened, setOpened] = useState<string>();
  const [expanded, setExpanded] = useState<string[]>([]);
  // How many pages of models each provider shows, and a search's matches; a new search starts at one.
  const [pages, setPages] = useState<Record<string, number>>({});
  const [searchPages, setSearchPages] = useState(1);
  // The row the arrow keys are on when it isn't the chosen one. Undefined follows the chosen row.
  const [cursor, setCursor] = useState<string>();
  const uid = useId();
  const list = useRef<HTMLDivElement>(null);
  const chips = useRef<(HTMLButtonElement | null)[]>([]);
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
  // The list marks the model in force, inherited or not; the card says where it comes from.
  const selected = effectiveInfo ? keyFor(effectiveInfo) : draft ? SAVED : "";
  const words = pickerWords(target, bot?.name);
  const issue = levelIssue(effective, effectiveInfo, effortLabel);
  // A bot's backup model is drawn under a More, which opens when that choice no longer works.
  useUnfold(issue || unavailable && draft);
  const nameOfProvider = (m: ModelInfo) => m.providerName ?? PROVIDER_NAMES[m.provider ?? ""] ?? m.provider ?? "";
  const about = (m: ModelInfo) => [modelFacts(m)[0]?.text, m.description].filter(Boolean).join(" · ");

  const older = useMemo(() => olderModels(models), [models]);
  const filters = useMemo(() => pickerFilters(models, (id) => PROVIDER_NAMES[id] ?? id), [models]);
  const quick = useMemo(() => quickPicks(models, favorites, picks, host.key), [models, favorites, picks, host.key]);
  // It opens on the quick picks, or else the current model's provider, and stays put as stars change.
  const home = quick.length ? QUICK : effectiveInfo?.provider ?? filters[0]?.provider ?? QUICK;
  if (opened === undefined && models.length && !catalog.loading) setOpened(home);
  const wanted = tapped ?? opened ?? home;
  // A list that was replaced may not have that provider any more.
  const filter = wanted === QUICK || filters.some((f) => f.provider === wanted) ? wanted : home;
  const searching = !!query.trim();
  const inList = searching ? models.filter((m) => modelMatchesQuery(m, query)) : filter === QUICK ? [] : models.filter((m) => (m.provider ?? "") === filter);
  const open = expanded.includes(filter);
  // Older versions wait behind a row, but never the one in use.
  const behind = searching || filter === QUICK ? [] : inList.filter((m) => older.has(m) && m !== effectiveInfo);
  const rows: Row[] = searching
    ? inList.map((m) => ({ m, note: [nameOfProvider(m), about(m)].filter(Boolean).join(" · ") }))
    : filter === QUICK
      ? quick.map(({ model: m, effort }) => ({ m, effort, note: [nameOfProvider(m), effort && effortLabel(effort)].filter(Boolean).join(" · ") }))
      : [...inList.filter((m) => !older.has(m) || (!open && m === effectiveInfo)), ...(open ? inList.filter((m) => older.has(m)) : [])].map((m) => ({ m, note: about(m) }));
  const groups: Group[] = filter === QUICK && !searching
    ? (rows.length ? [{ provider: QUICK, name: "Quick picks", sections: [{ models: rows }] }] : [])
    : groupRows(rows);
  // Only a page of a long list is drawn (a provider can list hundreds); the chosen one is always among them.
  const isChosen = (row: Row) => !!effectiveInfo && row.m === effectiveInfo;
  const paged = searching
    ? pageMatches<Row, Section, Group>(groups, searchPages, isChosen)
    : { groups: pageGroups<Row, Section, Group>(groups, pages, isChosen), rest: 0 };
  const hasOlder = !searching && filter !== QUICK && (open ? inList.some((m) => older.has(m)) : behind.length > 0);

  // The rows in the order arrow keys move through them.
  const order = [
    ...(draft && !info && !searching ? [SAVED] : []),
    ...paged.groups.flatMap((p) => [
      ...p.sections.flatMap((s) => s.models.filter(({ m }) => m.available).map(({ m }) => keyFor(m))),
      ...(p.rest > 0 ? [MORE + p.group.provider] : []),
    ]),
    ...(paged.rest > 0 ? [MORE] : []),
    ...(hasOlder ? [OLDER] : []),
  ];
  const optionId = (key: string) => {
    if (key === SAVED) return uid + "-saved";
    if (key === OLDER) return uid + "-older";
    if (isMore(key)) return uid + "-more-" + key.slice(MORE.length).replace(/[^\w-]/g, "_");
    return uid + "-m" + models.findIndex((m) => keyFor(m) === key);
  };
  const active = cursor !== undefined && order.includes(cursor) ? cursor : selected;
  const visible = order.includes(active);
  useEffect(() => {
    if (visible) reveal(list.current, document.getElementById(optionId(active)));
  }, [active, visible, filter, models]);

  /** Draws the next page behind a "Show more" row; from the keyboard, the arrows go on into it. */
  function showMore(key: string, fromKeys: boolean) {
    const provider = key.slice(MORE.length);
    const all = (key === MORE ? groups : groups.filter((g) => g.provider === provider)).flatMap((g) => g.sections.flatMap((s) => s.models));
    const from = (key === MORE ? searchPages : (pages[provider] ?? 1)) * PAGE_SIZE;
    if (key === MORE) setSearchPages((n) => n + 1);
    else setPages((shown) => ({ ...shown, [provider]: (shown[provider] ?? 1) + 1 }));
    if (!fromKeys) return setCursor(undefined);
    const next = all.slice(from, from + PAGE_SIZE).find(({ m }) => m.available);
    setCursor(next ? keyFor(next.m) : key);
  }
  function toggleOlder() {
    setCursor(undefined);
    setExpanded(open ? expanded.filter((id) => id !== filter) : [...expanded, filter]);
  }
  function show(next: string) {
    setTapped(next);
    setQuery("");
    setCursor(undefined);
    if (list.current) list.current.scrollTop = 0;
  }

  const change = (choice?: ModelChoice) => {
    setCursor(undefined);
    setEdit(choice ?? null);
    if (speedEdit && speedEdit !== "off" && !findModel(models, choice ?? inherited, fallback)?.fastModes?.[speedEdit]) setSpeedEdit(undefined);
    setSaved(false);
    setError("");
  };
  /** Picks a model; a level the new model doesn't have waits for the person to choose another (levelIssue). */
  function pick(key: string) {
    if (key === SAVED) return;
    const m = models.find((m) => keyFor(m) === key);
    if (!m || !m.available) return;
    // A quick pick comes back at the level it was last set at.
    change(pickModel(m, rows.find((row) => row.m === m)?.effort ?? level, effectiveInfo?.provider));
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
        // On a "Show more" or older row, or a model the arrow keys reached through one.
        e.preventDefault();
        if (isMore(active)) showMore(active, true);
        else if (active === OLDER) toggleOlder();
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
    if (isMore(key) || key === OLDER) setCursor(key);
    else pick(key);
  }
  function setLevel(effort: string) {
    const m = effectiveInfo;
    if (!m || (effort && !m.efforts.includes(effort))) return;
    // Back on exactly what is inherited, with nothing saved here, is no change at all.
    if (!value && inherited && m === inheritedInfo && (effort || m.defaultEffort) === (inherited.reasoningEffort ?? m.defaultEffort)) return change(undefined);
    change({
      model: m.id,
      provider: m.provider,
      ...(m.source && { source: m.source }),
      ...(effort && { reasoningEffort: effort }),
    });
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
  const routed = effectiveInfo?.provider === "botkins-router";
  const cancel = () => {
    setEdit(undefined);
    setSpeedEdit(undefined);
    setSaved(false);
    setError("");
    setQuery("");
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
      if (draft && info) keepPick(favoriteKey(host.key, info), draft.reasoningEffort ?? info.defaultEffort);
      if (!mounted.current) return;
      setEdit(undefined);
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

  // The card: the model in force, who serves it and what is left, the level and where it comes from.
  const cardProvider = effectiveInfo?.provider ?? (effective ? effective.provider ?? fallback : undefined);
  const plan = usage?.find((u) => u.provider === cardProvider);
  const limit = plan?.limits.find((l) => l.primary && l.percentRemaining !== undefined) ?? plan?.limits.find((l) => l.percentRemaining !== undefined && !l.model);
  const status = providers?.find((p) => p.id === cardProvider);
  const cardName = effective ? modelName(effective, models, fallback) : words.clear || "No model chosen";
  const cardNote = effective && cardProvider
    ? planLine(effectiveInfo ? nameOfProvider(effectiveInfo) : status?.name ?? PROVIDER_NAMES[cardProvider] ?? cardProvider, status?.plan ?? plan?.plan, limit?.percentRemaining, plan?.account === "api-key")
    : INHERIT_HELP[scope] ?? "";
  const shownLevel = levels[sliderIndex(levels, level, effectiveInfo?.defaultEffort)];
  // Every scope but the global default can go back to what it follows. A named mode (Automatic, No
  // backup model) is a choice of its own, so it stays on show; a default shows only once it can be reset.
  const clears = scope !== "global" && (!!draft || !["chat", "bot", "message", "routine"].includes(scope));
  // The card says where the level comes from. A model without levels says where it comes from here.
  const origin = levels.length ? (target.kept ? words.own : "") : draft || scope === "global" ? words.own : inherited ? words.inherited : "";
  // Defaults for everything belong to no bot, so they wear no bot's color.
  // Edit bot's Intelligence page and its Backup model fold already name these two.
  const onBotPage = !done && (scope === "bot" || scope === "botBackup");
  const tint = bot && ["chat", "bot", "botBackup", "message", "routine"].includes(scope) ? faceVars(faceColors(lookOf(bot), colorOf(bot))) : undefined;
  const chipIds = [QUICK, ...filters.map((f) => f.provider)];

  return (
    <div
      className={"model-picker" + (done ? " mp-sheet" : " mp-inline") + (tint ? " face-roles" : "")}
      style={tint}
      onKeyDown={(e) => {
        if (e.key !== "Escape" || e.nativeEvent.isComposing) return;
        e.preventDefault();
        e.stopPropagation();
        cancel();
      }}
    >
      <div className="mp-top">
        <div className="mp-title">
          <h2 id={uid + "-label"} className={onBotPage ? "visually-hidden" : undefined}>{words.title}</h2>
          <p aria-live="polite">{[draft && patch ? "Not applied yet" : origin, host.name].filter(Boolean).join(" · ")}</p>
        </div>
        <button type="button" className="mp-round" aria-label="Refresh models" title="Refresh models" disabled={!ready} onClick={() => void refresh()}>
          <RefreshCw className={refreshing ? "mp-refreshing" : ""} size={16} aria-hidden="true" />
        </button>
        {done && <button type="button" className="mp-round" aria-label="Close" title="Close" onClick={cancel}><X size={20} aria-hidden="true" /></button>}
      </div>
      {empty ? (
        <div className="mp-empty" role="status">
          <strong>No provider connected.</strong>
          {openProviders && <small>{setup("Set up providers")}</small>}
        </div>
      ) : (
        <div className="mp-body">
          <div className="mp-card">
            <div className="mp-card-head">
              <span className="mp-mark" aria-hidden="true">
                {effective && <ModelMark model={effective.model} name={cardName} provider={cardProvider} size={20} />}
              </span>
              <span className="mp-card-name">
                <strong>{cardName}</strong>
                {cardNote && <small className={limit && limit.percentRemaining! <= 10 ? "low" : undefined}>{cardNote}</small>}
              </span>
              {fast && (supportsFast || effectiveSpeed !== "off") && (
                <FastSwitch
                  effective={effectiveSpeed}
                  supported={supportsFast}
                  disabled={!ready}
                  onToggle={() => {
                    const next = fastFlip(effectiveSpeed, speedSettings.inherited, scope === "chat" || scope === "bot" ? scope : "global", preferredFast);
                    setSpeedEdit((next ?? target.inheritedSpeed) === (target.savedSpeed ?? target.inheritedSpeed) ? undefined : next);
                    setSaved(false);
                    setError("");
                  }}
                />
              )}
              {shownLevel !== undefined && (
                <span className="mp-card-level">
                  <strong>{issue ? "Choose a level" : effortLabel(shownLevel)}</strong>
                  {!issue && <small>{levelFrom(target, bot?.name, draft ?? null)}</small>}
                </span>
              )}
            </div>
            {levels.length > 0 && effectiveInfo && (
              <ThinkingSlider levels={levels} value={level} defaultEffort={effectiveInfo.defaultEffort} label={routed ? "Level" : "Reasoning"}
                disabled={!ready || !effectiveInfo.available} onChange={setLevel} />
            )}
            {effectiveInfo && !levels.length && !catalog.loading && <p className="mp-auto">This model sets its own reasoning.</p>}
            {issue && <p className="mp-issue" role="alert">{issue}</p>}
            {routed && !issue && level in LEVEL_TEXT && <p className="mp-auto">{LEVEL_TEXT[level as RouterLevel].about}</p>}
            {fast && effectiveSpeed !== "off" && (
              <p role="status" className="mp-auto">{speeds?.[effectiveSpeed] ? "Fast uses plan allowance faster." : "Fast is unavailable for this model."}</p>
            )}
          </div>
          {scope === "bot" && <p className="mp-auto mp-scope-note">For new chats. Chats you already have keep their model.</p>}
          {busy && <p className="mp-auto mp-scope-note">The reply under way keeps its model. A change starts with your next message.</p>}
          {clears && (
            <button type="button" className="mp-inherit" aria-pressed={!draft} disabled={!ready} onClick={() => change(undefined)}>
              <Undo2 size={18} aria-hidden="true" />
              <span>
                <strong>{words.clear}</strong>
                <small>{inherited ? modelLabel(inherited, models, fallback) + " · " + target.source : INHERIT_HELP[scope]}</small>
              </span>
              {!draft && <Check size={18} aria-hidden="true" />}
            </button>
          )}
          <div className="mp-main">
            <div className="mp-filters" role="toolbar" aria-label="Providers"
              onKeyDown={(e) => {
                const at = chips.current.indexOf(e.target as HTMLButtonElement);
                const next = e.key === "ArrowRight" ? at + 1 : e.key === "ArrowLeft" ? at - 1 : e.key === "Home" ? 0 : e.key === "End" ? chipIds.length - 1 : -1;
                if (at < 0 || next < 0 || next >= chipIds.length) return;
                e.preventDefault();
                chips.current[next]?.focus();
              }}>
              {chipIds.map((id, i) => {
                const entry = filters[i - 1];
                const on = !searching && filter === id;
                const label = entry ? entry.name || "Other models" : "Quick picks";
                return (
                  <button key={id} ref={(el) => { chips.current[i] = el; }} type="button" className={"mp-chip" + (entry ? "" : " mp-chip-star")}
                    aria-pressed={on} aria-label={label} title={label} tabIndex={id === filter ? 0 : -1} onClick={() => show(id)}>
                    {entry ? <ProviderIcon provider={entry.provider} name={entry.name} size={15} /> : <Star size={16} fill="currentColor" aria-hidden="true" />}
                    {entry && <span>{label}</span>}
                  </button>
                );
              })}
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
                  <Check size={16} className="mp-check" aria-hidden="true" />
                </div>
              )}
              {catalog.loading && !models.length && (
                <div className="mp-note mp-loading" role="presentation">
                  <LoadingGrid compact delay={0} label="Loading models" caption="Loading models…" />
                </div>
              )}
              {paged.groups.map((entry) => (
                <div key={entry.group.provider} role="group" aria-label={entry.group.name}>
                  {entry.sections.map((section) => (
                    <div key={section.group ?? ""} role={section.group ? "group" : undefined} aria-label={section.group}>
                      {section.group && <div className="mp-subhead" aria-hidden="true">{section.group}</div>}
                      {section.models.map(({ m, note }) => {
                        const key = keyFor(m);
                        const index = models.indexOf(m);
                        const on = selected === key;
                        const starKey = favoriteKey(host.key, m);
                        const favorite = favorites.includes(starKey);
                        const desc = [m.recommended && uid + "-r" + index, note && uid + "-d" + index, !m.available && uid + "-u" + index].filter(Boolean).join(" ");
                        return (
                          <div key={key} className={"mp-model-line" + (on ? " on" : "")}>
                            <div
                              role="option"
                              id={uid + "-m" + index}
                              aria-selected={on}
                              aria-disabled={!m.available || undefined}
                              aria-label={m.name}
                              aria-describedby={desc || undefined}
                              className={"mp-option" + (m.available ? "" : " unavailable") + (active === key ? " active" : "")}
                              onClick={() => ready && pick(key)}
                            >
                              {/* Over one provider, the maker's mark; over several, the mark of who serves it. */}
                              <span className="mp-lead" aria-hidden="true">
                                {filter === QUICK || searching
                                  ? <ProviderIcon provider={m.provider ?? ""} name={nameOfProvider(m)} size={22} />
                                  : <ModelMark model={m.id} name={m.name} provider={m.provider} size={22} />}
                              </span>
                              <span className="mp-text">
                                <span className="mp-name">
                                  <span className="mp-name-text">{m.name}</span>
                                  {m.recommended && <span className="mp-tag" id={uid + "-r" + index}>Recommended</span>}
                                </span>
                                {note && <small className="mp-meta" id={uid + "-d" + index} title={note}>{note}</small>}
                                {!m.available && <small id={uid + "-u" + index}>Unavailable</small>}
                              </span>
                              {on && <Check size={16} className="mp-check" aria-hidden="true" />}
                            </div>
                            <button type="button" className="mp-star" aria-pressed={favorite} aria-label={`Favorite ${m.name} from ${nameOfProvider(m)}`} onClick={() => toggleFavorite(starKey)}>
                              <Star size={16} fill={favorite ? "currentColor" : "none"} />
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  ))}
                  {entry.rest > 0 && (
                    <MoreRow
                      id={optionId(MORE + entry.group.provider)}
                      rest={entry.rest}
                      providerName={entry.group.name}
                      active={active === MORE + entry.group.provider}
                      onClick={() => showMore(MORE + entry.group.provider, false)}
                    />
                  )}
                </div>
              ))}
              {paged.rest > 0 && (
                <MoreRow id={optionId(MORE)} rest={paged.rest} active={active === MORE} onClick={() => showMore(MORE, false)} />
              )}
              {hasOlder && (
                <div role="option" id={optionId(OLDER)} aria-selected={false} className={"mp-option mp-older" + (active === OLDER ? " active" : "")} onClick={toggleOlder}>
                  {open ? <ChevronUp size={16} aria-hidden="true" /> : <ChevronDown size={16} aria-hidden="true" />}
                  <span>{open ? "Hide older models" : olderLabel(behind.length)}</span>
                </div>
              )}
              {!catalog.loading && !rows.length && (searching || filter === QUICK) && models.length > 0 && (
                <div className="mp-note" role="status">
                  {searching ? `No models match “${query.trim()}”.` : "Star a model to see it here."}
                </div>
              )}
            </div>
            {(waiting.length > 0 || missing.length > 0) && (
              <ProvidersNote waiting={waiting} missing={missing} setup={setup("Providers")} />
            )}
          </div>
          <div className="mp-find">
            <span className="mp-find-line">
              <Search size={16} aria-hidden="true" />
              <input
                type="text"
                aria-label="Search all models"
                aria-controls={uid + "-list"}
                placeholder="Search all models"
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
                    if (!visible && order.length && !isMore(order[0]!) && order[0] !== OLDER) setCursor(order[0]);
                    list.current?.focus();
                  }
                }}
              />
            </span>
          </div>
        </div>
      )}
      {unavailable && !issue && draft && (
        <p role="alert">{modelName(draft, models, fallback)} isn&apos;t available now. Choose another model.</p>
      )}
      {(error || catalog.error) && (
        <p role="alert">
          {error || catalog.error}{" "}
          <button type="button" className="set-link" onClick={() => void catalog.reload()}>
            Reload
          </button>
        </p>
      )}
      {(!!patch || saved) && (
        <div className="mp-save">
          {saved && !patch && <small role="status">Saved.</small>}
          {!!patch && <button type="button" className="mp-apply" onClick={() => void apply()} disabled={!canApply}>{saving ? "Saving…" : words.apply}</button>}
        </div>
      )}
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
