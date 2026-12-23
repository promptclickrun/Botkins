// Tools a bot runs on a paired Chromium browser extension (Chrome or Edge) or the built-in
// isolated Chromium engine (`desktop/browser/router.mjs`).
//
// Tools are exposed while at least one paired browser extension is enabled or `settings.nativeBrowser`
// is switched on (interactive owner turns only for the native engine).
import { approval } from "./approval-mode.mjs";
import { defineTool } from "./providers/index.mjs";
import { turnAccess } from "./team-turn.mjs";
import { turnLive } from "./child-work.mjs";
import { withBrowserRoute } from "./browser/working-tab.mjs";
import { pageReadiness } from "./browser/page-readiness.mjs";
import { isOwnerOnlyChat } from './continuity-guard.mjs';

const NAME = /^browser_[a-z_]{1,42}$/;
const WATCH_MS = 500;

export function listedBrowserTools(list) {
  const seen = new Set();
  return (Array.isArray(list) ? list : []).filter((tool) => {
    if (!tool || typeof tool.name !== "string" || !NAME.test(tool.name) || seen.has(tool.name)) return false;
    if (typeof tool.description !== "string" || !tool.description.trim()) return false;
    if (!tool.parameters || typeof tool.parameters !== "object" || Array.isArray(tool.parameters) || tool.parameters.type !== "object") return false;
    seen.add(tool.name);
    return true;
  });
}

function isUnattendedTurn(chat, run, task) {
  return Boolean(
    chat?.helper || chat?.hostDispatch || chat?.subagent || run?.scheduleId || run?.workflowRunId ||
      run?.proactive || run?.recovery?.proactiveCheck || run?.unattended || task?.unattended ||
      chat?.channel ||
      run?.panelId ||
      run?.routineId ||
      run?.taskId ||
      run?.workflowId ||
      run?.reaction ||
      task?.subagent,
  );
}

export class BrowserExtensionTools {
  /**
   * @param ws      The workspace.
   * @param source  () => { tools(ctx), call(name, args, { signal, botId, chatId, unattended, member }) } | null
   */
  constructor(ws, source = () => null) {
    this.ws = ws;
    this.source = typeof source === "function" ? source : () => source;
  }

  listed(context = {}) {
    try {
      return listedBrowserTools(this.source()?.tools?.(context));
    } catch {
      return [];
    }
  }

  summary() {
    const list = this.listed();
    return { tools: list.length, readOnly: list.filter((tool) => tool.readOnly === true).length };
  }

  tools(bot, chat, run, task) {
    const access = turnAccess(chat, task);
    if (access.member) return [];
    const unattended = isUnattendedTurn(chat, run, task);
    return this.listed({ unattended, member: false }).map((tool) =>
      defineTool(tool.name, {
        family: "browser",
        description: tool.description,
        parameters: tool.parameters,
        skipPermission: true,
        handler: async (args) => {
          const active = () => !(task?.stopped || this.ws.closing || !run || !turnLive(this.ws, chat, task));
          if (!active()) throw new Error("This turn is no longer active");
          const link = this.source();
          if (!link?.call) throw new Error("The browser link isn't running.");
          const gone = new AbortController();
          const watch = setInterval(() => !active() && gone.abort(), WATCH_MS);
          try {
            const context = {
              signal: task?.signal ? AbortSignal.any([task.signal, gone.signal]) : gone.signal,
              botId: bot?.id,
              chatId: chat.id,
              unattended,
              member: false,
            };
            let input = args && typeof args === "object" ? args : {};
            const owner = () => !unattended && active() && !context.signal.aborted && !task.from && !task.agentOrigin &&
              !turnAccess(chat, task).member && !this.ws.accessForTurn?.(chat, task)?.agent && isOwnerOnlyChat(this.ws, chat);
            if (tool.name === 'browser_snapshot' && this.ws.workingTab?.privateControl && owner()) {
              const resume = 'Resume browser';
              const pinned = await this.ws.workingTab.resumeForSnapshot({ bot, chat, input, allowed: owner,
                confirm: async resumeDevice => {
                  if (!resumeDevice || !this.ws.interactions) return false;
                  const answer = await this.ws.interactions.request(chat, task, {
                    kind: 'question', title: 'Finished entering private details?', ownerOnly: true, freeform: false,
                    detail: 'Resume lets the bot read this tab again. It does not approve a payment.', choices: [resume, 'Keep paused'],
                  }, 120000, { signal: context.signal, resumeDevice });
                  return answer.action === 'answer' && answer.value === resume;
                },
              });
              if (pinned) input = pinned;
            }
            const result = await withBrowserRoute(this.ws, tool.name, async check => {
              if (!active()) throw new Error("This turn is no longer active");
              const call = async () => {
                if (tool.name === 'browser_restart') {
                  if (unattended || this.ws.chatPeople?.(chat.id)?.invited?.length !== 0) throw new Error('Restart requires a private owner chat.');
                  const restarted = await link.restartNative(context, async count => {
                    const answer = await approval(this.ws, chat, task, {
                      kind: 'permission', risk: 'high', remember: false, botId: bot.id,
                      title: 'Restart built-in Chromium?', detail: `This closes ${count} built-in tab(s) across chats. Unsaved work will be lost.`,
                    });
                    check?.();
                    return answer.action === 'approve' && active() && !turnAccess(chat, task).member && this.ws.chatPeople(chat.id)?.invited?.length === 0;
                  });
                  if (this.ws.workingTab?.source?.browser === 'native') this.ws.workingTab.target('native', null);
                  return restarted;
                }
                const opened = await link.call(tool.name, input, context);
                const canRead = () => ["always", "deferred"].includes(this.ws.policyFor?.(bot, chat, run, task, "browser_snapshot", { family:"browser" }));
                return pageReadiness(tool.name, opened, !unattended && opened?.snapshot && canRead() ? () => {
                  check?.();
                  if (!active() || !canRead()) throw new Error("This page can no longer be read.");
                  return link.call("browser_snapshot", { browser:opened.browser, tabId:opened.tabId, maxChars:input.maxChars }, context);
                } : null, context.signal);
              };
              const metrics = this.ws.automationMetrics;
              const answer = metrics ? await metrics.wrap("browser", tool.name, input, call, context) : await call();
              if (!unattended && answer?.browser && Number.isSafeInteger(answer.tabId) && tool.name !== "browser_close_tab") {
                this.ws.workingTab?.target(answer.browser, answer.tabId, undefined,
                  owner() ? { botId: bot.id, chatId: chat.id, forkId: chat.activeFork } : undefined);
                if (metrics) await metrics.observeForm(tool.name, input, answer, context);
              }
              return answer;
            });
            const raw = typeof result === "string" ? result : JSON.stringify(result ?? null);
            return this.ws.secureInputs?.scrubRecent ? this.ws.secureInputs.scrubRecent(raw) : raw;
          } catch (err) {
            const rawMsg = err instanceof Error ? err.message : String(err);
            const cleanMsg = this.ws.secureInputs?.scrubRecent ? this.ws.secureInputs.scrubRecent(rawMsg) : rawMsg;
            const out = new Error(cleanMsg);
            if (err && typeof err === "object" && "code" in err) out.code = err.code;
            throw out;
          } finally {
            clearInterval(watch);
          }
        },
      }),
    );
  }
}
