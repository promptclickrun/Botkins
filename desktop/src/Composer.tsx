import { MarkdownField, type MessageInput } from "./MarkdownField";
import { createContext, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { focusRequestOnArrowUp } from "./shared/composerStack";
import { dropRecipe } from "./recipeStudio";
import { ArrowUp, Square, BrainCircuit, ChevronDown, CornerUpRight, ListPlus, LoaderCircle, Paperclip, Plus, X, File, Folder, Quote, Sparkles, SquareTerminal, Target, Wrench, PencilLine } from "lucide-react";
import type { DraftAttachment } from "./draftStore";
import { registerPdfDraft } from "./pdfSession";
import { useAsk, useMenu } from "./Pages";
import { SketchDialog } from "./SketchDialog";
import { Glass } from "glisse";
import {
  MAX_MENTIONS,
  MentionChips,
  MentionMenu,
  findTrigger,
  mentionKey,
  mentionOptions,
  toInput,
  useMentionables,
  useProjectPulls,
  type DraftMention,
} from "./MentionMenu";
import type { Attachment, Bot, BotLook, BotVoice, Capability, MentionInput } from "./types";
import { addRef, MAX_RAIL_REFS, refLabel, type RailRef } from "./shared/composerRail";
import { promptSegments, referenceLabels, tagDeletion, tagLabels } from "./shared/promptTags";
import { catalogWithOptions, insertTag, slashArgumentHint, slashMenu } from "./shared/composerSlash";
import {
  filterSlashOptions,
  SLASH_KINDS,
  sharedCatalogCache,
} from "./composerAutocomplete";
import {
  findSlashParent,
  insertSlashTag,
  isSideCommand,
  matchCommandOptions,
  optionRows,
  parseSlashInput,
  resolveCommandOptions,
  stripSlashRange,
} from "./slashCommand";
import { CallButton, useComposerVoice } from "./ComposerVoice";
import { OPEN_DIALOG, noFilesWhy, planPaste, takesLoosePaste, PASTE_MAX_FILES } from "./pasteAttach";
import ProviderIcon, { hasProviderMark } from "./ProviderIcon";
import { clicksGuarded, settleStopPhase, stopDisabled, stopPhaseTimer, type StopPhase } from "./composerStop";
import "./composer.css";
import { UpdateHost } from "./UpdateHost";

/** A reply's quoted text, set by a message's Reply action in ChatView. */
export const QuoteContext = createContext<{ quote: string; setQuote: (q: string | ((current: string) => string)) => void } | null>(null);
/** A chat may attach a control to the message box itself. */
export const ComposerDockContext = createContext<ReactNode>(null);
export const GoalContext = createContext<{ open?: () => void; update?: () => void; planUpdate?: { id: string; name: string } } | null>(null);
const goalCommand: Capability = {
  command: "goal", name: "/goal", kind: "Command", source: "Botkins", duringTurn: true,
  description: "Start or manage a goal in this chat.",
};

const NO_MENTIONS: DraftMention[] = [];
const NO_REFS: RailRef[] = [];

type Props = {
  /** Shared by the two workspace composers when switching views. */
  attachments?: [DraftAttachment[], (next: DraftAttachment[] | ((current: DraftAttachment[]) => DraftAttachment[])) => void];
  botId: string;
  chatId?: string;
  /** The window's view generation (state.remote.selection), for the voice buttons: an action is bound to the view it was made in. */
  selection?: number;
  listPulls?: boolean;
  sourceKey: string;
  draft: string;
  placeholder: string;
  busy: boolean;
  /** Default action when sending while busy: steer (default), queue, or interrupt. */
  busyDelivery?: "steer" | "queue" | "interrupt";
  sending: boolean;
  change: (value: string) => void;
  send: (options?: { attachments?: Attachment[]; quote?: string; mentions?: MentionInput[]; promptTags?: string[]; delivery?: "steer" | "queue" | "interrupt" }, onDispatch?: () => void) => Promise<boolean | void> | void;
  stop?: () => void;
  canUpload?: boolean;
  canVoice?: boolean;
  mainChat?: boolean;
  above?: boolean;
  model?: string;
  /** The provider of that model, for the mark on the model button. */
  modelProvider?: string;
  pickModel?: () => void;
  /** The bots of a text-only group or channel, which "@" addresses. */
  members?: Bot[];
  topicChannel?: boolean;
  /** Teammates available to @mention in a one-bot chat (when Teamwork is on). */
  teammates?: Bot[];
  /** Other people in this chat: typing @ offers them to notify with a mention. */
  people?: { id: string; name: string; hint?: string }[];
  /** Called when the user starts or stops typing in a multi-person chat. */
  onTyping?: (active: boolean) => void;
  /** Records picked with "@" and "#", kept with their inline labels. */
  mentions?: DraftMention[];
  setMentions?: (list: DraftMention[]) => void;
  /** People, bots and pull requests picked with "@" and "#". */
  refs?: RailRef[];
  setRefs?: (list: RailRef[]) => void;
  /** The bot this composer talks to, for the voice dock. */
  /** The bot asks the person something in this chat (line 2 of the voice strip says so). */
  asking?: boolean;
  botName?: string;
  /** That bot's look, for the voice dock. */
  botLook?: BotLook;
  /** That bot's voice of its own, if it has one: Live Voice starts with it. */
  botVoice?: BotVoice;
  /** The computer that has the chat, where the window shows several at once. */
  hostId?: string;
  /** Makes a chat to talk in when there is none yet (the home composer). */
  startChat?: () => Promise<string>;
  /** In a project chat: the picker of the agent the next message goes to, beside the model ("project-chat-v1"). */
  agent?: ReactNode;
  /** Disable Live Voice / Talk in this composer (e.g. a project chat, which routes each turn per message). */
  noVoice?: boolean;
  /** Text only, with no files to attach. */
  textOnly?: boolean;
  /** A message sent while busy can only steer (a worker's chat, WorkerChat.tsx): no Queue beside Send. */
  steerOnly?: boolean;
};

export default function Composer({
  botId,
  chatId,
  selection,
  listPulls,
  sourceKey,
  draft,
  placeholder,
  busy,
  busyDelivery = "steer",
  sending,
  change,
  send,
  stop,
  canUpload = true,
  canVoice = true,
  mainChat,
  above,
  model,
  modelProvider,
  pickModel,
  members,
  topicChannel,
  teammates,
  people,
  onTyping,
  mentions = NO_MENTIONS,
  setMentions = () => {},
  refs = NO_REFS,
  setRefs = () => {},
  botName,
  asking,
  botLook,
  botVoice,
  hostId,
  startChat,
  agent,
  noVoice,
  attachments,
  textOnly,
  steerOnly,
}: Props) {
  const [focused, focus] = useState(false);
  const [dismissed, dismiss] = useState(false);
  const blurTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancelBlur = () => {
    if (!blurTimer.current) return;
    clearTimeout(blurTimer.current);
    blurTimer.current = null;
  };
  useEffect(() => cancelBlur, []);
  const [choices, setChoices] = useState<Capability[]>(() => sharedCatalogCache.peek(botId, chatId, sourceKey)?.choices ?? []);
  // Remember picked capabilities locally so inline tags & nested subcommands stay highlighted even while the catalog refreshes.
  const [pickedCaps, setPickedCaps] = useState<Capability[]>([]);
  // Picks belong to this draft, even when a command clears it without starting a turn.
  useEffect(() => {
    if (!draft && pickedCaps.length) setPickedCaps([]);
  }, [draft, pickedCaps.length]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [index, setIndex] = useState(0);
  const input = useRef<MessageInput>(null);
  const listId = useId();
  // "@" and "#" at the caret open the mention menu: people/bots/teammates in the chat, or projects, wiki pages and files.
  const [caret, setCaret] = useState(draft.length);
  const onTypingRef = useRef(onTyping);
  onTypingRef.current = onTyping;
  const typingRef = useRef<{ clear: (() => void) | null; lastSent: number }>({ clear: null, lastSent: 0 });
  const idleTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  function stopTyping() {
    if (idleTimer.current) {
      clearTimeout(idleTimer.current);
      idleTimer.current = undefined;
    }
    const clear = typingRef.current.clear;
    if (!clear) return;
    typingRef.current.clear = null;
    typingRef.current.lastSent = 0;
    clear();
  }
  function pulseTyping() {
    const fn = onTypingRef.current;
    if (!fn) return;
    if (idleTimer.current) clearTimeout(idleTimer.current);
    idleTimer.current = setTimeout(() => {
      idleTimer.current = undefined;
      stopTyping();
    }, 3000);
    const now = Date.now();
    if (!typingRef.current.clear || now - typingRef.current.lastSent >= 2000) {
      typingRef.current.clear = () => fn(false);
      typingRef.current.lastSent = now;
      fn(true);
    }
  }
  useEffect(() => () => stopTyping(), [chatId]);
  useEffect(() => {
    if (!onTyping) stopTyping();
  }, [onTyping]);
  const clampedCaret = Math.max(0, Math.min(caret, draft.length));
  const parsed = parseSlashInput(draft, clampedCaret);
  const showCatalog = focused && !dismissed && !!parsed;
  const hasSlashText = /(?:^|[\s(\[{])\//.test(draft);
  const show = showCatalog;
  const side = isSideCommand(draft);
  const localFiles = useState<DraftAttachment[]>([]);
  const menu = useMenu();
  const dialogs = useAsk();
  const [sketch, setSketch] = useState(false);
  useEffect(() => setSketch(false), [selection, chatId]);
  const [files, setFiles] = attachments ?? localFiles;
  const [attachError, setAttachError] = useState("");
  const [dragging, setDragging] = useState(false);
  const reply = useContext(QuoteContext);
  const composerDock = useContext(ComposerDockContext);
  const goal = useContext(GoalContext);
  const trigger = findTrigger(draft, clampedCaret);
  const triggerOpen = focused && !dismissed && !!trigger;
  const found = useMentionables(triggerOpen || /(?:^|[\s([{])#/.test(draft), chatId, botId);
  const pulls = useProjectPulls(listPulls && triggerOpen && trigger?.sigil === "#" ? chatId : undefined, trigger?.query ?? "");
  const records = found.data?.externalNames && trigger && draft.slice(0, trigger.start).trim()
    ? { ...found.data, externalNames: undefined } : found.data;
  const mentionChoices = trigger ? mentionOptions(trigger.sigil, trigger.query, records, members, pulls.value?.items, people, teammates) : [];
  // Spaces are allowed while the text still matches something.
  const mentioning = triggerOpen && (!/\s/.test(trigger!.query) || mentionChoices.length > 0 || pulls.loading);
  const mentionAt = Math.min(index, Math.max(0, mentionChoices.length - 1));
  function pickMention(i: number) {
    cancelBlur();
    const choice = mentionChoices[i];
    if (!choice || !trigger) return;
    const m = choice.mention;
    if (m && !mentions.some((x) => mentionKey(x) === mentionKey(m))) {
      if (mentions.length >= MAX_MENTIONS) {
        setAttachError("Mention up to " + MAX_MENTIONS + " records in one message.");
        return;
      }
      setMentions([...mentions, m]);
    }
    if (choice.ref) {
      const list = addRef(refs, choice.ref);
      if (!list) {
        setAttachError("Add up to " + MAX_RAIL_REFS + " people, bots or pull requests to one message.");
        return;
      }
      setRefs(list);
    }
    const next = insertTag(draft, trigger.start, clampedCaret, choice.token);
    change(next.text);
    setCaret(next.caret);
    setIndex(0);
    dismiss(true);
    placeCaret.current = { at: next.caret, value: next.text };
  }
  // The caret goes after an inserted mention in the same commit, before the next key arrives.
  const placeCaret = useRef<{ at: number; value: string }>(undefined);
  useLayoutEffect(() => {
    const el = input.current;
    const want = placeCaret.current;
    if (!el || !want || el.value !== want.value) return;
    placeCaret.current = undefined;
    el.focus();
    el.setSelectionRange(want.at, want.at);
  }, [draft]);
  useEffect(() => {
    if (mentioning) document.getElementById(listId + "-x" + mentionAt)?.scrollIntoView({ block: "nearest" });
  }, [listId, mentionAt, mentioning]);
  const quote = reply?.quote || "";
  // Dictation and Live Voice (src/ComposerVoice.tsx).
  const voice = useComposerVoice({ selection, chatId, bot: members?.length || textOnly || noVoice ? undefined : { id: botId, look: botLook }, botName, botVoice, hostId, draft, change, input, startChat, asking });
  // Stop between the press and the reply ending (composerStop.ts). A Stop belongs to one chat.
  const [stopPhase, setStopPhase] = useState<StopPhase>(null);
  const [stopChat, setStopChat] = useState(chatId);
  if (stopChat !== chatId) {
    setStopChat(chatId);
    setStopPhase(null);
  } else {
    const settled = settleStopPhase(stopPhase, busy && !side);
    if (settled !== stopPhase) setStopPhase(settled);
  }
  useEffect(() => {
    const timer = stopPhaseTimer(stopPhase);
    if (!timer) return;
    const t = setTimeout(() => setStopPhase(timer.next), timer.ms);
    return () => clearTimeout(t);
  }, [stopPhase]);
  // Enter guides an active reply. Queue explicitly saves a separate turn.
  const callHere = mainChat && canVoice && !noVoice && !!chatId && !!botName && !side;
  const ready = !!draft.trim() || mentions.some(m => m.kind === "board") || files.length > 0;
  const noFiles = topicChannel ? "Channels take text only." : noFilesWhy({ textOnly, group: !!members?.length });
  function addFiles(list: DraftAttachment[]) {
    if (!canUpload) return;
    if (noFiles) {
      setAttachError(noFiles);
      return;
    }
    setAttachError("");
    setFiles((prev) => {
      const next = [...prev];
      for (const f of list) if (!next.some((p) => p.path === f.path)) next.push(f);
      if (next.length > PASTE_MAX_FILES) setAttachError("Attach up to " + PASTE_MAX_FILES + " files at a time.");
      return next.slice(0, PASTE_MAX_FILES);
    });
  }
  useEffect(() => {
    if (!chatId || !canUpload || noFiles || sending || files.length >= PASTE_MAX_FILES) return;
    return registerPdfDraft(chatId, addFiles);
  }, [chatId, canUpload, noFiles, sending, files.length]);
  // Files for the loose-paste listener, which is set once.
  const filesNow = useRef(files);
  useEffect(() => {
    filesNow.current = files;
  });
  /**
   * A paste or a drop. A file with a path on this computer attaches as it is; data with no file behind
   * it (a screenshot, "Copy image", an image dragged out of a web page) is kept by the main process
   * first (desktop/pasted-files.mjs). Text is left to the browser. Returns whether this took it.
   * What is planned is in pasteAttach.ts, tested by test/paste-attach.test.mjs.
   */
  function takeData(data: DataTransfer | null | undefined, drop = false): boolean {
    if (!data) return false;
    const list = Array.from(data.files ?? []);
    const plan = planPaste(
      {
        files: list.map((file) => ({ name: file.name, type: file.type, size: file.size, path: window.botkins.pathForFile(file) })),
        // A dropped page's address is not text to paste.
        text: drop ? "" : data.getData("text/plain"),
        listsFiles: Array.from(data.types ?? []).includes("Files"),
      },
      PASTE_MAX_FILES - filesNow.current.length,
    );
    if (!plan.handle) return false;
    if (noFiles) {
      setAttachError(noFiles);
      return true;
    }
    // The bytes are read now, while the browser still holds the clipboard.
    const reads = plan.steps.map((step) => (step.kind === "data" ? list[step.index].arrayBuffer() : null));
    void (async () => {
      const found: Attachment[] = [];
      let problem = plan.message;
      const say = (e: unknown) => String(e instanceof Error ? e.message : e).replace(/^Error invoking remote method '[^']*': (Error: )?/, "");
      if (plan.fromClipboard) {
        try {
          found.push(...(await window.botkins.clipboardFiles()).slice(0, Math.max(0, PASTE_MAX_FILES - filesNow.current.length)));
        } catch (e) {
          problem = say(e);
        }
        if (!found.length && !problem) problem = "Only files saved on this computer can be attached.";
      }
      for (let i = 0; i < plan.steps.length; i++) {
        const step = plan.steps[i];
        if (step.kind === "path") {
          found.push({ name: step.name, path: step.path });
          continue;
        }
        try {
          const file = list[step.index];
          found.push(await window.botkins.savePastedFile({ name: file.name, type: file.type, bytes: new Uint8Array((await reads[i])!) }));
        } catch (e) {
          problem = problem || say(e);
        }
      }
      if (found.length) addFiles(found);
      if (problem) setAttachError(problem);
    })();
    return true;
  }
  // A paste that lands outside the message box while this chat is in front (and no field or dialog
  // wants it) attaches too, and puts the cursor in the box. Set once; it calls the latest handler.
  const loosePaste = useRef<(e: ClipboardEvent) => void>(() => {});
  useEffect(() => {
    loosePaste.current = (e) => {
      const box = input.current;
      const data = e.clipboardData;
      if (!box || !data) return;
      const dialogOpen = Array.from(document.querySelectorAll(OPEN_DIALOG)).some((d) => d.getClientRects().length > 0);
      const ok = takesLoosePaste({
        target: e.target as Element | null,
        active: document.activeElement,
        dialogOpen,
        boxShown: box.getClientRects().length > 0,
        carriesFiles: data.files.length > 0 || Array.from(data.types).includes("Files"),
        defaultPrevented: e.defaultPrevented,
      });
      if (!ok || !takeData(data)) return;
      e.preventDefault();
      box.focus();
    };
  });
  useEffect(() => {
    const listener = (e: ClipboardEvent) => loosePaste.current(e);
    document.addEventListener("paste", listener);
    return () => document.removeEventListener("paste", listener);
  }, []);
  const submitting = useRef(false);
  async function submit(override?: "steer" | "queue" | "interrupt") {
    stopTyping();
    setAttachError("");
    if (goal?.planUpdate && /^\/plan(?:\s|$)/i.test(draft.trim())) return;
    if (goal && /^\/goal(?:\s|$)/i.test(draft.trim())) {
      if (goal.update) return goal.update();
      if (!goal.open) return setAttachError("Goals aren’t available in this chat.");
      if (/^\/goal(?:\s+(?:clear|stop))?$/i.test(draft.trim())) {
        change("");
        return goal.open();
      }
      if (files.length) return setAttachError("Send attachments separately from this command.");
    }
    const submittedFiles = files;
    if (files.length && (!canUpload || noFiles || files.length > PASTE_MAX_FILES)) {
      setAttachError(noFiles || (!canUpload ? "Your team role doesn’t allow uploads." : `Attach up to ${PASTE_MAX_FILES} files at a time.`));
      return;
    }
    const uploads = submittedFiles.map(({ preview, ...file }) => file);
    if (submitting.current) return;
    submitting.current = true;
    let dispatched = false;
    try {
      const sent = await send({
        delivery: override ?? busyDelivery,
        ...(uploads.length && { attachments: uploads }),
        ...(quote && { quote }),
        ...(activeMentions.length && { mentions: activeMentions.map(toInput) }),
        ...(labels.length && { promptTags: labels }),
      }, () => {
        dispatched = true;
        setFiles([]);
        setMentions([]);
        setRefs([]);
        setAttachError("");
        reply?.setQuote("");
      });
      if (dispatched && !sent) {
        setFiles((current) => [...submittedFiles, ...current.filter((f) => !submittedFiles.some((old) => old.path === f.path))]);
        if (quote) reply?.setQuote((current) => current || quote);
      }
    } catch (e) {
      if (dispatched) {
        setFiles((current) => [...submittedFiles, ...current.filter((f) => !submittedFiles.some((old) => old.path === f.path))]);
        if (quote) reply?.setQuote((current) => current || quote);
      }
      setAttachError(e instanceof Error ? e.message : String(e));
    } finally {
      submitting.current = false;
    }
  }
  // While a reply runs, Send does what Settings › Chat says; the arrow beside it has the other ways.
  const sendAs = (delivery: "steer" | "queue" | "interrupt") => () => {
    input.current?.focus();
    void submit(delivery);
  };
  const otherSends = busy && !side && ready
    ? [
        ...(busyDelivery !== "steer" ? [{ label: "Steer", about: "Guides the active reply when supported; queues otherwise", icon: CornerUpRight, run: sendAs("steer") }] : []),
        ...(busyDelivery !== "queue" && !steerOnly ? [{ label: "Queue", about: "Waits and sends after the current reply finishes", icon: ListPlus, run: sendAs("queue") }] : []),
        ...(busyDelivery !== "interrupt" && stop ? [{ label: "Interrupt & send", about: "Stops the current reply and sends right away", icon: Square, run: sendAs("interrupt") }] : []),
      ]
    : [];
  const needCatalog = showCatalog || hasSlashText;
  useEffect(() => {
    const cached = sharedCatalogCache.peek(botId, chatId, sourceKey);
    if (!needCatalog) {
      if (cached) setChoices(cached.choices);
      setError("");
      setLoading(false);
      return;
    }
    let active = true;
    let again: ReturnType<typeof setTimeout> | undefined;
    if (cached) {
      setChoices(cached.choices);
      setLoading(false);
    } else {
      setChoices([]);
      setLoading(true);
    }
    setError("");
    // Cache per chat/bot and refresh automatically when `sourceKey` (skills/tools/MCP) changes.
    // While an MCP server is still starting, re-poll until every server has settled.
    const load = (tries: number, force = false) =>
      sharedCatalogCache
        .load(botId, chatId, sourceKey, (b, c) => window.botkins.catalog(b, c), { force })
        .then((data) => {
          if (!active) return;
          setChoices(data.choices);
          if (tries < 20 && data.servers.some((s) => s.status === "pending")) {
            again = setTimeout(() => void load(tries + 1, true), 3000);
          }
        })
        .catch((e) => {
          if (active && !cached) setError(String(e.message || e));
        })
        .finally(() => {
          if (active) setLoading(false);
        });
    if (!sharedCatalogCache.isFresh(botId, chatId, sourceKey)) {
      void load(0, false);
    } else if (cached?.servers.some((s) => s.status === "pending")) {
      again = setTimeout(() => void load(1, true), 3000);
    }
    return () => {
      active = false;
      clearTimeout(again);
    };
  }, [needCatalog, botId, chatId, sourceKey]);
  const catalog = useMemo(() => {
    const other = choices.filter(c => c.kind !== "Command" || c.command !== "goal");
    return goal?.open ? [...other, goalCommand] : other;
  }, [choices, goal?.open]);
  const knownCaps = useMemo(() => catalogWithOptions(catalog, pickedCaps), [catalog, pickedCaps]);
  const slash = slashMenu(parsed, knownCaps);
  const argument = showCatalog && slashArgumentHint(parsed, knownCaps);
  const segments = useMemo(() => {
    const agents = members?.length ? members.length > 1 ? [...members, { name: "everyone" }] : members : teammates ?? [];
    return promptSegments(draft, knownCaps, referenceLabels(
      refs.map(refLabel), mentions, [...(people ?? []), ...agents], found.data,
    ));
  }, [draft, knownCaps, refs, mentions, people, members, teammates, found.data]);
  const labels = useMemo(() => tagLabels(segments), [segments]);
  const activeMentions = mentions.filter(m => m.kind === "board" || labels.includes("#" + m.label));
  useEffect(() => {
    if (activeMentions.length !== mentions.length) setMentions(activeMentions);
    const kept = refs.filter(ref => labels.includes(refLabel(ref)));
    if (kept.length !== refs.length) setRefs(kept);
  }, [activeMentions, mentions, labels, refs, setMentions, setRefs]);
  const query = (slash?.query ?? "").toLowerCase();
  const atStart = slash ? slash.start === 0 : true;
  const parent =
    slash?.mode === "subcommand"
      ? findSlashParent(knownCaps, slash.parent, atStart)
      : undefined;
  // Subcommands typed so far ("/skill at tomorrow") pick the level of the skill's options that is offered.
  const subOptions = slash?.mode === "subcommand" && parent ? matchCommandOptions(resolveCommandOptions(parent.options, slash.path), query) : [];
  const options: Capability[] =
    slash?.mode === "subcommand"
      ? parent
        ? optionRows(parent, { name: [parent.name, ...slash.path].join(" "), command: [parent.command, ...slash.path].join(" ") }, subOptions)
        : []
      : catalog;
  const matches = slash?.mode === "subcommand" ? options : filterSlashOptions(options, query, busy, false, atStart);
  // Before anything is typed the list is in kinds, each under its heading. Typing puts the best match first, whatever it is.
  const rows = matches.map((c, i) => ({ c, i }));
  const sections: { kind?: Capability["kind"]; items: typeof rows }[] = slash?.mode === "subcommand" || query
    ? [{ items: rows }]
    : SLASH_KINDS.map((kind) => ({ kind, items: rows.filter(({ c }) => c.kind === kind) })).filter(({ items }) => items.length);
  const visible =
    showCatalog && !argument && (slash?.mode !== "subcommand" || (!!subOptions.length && !!matches.length));
  const selected = Math.min(index, Math.max(0, matches.length - 1));
  useEffect(() => {
    document
      .getElementById(listId + "-" + selected)
      ?.scrollIntoView({ block: "nearest" });
  }, [listId, selected]);
  function select(i: number, activate = false) {
    cancelBlur();
    const pickedChoice = matches[i];
    if (!pickedChoice || !slash) return;
    const launch = pickedChoice === goalCommand ? goal?.open : pickedChoice.command === "model" ? pickModel : undefined;
    if (activate && slash.mode === "command" && slash.start === 0 && launch) {
      const stripped = stripSlashRange(draft, slash.start, slash.end);
      change(stripped.text);
      setCaret(stripped.caret);
      setIndex(0);
      launch();
      return;
    }
    if (slash.mode === "command") {
      setPickedCaps((prev) =>
        prev.some((c) => c.command.toLowerCase() === pickedChoice.command.toLowerCase()) ? prev : [...prev, pickedChoice],
      );
    }
    const inserted = insertSlashTag(draft, slash.start, slash.end, pickedChoice.command);
    change(inserted.text);
    setCaret(inserted.caret);
    setIndex(0);
    dismiss(false);
    placeCaret.current = { at: inserted.caret, value: inserted.text };
    input.current?.focus();
  }
  return (
    <div
      className={"composer-shell " + (above ? "above" : "below") + (dragging ? " dragging" : "")}
      onDragOver={(e) => {
        if (!e.dataTransfer.types.includes("Files")) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "copy";
        setDragging(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragging(false);
      }}
      onDrop={(e) => {
        if (!e.dataTransfer.files.length) return;
        e.preventDefault();
        setDragging(false);
        if (dropRecipe(e.dataTransfer)) { e.stopPropagation(); return; }
        takeData(e.dataTransfer, true);
        input.current?.focus();
      }}
    >
      {voice.strip}
      {/* The voice dock covers the message box, and Stop with it. */}
      {voice.docked && busy && stop && !side && (
        <button type="button" className="set-button voice-stop-reply" disabled={stopDisabled(stopPhase)} onClick={() => { setStopPhase("pending"); stop(); }}>
          {stopDisabled(stopPhase) ? "Stopping…" : "Stop reply"}
        </button>
      )}
      {dialogs.node}
      {canUpload && !noFiles && <>
        {menu.node}
        {sketch && <SketchDialog close={() => setSketch(false)} add={file => {
          addFiles([file]);
          setSketch(false);
          input.current?.focus();
        }} />}
      </>}
      {goal?.planUpdate && /^\/plan(?:\s|$)/i.test(draft.trim()) && <UpdateHost name={goal.planUpdate.name} hostId={goal.planUpdate.id} what="do this from here" />}
      {(quote || mentions.some(m => m.kind === "board") || attachError) && (
        <div className="composer-extras">
          {quote && (
            <div className="reply-quote">
              <Quote size={13} />
              <span>{quote}</span>
              <button type="button" aria-label="Cancel reply" onClick={() => reply?.setQuote("")}>
                <X size={13} />
              </button>
            </div>
          )}
          <MentionChips list={mentions.filter(m => m.kind === "board")} remove={(m) => setMentions(mentions.filter((x) => x !== m))} />
          {attachError && (
            <small className="attach-error" role="alert">
              {attachError}
            </small>
          )}
        </div>
      )}
      <div className={composerDock && !voice.docked ? "cw-composer-anchor has-worker-dock" : "cw-composer-anchor"}>
      {!voice.docked && composerDock}
      <Glass className="composer-glass" hidden={voice.docked}>
      <form
        className="composer"
        data-idle={mainChat && !agent && !draft && !files.length && !mentions.length && !refs.length && !busy && !sending && !focused || undefined}
        // The voice dock (in `voice.strip`) stands in for the message box while live voice is on here.
        onSubmit={(e) => {
          e.preventDefault();
          if (!sending) void submit();
        }}
      >
        <div className="composer-body">
        {files.length > 0 && (
          // T3 Code's attachment tiles: a square per file with its remove button in the corner.
          <ul className="composer-tiles" aria-label="Attachments">
            {files.map((f) => (
              <li key={f.path} className="composer-tile" title={f.path}>
                {f.preview ? <img src={f.preview} alt="Sketch" /> : <>
                  {f.kind === "directory" ? <Folder size={18} aria-hidden="true" /> : <File size={18} aria-hidden="true" />}
                  <span className="composer-tile-name">{f.name}</span>
                </>}
                <button
                  type="button"
                  className="composer-tile-remove"
                  aria-label={"Remove " + f.name}
                  onClick={async () => {
                    if (await dialogs.ask({ title: `Remove ${f.name} from this message?`, confirm: "Remove", danger: true })) {
                      setFiles(prev => prev.filter(p => p !== f));
                    }
                  }}
                >
                  <X size={14} strokeWidth={2.4} aria-hidden="true" />
                </button>
              </li>
            ))}
          </ul>
        )}
        <div className="composer-editor">
        <MarkdownField
          input={input}
          tokens={labels}
          role="combobox"
          aria-label="Message"
          aria-autocomplete="list"
          aria-expanded={visible || mentioning}
          aria-controls={visible || mentioning ? listId : undefined}
          aria-activedescendant={
            visible && matches.length
              ? listId + "-" + selected
              : mentioning && !visible && mentionChoices.length
                ? listId + "-x" + mentionAt
                : undefined
          }
          rows={1}
          maxLength={32000}
          placeholder={placeholder}
          value={draft}
          onPaste={(e) => {
            if (takeData(e.clipboardData)) e.preventDefault();
          }}
          onFocus={(e) => {
            cancelBlur();
            focus(true);
            setCaret(input.current?.selectionStart ?? draft.length);
          }}
          onBlur={() => {
            stopTyping();
            // Defer closing the popup by a tick so pointer/touch taps on an option never lose
            // their click if the textarea blurs before onClick fires.
            cancelBlur();
            blurTimer.current = setTimeout(() => {
              blurTimer.current = null;
              focus(false);
            }, 150);
          }}
          change={(value, at) => {
            change(value);
            setCaret(at);
            dismiss(false);
            setIndex(0);
            if (value.trim()) pulseTyping();
            else stopTyping();
          }}
          caret={setCaret}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            // ArrowUp from an empty box (no text and no chips) goes to the request waiting over it, to answer it from the keyboard (shared/composerStack.ts).
            const request = e.currentTarget.closest(".composewrap")?.querySelector<HTMLElement>(".request-panel button:not(:disabled, [data-off-page], [data-off-page] *)");
            if (focusRequestOnArrowUp({ key: e.key, empty: !draft.trim() && !mentions.length && !refs.length, menuOpen: !!(show || mentioning || visible), request: !!request, modifiers: e.shiftKey || e.altKey || e.metaKey || e.ctrlKey })) {
              e.preventDefault();
              request!.focus();
              return;
            }
            const edit = !e.metaKey && !e.ctrlKey && !e.altKey &&
              tagDeletion(draft, segments, input.current!.selectionStart, input.current!.selectionEnd, e.key);
            if (edit) {
              e.preventDefault();
              change(edit.text);
              setCaret(edit.caret);
              placeCaret.current = { at: edit.caret, value: edit.text };
              setIndex(0);
              dismiss(true);
              if (edit.text.trim()) pulseTyping();
              else stopTyping();
              return;
            }
            if (mentioning && !visible) {
              const n = mentionChoices.length;
              if (e.key === "Escape") {
                e.preventDefault();
                dismiss(true);
                return;
              }
              if (n && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
                e.preventDefault();
                setIndex((mentionAt + (e.key === "ArrowDown" ? 1 : -1) + n) % n);
                return;
              }
              if (n && (e.key === "Enter" || e.key === "Tab") && !e.shiftKey) {
                e.preventDefault();
                pickMention(mentionAt);
                return;
              }
              // Enter waits for the list rather than sending a half-typed mention.
              if (e.key === "Enter" && !e.shiftKey && found.loading) {
                e.preventDefault();
                return;
              }
            }
            if (show && e.key === "Escape") {
              e.preventDefault();
              dismiss(true);
              return;
            }
            if (
              visible &&
              matches.length &&
              (e.key === "ArrowDown" || e.key === "ArrowUp")
            ) {
              e.preventDefault();
              setIndex(
                (selected + (e.key === "ArrowDown" ? 1 : -1) + matches.length) %
                  matches.length,
              );
              return;
            }
            if (goal && e.key === "Enter" && !e.shiftKey && draft.trim().toLowerCase() === "/goal") {
              e.preventDefault();
              if (!sending) void submit();
              return;
            }
            if (
              visible &&
              matches.length &&
              !e.shiftKey &&
              (e.key === "Enter" || e.key === "Tab")
            ) {
              e.preventDefault();
              select(selected, e.key === "Enter");
              return;
            }
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              if (!sending && ready && !(visible && loading))
                void submit();
            }
          }}
        />
        </div>
        </div>
        {/* Under the field, one row (T3 Code's footer): attach and the model at the left; dictate
            and the main button (send or stop) at the right. */}
        <div className="composer-bar">
          {canUpload && !members?.length && !textOnly && (
            <button
              type="button"
              className="composer-icon-button composer-attach"
              aria-label="Attach files"
              title="Attachments"
              aria-haspopup="menu"
              aria-expanded={!!menu.node}
              onClick={event => menu.show(event, "Attachments", [
                { label: "Choose files", icon: Folder, run: () => void window.botkins.chooseFiles().then(addFiles).catch(e => setAttachError(String(e.message || e))) },
                { label: "Draw a sketch", icon: PencilLine, disabled: files.length >= PASTE_MAX_FILES, run: () => setSketch(true) },
              ])}
            >
              {mainChat ? <Plus size={20} strokeWidth={2} aria-hidden="true" /> : <Paperclip size={16} strokeWidth={2.2} aria-hidden="true" />}
            </button>
          )}
          {agent}
          {pickModel && (
            <button
              type="button"
              className="composer-control composer-model-pick"
              aria-label={model ? "Chat model and thinking: " + model : "Chat model and thinking"}
              title={"Model and thinking · " + model}
              onClick={pickModel}
            >
              {/* The mark of the model's provider, as on the phone; a provider without one keeps the brain. */}
              {hasProviderMark(modelProvider) ? <ProviderIcon provider={modelProvider} size={16} /> : <BrainCircuit size={16} aria-hidden="true" />}
              {model && <span className="composer-model-name">{model}</span>}
              <ChevronDown size={14} aria-hidden="true" className="composer-model-more" />
            </button>
          )}
          <span className="composer-bar-gap" />
          {/* Just after a Stop lands, the button in its place ignores clicks (composerStop.ts). */}
          <div
            className="composer-actions"
            onClickCapture={(e) => {
              if (!clicksGuarded(stopPhase)) return;
              e.preventDefault();
              e.stopPropagation();
            }}
          >
            {canVoice && voice.mic}
            {callHere && chatId && botName && <CallButton chatId={chatId} botName={botName} />}
            {busy && stop && !side && (
              <button
                type="button"
                className="composer-stop"
                aria-label={stopDisabled(stopPhase) ? "Stopping" : "Stop reply"}
                title={stopDisabled(stopPhase) ? "Stopping…" : "Stop reply"}
                disabled={stopDisabled(stopPhase)}
                onClick={() => {
                  if (stopDisabled(stopPhase)) return;
                  setStopPhase("pending");
                  stop();
                }}
              >
                <Square size={12} fill="currentColor" strokeWidth={0} aria-hidden="true" />
              </button>
            )}
            {otherSends.length > 0 && (
              <button type="button" className="composer-icon-button composer-send-more" aria-label="Other ways to send" title="Other ways to send" aria-haspopup="menu" disabled={sending}
                onClick={(event) => menu.show(event, "Other ways to send", otherSends)}>
                <ChevronDown size={16} aria-hidden="true" />
              </button>
            )}
            {(side || ready || mentions.length > 0 || refs.length > 0 || sending || (!callHere && !(busy && stop))) && (
              <button
                type="submit"
                className="composer-send"
                aria-label={busy && !side ? (busyDelivery === "queue" ? "Queue message" : busyDelivery === "interrupt" ? "Interrupt and send" : "Steer reply") : "Send message"}
                title={busy && !side ? (busyDelivery === "queue" ? "Send after this reply" : busyDelivery === "interrupt" ? "Stop this reply and send right away" : "Guide the current reply when supported, or send after it finishes") : undefined}
                aria-busy={sending || undefined}
                disabled={sending || (!files.length && !mentions.length && !refs.length && (!draft.trim() || draft.trim() === "/"))}
              >
                {sending ? (
                  <LoaderCircle size={16} className="composer-spin" aria-hidden="true" />
                ) : busy && !side && busyDelivery === "queue" ? (
                  <ListPlus size={16} strokeWidth={2.2} aria-hidden="true" />
                ) : busy && !side && busyDelivery === "steer" ? (
                  <CornerUpRight size={16} strokeWidth={2.2} aria-hidden="true" />
                ) : (
                  <ArrowUp size={16} strokeWidth={2.4} aria-hidden="true" />
                )}
              </button>
            )}
          </div>
        </div>
      </form>
      </Glass>
      </div>
      {mentioning && !visible && (
        <MentionMenu
          id={listId}
          sigil={trigger!.sigil}
          options={mentionChoices}
          selected={mentionAt}
          loading={found.loading || pulls.loading}
          error={found.error || pulls.value?.reason || ""}
          filtered={!!trigger!.query}
          pick={pickMention}
        />
      )}
      {argument && (
        <div className="slash-menu" role="status" onMouseDown={e => e.preventDefault()}>
          <div className="argument-help"><SquareTerminal size={20} aria-hidden="true" />{argument}<em>Argument</em></div>
        </div>
      )}
      {visible && (
        <div
          className="slash-menu"
          id={listId}
          role="listbox"
          aria-label="Commands, skills and tools"
          onMouseDown={(e) => e.preventDefault()}
        >
          {loading ? (
            <p>Loading…</p>
          ) : error ? (
            <p role="alert">{error}</p>
          ) : !matches.length ? (
            <p>No matches</p>
          ) : (
            sections.map((section) => (
              <div key={section.kind ?? "all"} role={section.kind && "group"} aria-label={section.kind && section.kind + "s"}>
                {section.kind && <div className="slash-heading" aria-hidden="true">{section.kind}s</div>}
                {section.items.map(({ c, i }) => {
                  const tag = slash?.mode === "subcommand" ? "" : c.source === "Script" ? "Script" : c.source === "plugin" ? "Plugin" : section.kind ? "" : c.kind;
                  return (
                    <button
                      type="button"
                      role="option"
                      id={listId + "-" + i}
                      aria-selected={i === selected}
                      key={c.command}
                      tabIndex={-1}
                      title={c.description || c.hint || undefined}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => select(i, true)}
                    >
                      <span className="mention-icon" aria-hidden="true">
                        {c === goalCommand ? <Target size={20} /> : c.kind === "Skill" ? <Sparkles size={20} /> : c.kind === "Tool" ? <Wrench size={20} /> : <SquareTerminal size={20} />}
                      </span>
                      <span>
                        <strong>{slash?.mode === "subcommand" ? c.name.split(" ").at(-1) : c.name}</strong>
                        <small>{c.description || c.hint}</small>
                      </span>
                      {tag && <em>{tag}</em>}
                    </button>
                  );
                })}
              </div>
            ))
          )}
        </div>
      )}
    </div>
  );
}
