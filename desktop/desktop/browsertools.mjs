// Tools a bot runs on a paired Chromium browser extension (Chrome or Edge) or the built-in
// isolated Chromium engine (`desktop/browser/router.mjs`).
//
// Tools are exposed while at least one paired browser extension is enabled or `settings.nativeBrowser`
// is switched on (interactive owner turns only for the native engine).
import { defineTool } from "./providers/index.mjs";
import { turnAccess } from "./team-turn.mjs";
import { turnLive } from "./child-work.mjs";
import { withWorkingTab } from "./browser/working-tab.mjs";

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
            const input = args && typeof args === "object" ? args : {};
            const result = await withWorkingTab(this.ws, tool.name, async () => {
              if (!active()) throw new Error("This turn is no longer active");
              const call = () => link.call(tool.name, input, context);
              const metrics = this.ws.automationMetrics;
              const answer = metrics ? await metrics.wrap("browser", tool.name, input, call, context) : await call();
              if (!unattended && answer?.browser && Number.isSafeInteger(answer.tabId) && tool.name !== "browser_close_tab") {
                this.ws.workingTab?.target(answer.browser, answer.tabId);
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
