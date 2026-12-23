import { AIOffLine } from "./AIConsent";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent } from "react";
import { ArrowUp, ArrowUpRight, Plus, Square, X } from "lucide-react";
import { applyAppearance } from "./appearance";
import { readChatDisplay } from "./chatDisplay";
import { defaultThreadProject } from "./threadProject";
import { AvatarAnimations, BotAvatar } from "./Avatar";
import { WindowState, type HotMessage } from "./hotState";
import { pageBefore } from "./windowHistory";
import { RichText } from "./RichText";
import { errorText } from "./SettingsRows";
import { detectClientTimeZone } from "./shared/timezones";
import type { Bot, Chat, State } from "./types";
import "./quick-chat.css";

const api = window.botkins;
const LAST_BOT_KEY = "botkins.quickChat.lastBot";
const MAIN_BOT_KEY = "botkins.mainBot";

type SavedPick = { botId: string; at: number };

function readSavedPick(): SavedPick | null {
  try {
    const raw = localStorage.getItem(LAST_BOT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<SavedPick>;
    if (typeof parsed.botId === "string" && parsed.botId) {
      return { botId: parsed.botId, at: typeof parsed.at === "number" ? parsed.at : 0 };
    }
  } catch {
    // Ignore storage read errors in restricted profiles.
  }
  return null;
}

function savePickedBot(botId: string) {
  try {
    localStorage.setItem(LAST_BOT_KEY, JSON.stringify({ botId, at: Date.now() }));
  } catch {
    // Ignore storage write errors in restricted profiles.
  }
}

function readMainBot(): string {
  try {
    return localStorage.getItem(MAIN_BOT_KEY) ?? "";
  } catch {
    return "";
  }
}

function chatActivityTime(chat: Chat): number {
  const last = chat.messages[chat.messages.length - 1];
  return last?.time ?? chat.completedAt ?? chat.time ?? chat.createdAt ?? 0;
}

function pickDefaultBot(state: State): Bot | undefined {
  if (!state.bots.length) return undefined;
  const byId = new Map(state.bots.map((b) => [b.id, b]));
  const saved = readSavedPick();
  const savedBot = saved ? byId.get(saved.botId) : undefined;

  let latestChatBot: Bot | undefined;
  let latestChatAt = 0;
  for (const chat of state.chats) {
    if (chat.archived || chat.projectId || chat.job || chat.panelId) continue;
    const candidate = byId.get(chat.botId);
    if (!candidate) continue;
    const at = chatActivityTime(chat);
    if (at >= latestChatAt) {
      latestChatAt = at;
      latestChatBot = candidate;
    }
  }

  if (savedBot && (!latestChatBot || saved!.at >= latestChatAt)) return savedBot;
  if (latestChatBot) return latestChatBot;
  const main = byId.get(readMainBot());
  return main ?? state.bots[0];
}

export default function QuickChat() {
  const storeRef = useRef<WindowState | null>(null);
  if (!storeRef.current) storeRef.current = new WindowState();
  const store = storeRef.current;

  const state = useSyncExternalStore(store.subscribe, store.workspace, store.workspace);
  const [selectedBotId, setSelectedBotId] = useState("");
  const [activeChatId, setActiveChatId] = useState("");
  const [baselineCount, setBaselineCount] = useState(0);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let alive = true;
    const loadWhole = () => {
      void api.snapshot().then((snap) => {
        if (alive) store.whole(snap);
      }).catch(() => {});
    };
    loadWhole();
    const stopChanged = api.subscribe((snap: State) => store.whole(snap));
    const stopHot = api.subscribeHot?.((hot: HotMessage) => {
      if (!store.hot(hot)) loadWhole();
    });
    const stopFocus = api.onQuickChatFocus?.(() => {
      requestAnimationFrame(() => inputRef.current?.focus());
    });
    return () => {
      alive = false;
      stopChanged();
      stopHot?.();
      stopFocus?.();
    };
  }, [store]);

  useEffect(() => {
    if (state?.settings.appearance) applyAppearance(state.settings.appearance);
  }, [state?.settings.appearance]);

  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        void api.quickChatHide();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, []);

  useEffect(() => {
    if (!state) return;
    if (selectedBotId && state.bots.some((b) => b.id === selectedBotId)) return;
    const picked = pickDefaultBot(state);
    setSelectedBotId(picked?.id ?? "");
  }, [state, selectedBotId]);

  const activeBot = useMemo(
    () => state?.bots.find((b) => b.id === selectedBotId) ?? (state ? pickDefaultBot(state) : undefined),
    [state, selectedBotId],
  );

  const activeChat = useMemo(
    () => (activeChatId ? state?.chats.find((c) => c.id === activeChatId) : undefined),
    [state, activeChatId],
  );

  const host = state?.remote?.unified ? "unified" : (state?.remote?.using?.id ?? "local");
  const liveText = useSyncExternalStore(
    (notify) => (activeChatId ? store.subscribeText(activeChatId, notify) : () => {}),
    () => (activeChatId ? store.text(host, activeChatId) : ""),
    () => "",
  );
  const streaming = useSyncExternalStore(
    (notify) => (activeChatId ? store.subscribeText(activeChatId, notify) : () => {}),
    () => (activeChatId ? store.streaming(host, activeChatId) : false),
    () => false,
  );

  // The main window may be reading another chat. Its preview is clipped, so fetch only
  // the conversation since Quick Chat opened, even if a whole response arrived at once.
  const [session, setSession] = useState<{ id: string; start: number; messages: Chat["messages"] }>();
  useEffect(() => {
    if (!activeChat?.loaded?.local) {
      setSession(undefined);
      return;
    }
    const { id, loaded } = activeChat;
    let current = true;
    void (async () => {
      const pages: Chat["messages"][] = [];
      for (let before = loaded.total; current && before > baselineCount;) {
        const page = await pageBefore(activeChat, before);
        pages.push(page.messages.slice(Math.max(0, baselineCount - page.from)));
        before = page.from;
      }
      if (current) setSession({ id, start: baselineCount, messages: pages.reverse().flat() });
    })().catch(error => { if (current) setError(errorText(error)); });
    return () => { current = false; };
  }, [activeChat, baselineCount]);
  const sessionMessages = activeChat?.loaded?.local
    ? session?.id === activeChat.id && session.start === baselineCount ? session.messages : []
    : activeChat?.messages.slice(Math.max(0, baselineCount - (activeChat.loaded?.from ?? 0))) ?? [];

  useEffect(() => {
    requestAnimationFrame(() => {
      const el = bodyRef.current;
      if (el) el.scrollTop = el.scrollHeight;
    });
  }, [sessionMessages.length, liveText, streaming]);

  useEffect(() => {
    requestAnimationFrame(() => inputRef.current?.focus());
  }, [activeBot?.id]);

  function switchBot(nextId: string) {
    setSelectedBotId(nextId);
    setActiveChatId("");
    setBaselineCount(0);
    setError("");
    if (nextId) savePickedBot(nextId);
    requestAnimationFrame(() => inputRef.current?.focus());
  }

  function startFreshThread() {
    setActiveChatId("");
    setBaselineCount(0);
    setError("");
    requestAnimationFrame(() => inputRef.current?.focus());
  }

  /** Asked and changed in the main window (src/AIConsent.tsx); the draft stays here. */
  const aiOff = !!state && state.settings.aiSharing !== "allow";
  async function sendMessage() {
    const prompt = draft.trim();
    if (!prompt || !activeBot || !state || sending || aiOff) return;
    setError("");
    setSending(true);
    try {
      let chatId = activeChatId;
      if (!chatId || !state.chats.some((c) => c.id === chatId && c.botId === activeBot.id)) {
        const keepsMain = !state.remote?.using || state.remote.using.capabilities.includes("main-chat-v1");
        if (keepsMain && (state.settings.botTap ?? "main") === "main") {
          chatId = await api.mainChat(activeBot.id);
        } else {
          const project = defaultThreadProject(state, activeBot.id, readChatDisplay().defaultProjectRef);
          chatId = project ? await api.startProjectChat([activeBot.id], project.id) : await api.createChat(activeBot.id);
        }
        const existing = state.chats.find((c) => c.id === chatId);
        setBaselineCount(existing?.loaded?.total ?? existing?.messages.length ?? 0);
        setActiveChatId(chatId);
      }
      savePickedBot(activeBot.id);
      setDraft("");
      const tz = state.remote?.using?.member !== true ? detectClientTimeZone() : undefined;
      await api.send(chatId, prompt, tz ? { tz } : undefined);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setSending(false);
      requestAnimationFrame(() => inputRef.current?.focus());
    }
  }

  function onInputKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === "Escape") {
      event.preventDefault();
      void api.quickChatHide();
      return;
    }
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void sendMessage();
    }
  }

  if (!state) {
    return (
      <main className="quick-chat-shell" aria-label="Quick Chat">
        <div className="quick-chat-empty">
          <p>Loading Botkins…</p>
        </div>
      </main>
    );
  }

  const animations = state.settings.appearance?.avatarAnimations !== false;
  const hasConversation = sessionMessages.length > 0 || streaming || !!liveText;

  return (
    <AvatarAnimations enabled={animations}>
      <main className="quick-chat-shell" aria-label="Quick Chat">
        <header className="quick-chat-head">
          <div className="quick-chat-bot">
            {activeBot ? (
              <>
                <BotAvatar bot={activeBot} size={24} state={streaming ? "thinking" : "idle"} animated={streaming} />
                {state.bots.length > 1 ? (
                  <select
                    className="quick-chat-bot-select"
                    aria-label="Active bot"
                    value={activeBot.id}
                    onChange={(e) => switchBot(e.target.value)}
                  >
                    {state.bots.map((bot) => (
                      <option key={bot.id} value={bot.id}>
                        {bot.name}
                      </option>
                    ))}
                  </select>
                ) : (
                  <strong className="quick-chat-bot-name">{activeBot.name}</strong>
                )}
              </>
            ) : (
              <strong className="quick-chat-bot-name">Quick Chat</strong>
            )}
          </div>
          <div className="quick-chat-actions">
            {hasConversation && (
              <button
                type="button"
                className="quick-chat-icon-btn"
                title="New Quick Chat"
                aria-label="New Quick Chat"
                onClick={startFreshThread}
              >
                <Plus size={15} aria-hidden="true" />
              </button>
            )}
            <button
              type="button"
              className="quick-chat-link-btn"
              onClick={() => void api.quickChatOpenInBotkins(activeChatId || undefined)}
            >
              Open in Botkins
              <ArrowUpRight size={13} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="quick-chat-icon-btn"
              title="Close (Esc)"
              aria-label="Close Quick Chat"
              onClick={() => void api.quickChatHide()}
            >
              <X size={15} aria-hidden="true" />
            </button>
          </div>
        </header>

        {!activeBot ? (
          <div className="quick-chat-empty">
            <p className="quick-chat-empty-title">No bots set up yet</p>
            <p className="quick-chat-empty-copy">Open Botkins to create your first bot, then come right back with Quick Chat.</p>
            <button
              type="button"
              className="quick-chat-primary-btn"
              onClick={() => void api.quickChatOpenInBotkins()}
            >
              Open Botkins
            </button>
          </div>
        ) : (
          <>
            {hasConversation && (
              <div className="quick-chat-body" ref={bodyRef} aria-live="polite">
                {sessionMessages.map((msg, idx) => (
                  <div key={msg.clientMessageId ?? `${msg.role}-${msg.time ?? idx}-${idx}`} className={"quick-chat-msg " + (msg.role === "user" ? "is-user" : "is-bot")}>
                    {msg.role === "user" ? (
                      <p className="quick-chat-user-text">{msg.text}</p>
                    ) : (
                      <div className="quick-chat-bot-text">
                        <RichText text={msg.text} />
                      </div>
                    )}
                  </div>
                ))}
                {streaming && (
                  <div className="quick-chat-msg is-bot is-streaming">
                    <div className="quick-chat-bot-text">
                      {liveText ? <RichText text={liveText} /> : <span className="quick-chat-thinking">{activeBot.name} is thinking…</span>}
                    </div>
                  </div>
                )}
              </div>
            )}

            {error && (
              <p className="quick-chat-error" role="alert">
                {error}
              </p>
            )}

            {aiOff && <AIOffLine review={() => void api.quickChatOpenInBotkins("")} />}
            <div className="quick-chat-composer">
              <textarea
                ref={inputRef}
                className="quick-chat-input"
                rows={hasConversation ? 2 : 3}
                value={draft}
                placeholder={`Ask ${activeBot.name} anything…`}
                aria-label={`Message ${activeBot.name}`}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={onInputKeyDown}
              />
              <div className="quick-chat-foot">
                <span className="quick-chat-hint">Enter to send · Shift+Enter for a new line · Esc to close</span>
                <div className="quick-chat-foot-actions">
                  {activeChatId && (
                    <button
                      type="button"
                      className="quick-chat-inline-link"
                      onClick={() => void api.quickChatOpenInBotkins(activeChatId)}
                    >
                      Open in Botkins
                    </button>
                  )}
                  {streaming && activeChatId ? (
                    <button
                      type="button"
                      className="quick-chat-stop-btn"
                      aria-label="Stop reply"
                      onClick={() => void api.stop(activeChatId)}
                    >
                      <Square size={12} aria-hidden="true" />
                      Stop
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="quick-chat-send-btn"
                      disabled={sending || !draft.trim()}
                      aria-label="Send message"
                      onClick={() => void sendMessage()}
                    >
                      <ArrowUp size={15} aria-hidden="true" />
                    </button>
                  )}
                </div>
              </div>
            </div>
          </>
        )}
      </main>
    </AvatarAnimations>
  );
}
