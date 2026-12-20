// Teamwork: in a chat with one bot, that bot can bring in other bots for the parts they do best.
// The asking bot calls ask_teammate; the teammate works in its own session (its own instructions,
// model, skills and memory) and its reply comes back as the tool's result. The asking bot still
// writes the person's answer. Each ask is recorded on the turn (run.teamwork) so the chat can
// show who was asked, what they are doing and what they answered.
//
// Rules:
// - Settings › Teamwork turns it on or off for the whole app; a bot can be kept out of it.
// - A teammate needs access to the chat's project to be asked there.
// - A teammate gets only the message written for it, never the chat, and one line saying whose request it is.
// - Local helpers cannot delegate. Verified cross-host requests can forward only within the hop limit.
// - Up to 8 asks per reply, and the same message is never sent to the same teammate twice.
// - Anything a teammate needs approved is asked in the chat it was called from.
import { agentOriginOf, bounded, listenChild, recordChildReasoning, turnLive } from "./child-work.mjs";
import { createHash, randomUUID } from "node:crypto";
import { validateSelection } from "./preferences.mjs";
import { ROUTER_PATTERNS } from "./router.mjs";
import { resolveDelegation, scopedRules, workTypeField } from './orchestration.mjs';
import { confirmDelegation, overrideParameter, workTypeParameter } from './orchestration-tools.mjs';
import { defineTool } from "./providers/provider.mjs";
import { isGroup } from "./groups.mjs";
import { externalTeammates, inboxOrigin } from "./external-inbox/tools.mjs";
import { mentioned } from "./external-inbox/service.mjs";
import { isOwnerOnlyChat } from "./continuity-guard.mjs";
import { OutgoingDispatches, canForwardAsk, normalizeHostId, peerCapabilities, peerRoster, remoteJob, remoteReply, remoteTeamworkAllowed, requireRemoteTurn as requireOwnerTurn } from "./remote-teamwork.mjs";
import { LIST_FILES_OPERATION } from "./node-host.mjs";
import { requireSequenceAccess, runSequence, sequenceDescription, sequenceParameters } from "./computer-sequence.mjs";
import { COMPUTER_CONTROL, usesComputerModel } from "./computer-tasks.mjs";
import { turnGrants } from "./team-turn.mjs";
import { canUseProject } from "./access.mjs";
import { ActiveWork } from "./active-work.mjs";
import { bindRailStep, recordActivity } from "./activity.mjs";
import { recordCanvas } from "./canvas.mjs";
import { holderSessions } from "./providers/sessions.mjs";

export const MAX_TEAM = 16;
export const MAX_ASKS = 8;
const MESSAGE_MAX = 16000;
const REPLY_MAX = 32000;

/** The session a teammate keeps for one chat, so follow-up asks there build on earlier ones. */
export const helperSessionId = (chat, botId) => (chat.sessionId ?? chat.id) + "-team-" + botId;

/** Where an ask's session lives: the asking chat (default), the work item the turn is on, or nowhere (a one-shot). */
export const ASK_SESSIONS = ["chat", "task", "epic", "project", "fresh"];

/**
 * The session a teammate keeps for one task, Epic or project, shared by every chat that asks it about that work.
 * Kept in `state.scopedHelpers[key]`, never as a chat: it adds nothing to the chat list, marks nothing unread
 * and sends no notification. The ask still shows as a card in the chat that asked. Its state stays off the
 * task and project records, which the apps receive in full.
 */
export const scopedSessionId = (kind, id, botId) => "scope-" + kind + "-" + id + "-team-" + botId;

/** Every scoped session tied to a work item (or, with no id, to a bot): [key, record] pairs. */
export const scopedSessionsOf = (state, { kind, id, botId }) =>
  Object.entries(state.scopedHelpers ?? {}).filter(([key]) =>
    (kind ? key.startsWith("scope-" + kind + "-" + id + "-team-") : true) && (botId ? key.endsWith("-team-" + botId) : true));

const line = (bot) => "- " + bot.name + ": " + bot.role + "." + (bot.summary ? " " + bot.summary.trim().slice(0, 200) : "");

const requestOrigin = (task, run) => agentOriginOf(task) ?? agentOriginOf(run);

// Check again at dispatch: a local ask can still receive a host argument outside its advertised schema.
function requireRemoteTurn(ws, bot, chat, run, task, options) {
  if (requestOrigin(task, run)) throw new Error("An external agent can ask local teammates only.");
  requireOwnerTurn(ws, bot, chat, run, task, options);
}

export class Teamwork {
  constructor(ws) {
    this.ws = ws;
    this.work = new ActiveWork(this);
    this.outgoing = new OutgoingDispatches(ws, ws.state.outgoingDispatches);
    delete ws.state.outgoingDispatches;
  }
  get enabled() {
    return this.ws.state.settings.teamwork !== false;
  }
  /** The bots this one may ask from this chat. Empty when Teamwork doesn't apply. */
  roster(bot, chat, task = this.ws.active.get(chat.id)) {
    if (!this.enabled || bot.teamwork === false || isGroup(chat) || chat.group || chat.helper) return [];
    const project = this.ws.projects.projectOf(chat);
    const grants = turnGrants(this.ws, chat, task);
    return this.ws.state.bots
      .filter((b) => grants.bot(b.id) && b.id !== bot.id && b.teamwork !== false && !b.hidden && (!project || canUseProject(this.ws.state, b, project)))
      .filter(b => !task?.run?.inbox || this.ws.inbox.canDelegate(task.run, task, b.id))
      .slice(0, MAX_TEAM);
  }
  /** What a bot is told about its team. "" when it has none here. */
  brief(bot, chat) {
    const team = this.roster(bot, chat);
    const task = this.ws.active.get(chat.id);
    const nodes = !requestOrigin(task, task?.run) && remoteTeamworkAllowed(this.ws, bot, chat, task?.run, task);
    const remote = !nodes ? "" : "\n" +
      (canForwardAsk(chat) ? "list_host_teammates finds teammates on the owner’s other computers; " : "") +
      "list_node_hosts lists the node hosts your node_* tools work on. Each node enforces its own policy and approvals." +
      (chat.hostDispatch ? " Don't send requests back to the computer that asked you." : "");
    if (!team.length) return remote;
    return (
      "\n\n## Your team\nYou're " + bot.name + ". Your teammates:\n" + team.map(line).join("\n") +
      "\nUse ask_teammate when a teammate fits a substantial part of the request; split independent work across roles. Handle quick requests yourself, or when the person asks for you. Say whom you're asking and why, give them only the context they need, and fold their results into your reply. " +
      (chat.hostDispatch ? "Collect the replies before answering the requesting teammate." : "A reply that takes longer than the wait comes back to this chat later as data, and you answer it then only if it adds something.") + remote
    );
  }
  /**
   * What a teammate is told while it works on an ask. It is the same whoever asks, so the
   * teammate's session keeps one system prompt (desktop/session-prompts.mjs); each message names
   * the teammate it is from ("Message from …", in ask).
   */
  helperNote() {
    return (
      "\n\nA teammate is asking for your help on the person's behalf; each message says which one. " +
      "Do the work and reply to that teammate with the result; they will pass it on. " +
      "You can't ask the person anything from here, and you can't bring in other teammates. If something is missing, or another teammate fits better, say so in your reply."
    );
  }
  tools(bot, chat, run, task, { catalog = false } = {}) {
    if (!catalog && run?.panelId) return [];
    const team = catalog ? [] : this.roster(bot, chat, task);
    const nodes = !requestOrigin(task, run) && (catalog || remoteTeamworkAllowed(this.ws, bot, chat, run, task));
    const remote = nodes && (catalog || canForwardAsk(chat));
    const outside = catalog ? [] : externalTeammates(this.ws, bot, chat, run, task);
    if (!catalog && !team.length && !nodes && !outside.length) return [];
    const localNames = team.map((b) => b.name).join(", ");
    const define = (name, def) => defineTool(name, { family: "teamwork", ...def });
    const tools = [
      ...(remote ? [define("list_host_teammates", {
        description: "List the owner's other Botkins hosts. Pass a returned host ID to list its available bots.",
        parameters: { type: "object", properties: { host: { type: "string", description: "A Botkins host ID." } }, additionalProperties: false },
        handler: async ({ host } = {}) => {
          const hostId = normalizeHostId(host);
          requireRemoteTurn(this.ws, bot, chat, run, task, { teammate: true, hostId });
          const roster = await peerRoster(this.ws.teamworkPeers, hostId);
          requireRemoteTurn(this.ws, bot, chat, run, task, { teammate: true, hostId });
          if (!hostId && chat.hostDispatch) roster.hosts = roster.hosts.filter(host => host.serverId !== chat.sourceHostId);
          return JSON.stringify(hostId === undefined ? roster : { host: roster.host, bots: roster.bots });
        },
      })] : []),
      ...(nodes ? [defineTool("list_node_hosts", {
        description: "List the owner's other Botkins hosts and their advertised node capabilities (availability, bots and shared project folders). Pass a host ID to inspect one host.",
        parameters: { type: "object", properties: { host: { type: "string", description: "Optional Botkins host ID." } }, additionalProperties: false },
        handler: async ({ host } = {}) => {
          const hostId = normalizeHostId(host);
          requireRemoteTurn(this.ws, bot, chat, run, task, { hostId });
          const discovered = await peerCapabilities(this.ws.teamworkPeers, hostId, chat.hostDispatch ? chat.sourceHostId : undefined);
          requireRemoteTurn(this.ws, bot, chat, run, task, { hostId });
          if (hostId === undefined) return JSON.stringify(discovered);
          return JSON.stringify({
            host: discovered.host,
            online: discovered.online,
            unavailable: discovered.unavailable,
            capabilities: discovered.capabilities,
          });
        },
      }),
      defineTool("list_node_files", {
        description: "List files in a project folder shared by one of the owner's node hosts. Use host and project IDs from list_node_hosts.",
        parameters: {
          type: "object",
          properties: {
            host: { type: "string", description: "The node host ID from list_node_hosts." },
            project: { type: "string", description: "A shared project ID advertised by that node host." },
            path: { type: "string", description: "Optional relative subfolder inside the shared project." },
          },
          required: ["host", "project"],
          additionalProperties: false,
        },
        handler: (args, invocation) => this.listNodeFiles(chat, bot, run, task, args ?? {}, invocation),
      }),
      defineTool("node_read_file", {
        description: "Read a file on a node host (inside a shared project folder, or anywhere when whole-computer scope is enabled on that node with project='@computer').",
        parameters: {
          type: "object",
          properties: {
            host: { type: "string", description: "Node host ID from list_node_hosts." },
            project: { type: "string", description: "Shared project ID, or '@computer' if whole-computer scope is enabled." },
            path: { type: "string", description: "Relative path inside the project, or absolute path for '@computer'." },
            encoding: { type: "string", enum: ["utf8", "base64"], description: "Output encoding (default utf8)." },
            offset: { type: "number", description: "Optional byte offset." },
            maxBytes: { type: "number", description: "Optional maximum bytes to read (up to 262144)." },
            truncate: { type: "boolean", description: "Allow reading a prefix of a larger file." },
          },
          required: ["host", "path"],
          additionalProperties: false,
        },
        handler: (args, invocation) => this.runNodeOperation(chat, bot, run, task, "fs.read", args ?? {}, invocation, "node_read_file"),
      }),
      defineTool("node_write_file", {
        description: "Create or overwrite a file on a node host (max 256 KiB). Overwriting an existing file requires overwrite: true and a separate destructive grant.",
        parameters: {
          type: "object",
          properties: {
            host: { type: "string", description: "Node host ID from list_node_hosts." },
            project: { type: "string", description: "Shared project ID, or '@computer' if whole-computer scope is enabled." },
            path: { type: "string", description: "Target file path." },
            content: { type: "string", description: "File contents (utf8 or base64)." },
            encoding: { type: "string", enum: ["utf8", "base64"], description: "Content encoding (default utf8)." },
            overwrite: { type: "boolean", description: "Must be true to overwrite an existing file." },
            createParents: { type: "boolean", description: "Create missing parent folders inside scope." },
          },
          required: ["host", "path", "content"],
          additionalProperties: false,
        },
        handler: (args, invocation) => this.runNodeOperation(chat, bot, run, task, "fs.write", args ?? {}, invocation, "node_write_file"),
      }),
      defineTool("node_mkdir", {
        description: "Create a directory on a node host.",
        parameters: {
          type: "object",
          properties: {
            host: { type: "string", description: "Node host ID from list_node_hosts." },
            project: { type: "string", description: "Shared project ID, or '@computer' if whole-computer scope is enabled." },
            path: { type: "string", description: "Directory path to create." },
            recursive: { type: "boolean", description: "Create parent directories as needed (default true)." },
          },
          required: ["host", "path"],
          additionalProperties: false,
        },
        handler: (args, invocation) => this.runNodeOperation(chat, bot, run, task, "fs.mkdir", args ?? {}, invocation, "node_mkdir"),
      }),
      defineTool("node_move_file", {
        description: "Move or rename a file or folder on a node host.",
        parameters: {
          type: "object",
          properties: {
            host: { type: "string", description: "Node host ID from list_node_hosts." },
            project: { type: "string", description: "Shared project ID, or '@computer' if whole-computer scope is enabled." },
            from: { type: "string", description: "Source path." },
            to: { type: "string", description: "Destination path." },
            overwrite: { type: "boolean", description: "Must be true to overwrite an existing destination." },
          },
          required: ["host", "from", "to"],
          additionalProperties: false,
        },
        handler: (args, invocation) => this.runNodeOperation(chat, bot, run, task, "fs.move", args ?? {}, invocation, "node_move_file"),
      }),
      defineTool("node_delete_file", {
        description: "Delete a file or directory on a node host (always requires its own destructive grant).",
        parameters: {
          type: "object",
          properties: {
            host: { type: "string", description: "Node host ID from list_node_hosts." },
            project: { type: "string", description: "Shared project ID, or '@computer' if whole-computer scope is enabled." },
            path: { type: "string", description: "Path to delete." },
            recursive: { type: "boolean", description: "Required to delete a non-empty directory." },
          },
          required: ["host", "path"],
          additionalProperties: false,
        },
        handler: (args, invocation) => this.runNodeOperation(chat, bot, run, task, "fs.delete", args ?? {}, invocation, "node_delete_file"),
      }),
      defineTool("node_stat_file", {
        description: "Inspect metadata (exists, type, size, mtime, mode) of a path on a node host.",
        parameters: {
          type: "object",
          properties: {
            host: { type: "string", description: "Node host ID from list_node_hosts." },
            project: { type: "string", description: "Shared project ID, or '@computer' if whole-computer scope is enabled." },
            path: { type: "string", description: "Path to inspect." },
          },
          required: ["host", "path"],
          additionalProperties: false,
        },
        handler: (args, invocation) => this.runNodeOperation(chat, bot, run, task, "fs.stat", args ?? {}, invocation, "node_stat_file"),
      }),
      defineTool("node_search_files", {
        description: "Search for files by filename pattern or text query on a node host.",
        parameters: {
          type: "object",
          properties: {
            host: { type: "string", description: "Node host ID from list_node_hosts." },
            project: { type: "string", description: "Shared project ID, or '@computer' if whole-computer scope is enabled." },
            path: { type: "string", description: "Optional subfolder or root directory to search." },
            pattern: { type: "string", description: "Optional filename glob pattern (e.g. '*.ts')." },
            query: { type: "string", description: "Optional case-insensitive text query inside files." },
            limit: { type: "number", description: "Maximum results (up to 200)." },
            maxDepth: { type: "number", description: "Maximum directory depth (up to 12)." },
          },
          required: ["host"],
          additionalProperties: false,
        },
        handler: (args, invocation) => this.runNodeOperation(chat, bot, run, task, "fs.search", args ?? {}, invocation, "node_search_files"),
      }),
      defineTool("node_exec", {
        description: "Run a command on a node host (gated by the node's exec policy and exact-request approval binding). Prefer argv array over a shell string.",
        parameters: {
          type: "object",
          properties: {
            host: { type: "string", description: "Node host ID from list_node_hosts." },
            argv: { type: "array", items: { type: "string" }, description: "Command and arguments as an array (e.g. ['uname', '-a'])." },
            command: { type: "string", description: "Command string (simple commands run without a shell; shell metacharacters require full mode)." },
            project: { type: "string", description: "Optional shared project ID to run inside." },
            cwd: { type: "string", description: "Optional working directory (relative to project if project is given, otherwise absolute)." },
            env: { type: "object", additionalProperties: { type: "string" }, description: "Optional safe environment variable overrides." },
            timeoutMs: { type: "number", description: "Optional timeout in milliseconds (default 30000, max 300000)." },
          },
          required: ["host"],
          additionalProperties: false,
        },
        handler: (args, invocation) => this.runNodeOperation(chat, bot, run, task, "system.run", args ?? {}, invocation, "node_exec"),
      }),
      defineTool("node_which", {
        description: "Locate executable paths on a node host's PATH.",
        parameters: {
          type: "object",
          properties: {
            host: { type: "string", description: "Node host ID from list_node_hosts." },
            names: { type: "array", items: { type: "string" }, description: "Executable names to look up (e.g. ['git', 'node'])." },
          },
          required: ["host", "names"],
          additionalProperties: false,
        },
        handler: (args, invocation) => this.runNodeOperation(chat, bot, run, task, "system.which", args ?? {}, invocation, "node_which"),
      }),
      defineTool("node_computer_apps", {
        description:
          "List running desktop applications and PIDs on a node host using its native CUA driver. Returns only apps with visible windows by default as { apps, totalCount, omittedBackground }; pass query to filter by app name or window title (case-insensitive), limit to cap results (default 50), or include_background: true for windowless processes.",
        parameters: {
          type: "object",
          properties: {
            host: { type: "string", description: "Node host ID from list_node_hosts." },
            include_background: { type: "boolean", description: "Include background or windowless processes (default false)." },
            query: { type: "string", description: "Optional case-insensitive substring filter matching app name or window title." },
            limit: { type: "integer", minimum: 1, maximum: 500, description: "Maximum number of apps to return (default 50)." },
          },
          required: ["host"],
          additionalProperties: false,
        },
        handler: (args, invocation) => this.runNodeOperation(chat, bot, run, task, "computer.apps", args ?? {}, invocation, "node_computer_apps"),
      }),
      defineTool("node_computer_observe", {
        description:
          "Inspect a native app window's accessibility tree (get_window_state) on a node host and return element_token handles for node_computer_act. Tokens are snapshot-scoped, so re-observe after UI changes or if a token goes stale. Omits screenshot pixels by default unless include_screenshot: true.",
        parameters: {
          type: "object",
          properties: {
            host: { type: "string", description: "Node host ID from list_node_hosts." },
            pid: { type: "integer", minimum: 1, description: "Process ID from node_computer_apps." },
            window_id: { type: "string", description: "Optional window ID." },
            include_screenshot: { type: "boolean", description: "Include base64 screenshot image (default false)." },
            max_depth: { type: "integer", minimum: 1, maximum: 20 },
            query: { type: "string" },
          },
          required: ["host", "pid"],
          additionalProperties: false,
        },
        handler: (args, invocation) => this.runNodeOperation(chat, bot, run, task, "computer.observe", args ?? {}, invocation, "node_computer_observe"),
      }),
      defineTool("node_computer_act", {
        description:
          "Perform a native desktop UI action on a node host by element_token from node_computer_observe (preferred) or x/y fallback. Defaults to delivery_mode: \"background\" so the node's pointer stays untouched; use delivery_mode: \"foreground\" only when escalation.suggested is true or background delivery is unsupported. Refuses type_text and set_value on secure/password fields.",
        parameters: {
          type: "object",
          properties: {
            host: { type: "string", description: "Node host ID from list_node_hosts." },
            action: { type: "string", enum: ["click", "double_click", "right_click", "type_text", "press_key", "hotkey", "scroll", "drag", "set_value"] },
            pid: { type: "integer", minimum: 1 },
            window_id: { type: "string" },
            element_token: { type: "string" },
            x: { type: "number" },
            y: { type: "number" },
            to_x: { type: "number" },
            to_y: { type: "number" },
            text: { type: "string" },
            key: { type: "string" },
            keys: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 6 },
            delta_x: { type: "number" },
            delta_y: { type: "number" },
            delivery_mode: { type: "string", enum: ["background", "foreground"] },
            allow_fallback: { type: "boolean" },
          },
          required: ["host", "action", "pid"],
          additionalProperties: false,
        },
        handler: (args, invocation) => this.runNodeOperation(chat, bot, run, task, "computer.act", args ?? {}, invocation, "node_computer_act"),
      }),
      define("node_computer_sequence", {
        description: `On a node host with computer.step, use tokens from node_computer_observe. ${sequenceDescription}`,
        parameters: sequenceParameters(true),
        handler: ({ host, ...args }, invocation) => this.ws.computerUse.withControl(invocation?.[COMPUTER_CONTROL]?.signal ?? task.signal, async signal => {
          requireRemoteTurn(this.ws, bot, chat, run, task, { hostId: normalizeHostId(host) });
          if (typeof host !== "string" || !host.trim()) throw new Error("Choose a node host ID from list_node_hosts.");
          // Resolve once. The same identity pin must hold for every single-step job.
          const discovered = invocation?.[COMPUTER_CONTROL]?.peer ?? await peerCapabilities(this.ws.teamworkPeers, host.trim());
          const outcome = await runSequence(args, async step => {
            requireSequenceAccess(this.ws, bot, chat, run, task, true);
            return this.runNodeOperation(chat, bot, run, task, "computer.step", { host, ...step }, invocation, "node_computer_sequence", discovered, signal);
          });
          return JSON.stringify({ host: discovered.host, ...outcome });
        }),
      }),
      defineTool("node_screen_info", {
        description: "Inspect available displays and screen/accessibility permission status on a node host.",
        parameters: {
          type: "object",
          properties: {
            host: { type: "string", description: "Node host ID from list_node_hosts." },
          },
          required: ["host"],
          additionalProperties: false,
        },
        handler: (args, invocation) => this.runNodeOperation(chat, bot, run, task, "screen.info", args ?? {}, invocation, "node_screen_info"),
      }),
      defineTool("node_screen_capture", {
        description: "Capture a JPEG screenshot of a display on a node host.",
        parameters: {
          type: "object",
          properties: {
            host: { type: "string", description: "Node host ID from list_node_hosts." },
            display: { type: "string", description: "Optional display ID from node_screen_info." },
            maxWidth: { type: "number", description: "Optional max width in pixels (320-1920, default 1280)." },
            quality: { type: "number", description: "Optional JPEG quality (25-85, default 65)." },
          },
          required: ["host"],
          additionalProperties: false,
        },
        handler: (args, invocation) => this.runNodeOperation(chat, bot, run, task, "screen.capture", args ?? {}, invocation, "node_screen_capture"),
      }),
      defineTool("node_screen_input", {
        description: "Send mouse, scroll, or keyboard input events to a display on a node host.",
        parameters: {
          type: "object",
          properties: {
            host: { type: "string", description: "Node host ID from list_node_hosts." },
            display: { type: "string", description: "Optional display ID from node_screen_info." },
            events: { type: "array", items: { type: "object" }, description: "Array of screen input events (move, click, doubleClick, rightClick, down, up, scroll, text, key)." },
          },
          required: ["host", "events"],
          additionalProperties: false,
        },
        handler: (args, invocation) => this.runNodeOperation(chat, bot, run, task, "screen.input", args ?? {}, invocation, "node_screen_input"),
      }),
      defineTool("node_notify", {
        description: "Show a desktop notification on a node host.",
        parameters: {
          type: "object",
          properties: {
            host: { type: "string", description: "Node host ID from list_node_hosts." },
            title: { type: "string", description: "Notification title." },
            body: { type: "string", description: "Optional notification message body." },
          },
          required: ["host", "title"],
          additionalProperties: false,
        },
        handler: (args, invocation) => this.runNodeOperation(chat, bot, run, task, "node.notify", args ?? {}, invocation, "node_notify"),
      })] : []),
      ...this.work.tools(bot, chat, run, task, catalog),
      ...(catalog || remote || team.length || outside.length ? [define("ask_teammate", {
        description:
          (run?.inbox ? "Ask a local teammate by @name. " : chat.hostDispatch ? "Ask a teammate and wait for their reply. " : "Ask a teammate and wait up to four minutes. If they need longer, their reply comes back to this chat. ") + (localNames ? "Local teammates: " + localNames + ". " : "") +
          (outside.length ? "External teammates (use @name, reply arrives later): " + outside.map(p => "@" + p.profile.name).join(", ") + ". " : "") +
          (remote ? "For a bot on another computer, use the host ID and bot ID from list_host_teammates. " : "") +
          "They see only your message, so include the goal, the facts they need and what to send back. To ask several teammates at once, call this tool once for each in the same step.",
        parameters: {
          type: "object",
          properties: {
            teammate: { type: "string", description: remote ? "The local teammate’s name, or a remote bot ID when host is given." : "The teammate's name." },
            ...(remote && { host: { type: "string", description: "The remote teammate’s host ID." } }),
            message: { type: "string", description: "What you need them to do, with the facts they need." },
            expecting: { type: "string", description: "What you need back, such as a short summary, a list or a decision." },
            constraints: { type: "string", description: "Limits their answer must respect." },
            model: { type: "string", description: "Optional model for this ask only (\"provider/model\" or its name). The teammate's own model setting doesn't change." },
            reasoning_effort: { type: "string", description: "Optional reasoning effort for this ask's model (e.g. low, medium, high), when the model offers it." },
            work_type: workTypeParameter,
            confirm_override: overrideParameter,
            pattern: { type: "string", enum: ROUTER_PATTERNS, description: "Only in a Botkins Router chat: single, cascade (a cheaper read-only draft first) or critique (a read-only draft and two reviews first) before the teammate answers. Left out, the router picks." },
            session: {
              type: "string",
              enum: ASK_SESSIONS,
              description: "Which session they answer in. \"chat\" (default) continues their session for this chat. \"task\", \"epic\" or \"project\" continues the one they keep for the task, Epic or project this turn works on, shared with other chats, so a re-review after fixes builds on the first review. \"fresh\" is a one-shot with no history, for an unanchored second look.",
            },
          },
          required: ["teammate", "message"],
          additionalProperties: false,
        },
        handler: (args, invocation) => this.ask(chat, bot, run, task, args ?? {}, invocation),
      })] : []),
    ].map((t) => (t.family ? t : { ...t, family: "teamwork" }));
    return this.ws.computerUse?.sessions?.tools({bot,chat,run,task},tools,{catalog,remote:true}) ?? tools;
  }
  sendExternal(chat, run, target, entry, text) {
    const idempotencyKey = createHash("sha256").update(JSON.stringify([run.id, target.id, text])).digest("hex");
    const receipt = this.ws.inbox.service.host.send({ principalId: target.id, botId: entry.fromBotId, origin: inboxOrigin(chat, run) },
      { version: 1, type: "request", text, idempotencyKey });
    entry.id = receipt.requestId;
    entry.inboxRequest = true;
    entry.remote = { hostId: "inbox:" + target.id, hostName: "External Inbox", botName: target.profile.name };
    (run.teamwork ??= []).push(entry);
    return receipt;
  }
  localAddress(text) {
    return /^@(everyone|all)\b/i.test(text) || this.ws.state.bots.some(b => mentioned(text, b.name));
  }
  privateChat(chat) {
    return !chat.taskId && !chat.workflowId && isOwnerOnlyChat(this.ws, chat);
  }
  externalAddress(chat, text, options) {
    if (/^@external:/i.test(text)) return true;
    if (!text.startsWith("@") || options.author?.memberId || options.recipeEvent || options.proactiveCheck ||
        options.reaction || options.scheduleId != null || options.workflowRunId || options.taskId || options.panelId ||
        !this.privateChat(chat) || this.localAddress(text) || !this.ws.inbox.enabled) return false;
    return this.ws.inbox.principals.listPrincipals().some(p => mentioned(text, p.profile.name));
  }
  externalNames(chat, bots) {
    if (!this.enabled || !this.ws.inbox.enabled || !this.privateChat(chat)) return [];
    const names = this.ws.inbox.principals.listPrincipals().filter(p => !this.localAddress("@" + p.profile.name) &&
      bots.some(b => b.teamwork !== false && this.ws.inbox.service.host.canRequest(p.id, b.id, chat.id))).map(p => p.profile.name);
    return names.filter(name => names.filter(other => mentioned("@" + name, other)).length === 1);
  }
  mention(chat, bots, prompt) {
    const candidates = (Array.isArray(bots) ? bots : [bots]).filter(b => b && b.teamwork !== false);
    const text = this.ws.scrubOutput(prompt.replace(/^@external:/i, "@"));
    const principals = this.ws.inbox.enabled && this.enabled
      ? this.ws.inbox.principals.listPrincipals().filter(p => mentioned(text, p.profile.name)) : [];
    const pairs = [];
    for (const bot of candidates) {
      for (const target of principals) {
        if (this.ws.inbox.service.host.canRequest(target.id, bot.id, chat.id)) pairs.push({ bot, target });
      }
    }
    let route = pairs.length === 1 ? pairs[0] : undefined;
    // A group can reach the same agent through multiple bots. Use its primary bot only for the short form.
    if (pairs.length > 1 && !/^@external:/i.test(prompt) && pairs.every(pair => pair.target.id === pairs[0].target.id)) {
      route = pairs.find(pair => pair.bot.id === chat.botId);
    }
    if (!route) throw new Error("Choose one external teammate who can answer in this chat.");
    const { bot, target } = route;
    const time = Date.now();
    const run = { id: randomUUID(), chatId: chat.id, ...(chat.main && { forkId: chat.activeFork }), time, finished: time,
      title: text.slice(0, 100), status: "Completed", detail: "", notify: false };
    this.sendExternal(chat, run, target, { botId: target.id, fromBotId: bot.id, message: text, status: "waiting", started: time }, text);
    return run;
  }
  async ask(chat, bot, run, task, rawArgs, invocation) {
    const { host, teammate, message, expecting, constraints, session: rawSession, model: rawModel, reasoning_effort: rawEffort, pattern: rawPattern } = rawArgs;
    if (!run || task.stopped || this.ws.closing || !turnLive(this.ws, chat, task))
      throw new Error("This turn is no longer active");
    const team = this.roster(bot, chat, task);
    const hostId = normalizeHostId(host);
    const wanted = String(teammate ?? "").trim().replace(/^@/, "").toLowerCase();
    let remote, helper, pin, external;
    if (hostId !== undefined) {
      requireRemoteTurn(this.ws, bot, chat, run, task, { teammate: true, hostId });
      const roster = await peerRoster(this.ws.teamworkPeers, hostId);
      requireRemoteTurn(this.ws, bot, chat, run, task, { teammate: true, hostId });
      helper = roster.bots.find((b) => b.id === teammate);
      if (!helper) throw new Error("Choose an available bot ID on " + roster.host.name + " from list_host_teammates.");
      pin = roster.pin;
      remote = { hostId, hostName: roster.host.name, botName: helper.name };
    } else {
      helper = team.find((b) => b.name.toLowerCase() === wanted) ?? team.find((b) => b.id === wanted);
      if (!helper && String(teammate).trim().startsWith("@")) {
        const matches = externalTeammates(this.ws, bot, chat, run, task).filter(p => p.profile.name.toLowerCase() === wanted);
        if (matches.length === 1 && !this.ws.state.bots.some(b => b.name.toLowerCase() === wanted)) {
          if (rawModel || rawSession || rawEffort || rawPattern) throw new Error("External teammates choose their own model and session.");
          external = matches[0];
          helper = { id: external.id, name: external.profile.name };
          remote = { hostId: "inbox:" + external.id, hostName: "External Inbox", botName: helper.name };
        }
      }
    }
    if (!helper)
      throw new Error("No teammate is named “" + String(teammate ?? "").slice(0, 60) + "”. Your teammates: " + (team.map((b) => b.name).join(", ") || "none") + ".");
    if (typeof message !== "string" || !message.trim()) throw new Error("Write the message for " + helper.name + ".");
    const provenance = run.inbox && this.ws.inbox.delegate(run, task, helper.id);
    if (provenance && !String(teammate).trim().startsWith("@")) throw new Error(`Address the teammate as @${helper.name}.`);
    if (message.length > MESSAGE_MAX) throw new Error("Keep the message under " + MESSAGE_MAX.toLocaleString("en-US") + " characters.");
    const sessionKind = provenance ? "fresh" : rawSession ?? "chat";
    if (!ASK_SESSIONS.includes(sessionKind)) throw new Error("Choose a session: " + ASK_SESSIONS.join(", ") + ".");
    if (remote && sessionKind !== "chat") throw new Error("A teammate on another computer answers in its chat session only.");
    if (rawPattern !== undefined && !ROUTER_PATTERNS.includes(rawPattern)) throw new Error("pattern is single, cascade or critique.");
    const effort = typeof rawEffort === "string" && rawEffort.trim() ? rawEffort.trim().slice(0, 20) : undefined;
    if (remote && (rawModel || effort || rawPattern || rawArgs.confirm_override || rawArgs.work_type)) throw new Error("A teammate on another computer runs on its own model there: leave out model, reasoning_effort and pattern.");
    const optional = (value) => (typeof value === "string" && value.trim() ? value.trim().slice(0, 2000) : undefined);
    const body = message.trim();
    const rawExpecting = optional(expecting);
    const rawConstraints = optional(constraints);
    // Check duplicate ask and turn limit before any async model lookup or router decision call.
    const asks = (run.teamwork ??= []);
    const safeBody = this.ws.scrubOutput(body);
    const safeExpecting = rawExpecting ? this.ws.scrubOutput(rawExpecting) : undefined;
    const safeConstraints = rawConstraints ? this.ws.scrubOutput(rawConstraints) : undefined;
    const earlier = asks.find((a) => a.botId === helper.id && a.remote?.hostId === remote?.hostId && a.message === safeBody && (a.session ?? "chat") === sessionKind && (a.constraints ?? "") === (safeConstraints ?? "") && (a.expecting ?? "") === (safeExpecting ?? ""));
    const pending = () => JSON.stringify({ teammate: helper.name, status: "pending", message: `Teammate ${helper.name} is still working. Their reply will come back to this chat.` });
    if (earlier) {
      if (earlier.error) throw new Error(helper.name + " couldn't answer: " + earlier.error);
      return earlier.status === "answered" ? JSON.stringify({ teammate: helper.name, reply: earlier.reply }) : pending();
    }
    // Node calls have no per-reply limit; only teammate asks, which each start a model turn, count here.
    if (asks.filter((a) => !String(a.botId).startsWith("node:")).length >= MAX_ASKS) throw new Error("You can ask teammates up to " + MAX_ASKS + " times in one reply. Answer with what you have.");
    // The model for this ask (docs/router-effort-policy.md): one named here wins; otherwise in a routed job the
    // router picks the best model, reasoning effort and pattern for this specific ask (without changing the
    // teammate's default). Dedicated review/security specialist bots keep their configured review model unless
    // explicitly overridden on this ask.
    const scope = { role: 'teammate', botId: helper.id, workType: workTypeField(rawArgs.work_type) };
    const policy = this.ws.state.settings.orchestrationRules;
    const governed = !remote && scopedRules(this.ws, scope).length > 0;
    const exception = rawArgs.confirm_override === true;
    const named = !remote && rawModel ? await this.dispatchModel(rawModel, governed && !exception ? undefined : effort) : undefined;
    const isReviewerBot = /\b(review|reviewer|security|audit|auditor)\b/i.test(String(helper.role ?? ""));
    const plan = remote ? null : await this.ws.router?.planDispatch(run, {
      kind: "teammate",
      body,
      attachments: task.attachments,
      explicit: { ...(named && { selection: named }), ...(effort && { effort }), ...(rawPattern && { pattern: rawPattern }) },
      ...(isReviewerBot && helper.model && { keepSpecialistModel: helper.model }),
    });
    if (!plan && rawPattern && rawPattern !== "single") throw new Error("pattern needs a Botkins Router chat. Leave it out here.");
    let selection = named ?? plan?.selection ?? undefined;
    if (effort && !selection && !governed) selection = await this.dispatchModel(null, effort, helper.model ?? this.ws.state.settings.model);
    let orchestration;
    if (governed || exception) {
      const human = exception && await confirmDelegation(this.ws, chat, run, task, named, `Teammate: ${helper.name}\n${body}`);
      const resolved = await resolveDelegation(this.ws, { ...scope, plan, selection: selection ?? helper.model ?? this.ws.state.settings.model,
        requestedEffort: effort, human, attachments: task.attachments, source: named ? 'agent' : plan ? 'router' : 'default' });
      selection = resolved.selection;
      orchestration = resolved.trace;
    }
    if (plan) plan.trace.workType = scope.workType;
    // Re-check turn liveness after async catalog/router awaits so Stop during planning never starts a teammate.
    if (task.stopped || this.ws.closing || !turnLive(this.ws, chat, task))
      throw new Error("This turn is no longer active");
    // Checked before anything is recorded, so an ask with no work item to tie to is refused whole.
    const holder = remote ? null : this.routedHolder(this.sessionHolder(chat, run, helper, sessionKind), helper, selection);
    const from = {
      kind: "bot",
      botId: bot.id,
      name: bot.name,
      chatId: chat.id,
      via: remote ? "remote" : "teamwork",
    };
    const entry = {
      id: randomUUID(),
      botId: helper.id,
      fromBotId: bot.id,
      from,
      ...(orchestration && { orchestration }),
      ...(remote && { remote }),
      message: safeBody,
      ...(sessionKind !== "chat" && { session: sessionKind }),
      ...(safeExpecting && { expecting: safeExpecting }),
      ...(safeConstraints && { constraints: safeConstraints }),
      status: "waiting",
      started: Date.now(),
    };
    const content = body +
      (rawExpecting ? "\n\nWhat they need back: " + rawExpecting : "") +
      (rawConstraints ? "\n\nConstraints: " + rawConstraints : "");
    if (remote && content.length > MESSAGE_MAX) throw new Error("Keep the whole remote request within 16,000 characters.");
    if (external) {
      const text = "@" + helper.name + " " + this.ws.scrubOutput(content);
      const receipt = this.sendExternal(chat, run, external, entry, text);
      bindRailStep(run, entry, { toolName: "ask_teammate", toolCallId: invocation?.toolCallId, args: rawArgs });
      this.ws.save();
      this.ws.notify();
      return JSON.stringify({ ...receipt, status: "pending", note: "The reply will resume this chat. Do not poll." });
    }
    bindRailStep(run, entry, { toolName: "ask_teammate", toolCallId: invocation?.toolCallId, args: rawArgs });
    asks.push(entry);
    this.ws.notify();
    // The teammate is told whose request this is, as the asker was (desktop/team-turn.mjs).
    const whose = this.ws.speakerLine(chat, run, task, { helping: true, from: requestOrigin(task, run) ?? task.from });
    const prompt = (whose ? whose + "\n" : "") + "Message from " + bot.name + " (" + bot.role + "):\n" + content;
    const parent = task;
    task = this.ws.childWork.begin(chat, run, parent, entry.id, "Teammate", helper.name);
    if (provenance) task.inboxProvenance = provenance;
    const chosen = remote ? undefined : selection ?? helper.model ?? this.ws.state.settings.model;
    const model = chosen?.provider === "botkins-router" ? this.ws.router?.resolve(chosen) : chosen;
    const agent = {
      id: entry.id,
      childWork: true,
      ...(orchestration && { orchestration }),
      name: helper.name,
      prompt: entry.message,
      started: entry.started,
      status: "Running",
      stoppable: true,
      ...(model?.model && { model: (model.provider ? model.provider + "/" : "") + model.model }),
      ...(model?.reasoningEffort && { reasoningEffort: model.reasoningEffort }),
    };
    if (plan) entry.router = { level: plan.trace.level, depth: plan.trace.depth, pattern: plan.pattern };
    (run.agents ??= []).push(agent);
    const work = async () => {
    try {
      // One teammate works on one ask at a time; a second ask to it waits its turn.
      // Tag nested Router pre-work workers with `parentAgentId: entry.id` so the Workers list rolls them
      // into this teammate's single row instead of showing duplicate rows (with the teammate stuck on "Starting").
      const prepared = plan && plan.pattern !== "single" ? await this.ws.router.preWork(chat, bot, run, task, plan, { body: content, attachments: task.attachments, parentAgentId: entry.id }).catch(() => "") : "";
      const reply = remote
        ? await remoteReply(this.ws, bot, chat, run, task, entry, content, pin)
        : await this.ws.locked(holder.sessionId, async () => {
            await this.ws.agentWork.acquire(task, "helper");
            try {
              if (task.stopped || task.ended || this.ws.closing) throw new Error("This turn has ended.");
              return await this.helperTurn(chat, bot, helper, run, task, entry, prompt + prepared, holder, agent, { selection, policy });
            } finally {
              this.ws.agentWork.release(task);
            }
          });
      entry.reply = this.ws.scrubOutput(reply).slice(0, REPLY_MAX);
      entry.status = "answered";
      return JSON.stringify({ teammate: helper.name, reply: entry.reply });
    } catch (error) {
      entry.status = task.stopped || task.ended ? "stopped" : "failed";
      entry.error = this.ws.scrubOutput(String(error.message)).slice(0, 600);
      throw new Error(helper.name + " couldn't answer: " + entry.error);
    } finally {
      entry.finished = Date.now();
      delete entry.intent;
      for (const step of entry.steps ?? []) if (step.status === "Running") step.status = "Interrupted";
      Object.assign(agent, { status: entry.status === "answered" ? "Done" : task.stopped ? "Stopped" : "Failed", finished: entry.finished, result: entry.reply, detail: entry.error });
      delete agent.stoppable;
      try { if (plan) this.ws.router?.settleDispatch(run, plan, entry.id); }
      finally { this.ws.childWork.finish(chat, entry.id, entry.reply ?? entry.error); }
    }
    };
    if (provenance || chat.hostDispatch) return work();
    // A wait that ends first (time limit or accepted steering) leaves the row for late delivery: the reply
    // can land before the parent's tool response is sent, and acknowledging then would drop it.
    let yielded = false;
    try {
      return await bounded(work(), this.ws.childWork.waitMs, () => {
        yielded = true;
        return pending();
      }, parent);
    } finally {
      if (!yielded && this.ws.active.get(chat.id) === parent && !parent.ended) this.ws.childWork.received(chat, entry.id);
    }
  }
  async listNodeFiles(chat, bot, run, task, rawArgs, invocation) {
    const { host, project, path: relPath = "" } = rawArgs;
    if (!run || task.stopped || this.ws.closing || !turnLive(this.ws, chat, task))
      throw new Error("This turn is no longer active");
    const hostId = typeof host === "string" ? host.trim() : "";
    requireRemoteTurn(this.ws, bot, chat, run, task, { hostId });
    const projectId = typeof project === "string" ? project.trim() : "";
    if (!hostId) throw new Error("Choose a node host ID from list_node_hosts.");
    if (!projectId) throw new Error("Choose a shared project ID from list_node_hosts.");
    if (relPath !== undefined && typeof relPath !== "string") throw new Error("Subfolder path must be text.");
    const discovered = await peerCapabilities(this.ws.teamworkPeers, hostId);
    requireRemoteTurn(this.ws, bot, chat, run, task, { hostId });
    if (discovered.unavailable || !discovered.online) {
      throw new Error(discovered.host.name + " is currently unavailable.");
    }
    const caps = discovered.capabilities;
    const ops = Array.isArray(caps?.operations) ? caps.operations : [];
    if (!ops.some((op) => op === LIST_FILES_OPERATION || op?.id === LIST_FILES_OPERATION)) {
      throw new Error(discovered.host.name + " does not offer file listing.");
    }
    const targetProject = (Array.isArray(caps?.projects) ? caps.projects : []).find((item) => item.id === projectId);
    if (!targetProject) {
      throw new Error("Choose a shared project ID on " + discovered.host.name + " from list_node_hosts.");
    }
    const asks = (run.teamwork ??= []);
    const folderLabel = targetProject.name + (relPath ? "/" + relPath : "");
    const entry = {
      id: randomUUID(),
      botId: "node:" + targetProject.id,
      fromBotId: bot.id,
      from: { kind: "bot", botId: bot.id, name: bot.name, chatId: chat.id, via: "remote" },
      remote: { hostId, hostName: discovered.host.name, botName: targetProject.name },
      message: "List files in " + folderLabel,
      status: "waiting",
      started: Date.now(),
    };
    bindRailStep(run, entry, { toolName: "list_node_files", toolCallId: invocation?.toolCallId, args: rawArgs });
    asks.push(entry);
    this.ws.notify();
    try {
      const result = await remoteJob(
        this.ws,
        bot,
        chat,
        run,
        task,
        entry,
        { operation: LIST_FILES_OPERATION, resourceId: targetProject.id, path: relPath || "" },
        discovered.pin,
      );
      entry.reply = `${result.entries?.length ?? 0} ${result.entries?.length === 1 ? "entry" : "entries"} in ${folderLabel}`.slice(0, REPLY_MAX);
      entry.status = "answered";
      return JSON.stringify({ host: discovered.host, ...result });
    } catch (error) {
      entry.status = task.stopped || task.ended ? "stopped" : "failed";
      entry.error = String(error.message).slice(0, 600);
      throw new Error(discovered.host.name + " couldn't list files: " + entry.error);
    } finally {
      entry.finished = Date.now();
      delete entry.intent;
      this.ws.notify();
    }
  }
  async runNodeOperation(chat, bot, run, task, operation, args = {}, invocation, toolName, pinned, signal) {
    const control = invocation?.[COMPUTER_CONTROL];
    if (operation.startsWith("computer.") || operation === "screen.input" || operation === "screen.capture") {
      if (this.ws.state?.settings?.realtimeComputerUse || (!control && usesComputerModel(this.ws.state?.settings)))
        throw new Error("Use node_computer_task for the configured computer model.");
      control?.check();
      if (control) {
        signal ??= control.signal;
        pinned ??= control.peer;
        if (!pinned?.pin || pinned.host.serverId !== args.host) throw new Error("The selected computer changed.");
      }
    }
    if (operation.startsWith("computer.") && !signal)
      return this.ws.computerUse.withControl(task.signal, gate =>
        this.runNodeOperation(chat, bot, run, task, operation, args, invocation, toolName, pinned, gate));
    signal?.throwIfAborted();
    if (!run || task.stopped || this.ws.closing || !turnLive(this.ws, chat, task))
      throw new Error("This turn is no longer active");
    const { host, ...rest } = args;
    const hostId = typeof host === "string" ? host.trim() : "";
    requireRemoteTurn(this.ws, bot, chat, run, task, { hostId });
    if (!hostId) throw new Error("Choose a node host ID from list_node_hosts.");
    const discovered = pinned ?? await peerCapabilities(this.ws.teamworkPeers, hostId);
    signal?.throwIfAborted();
    requireRemoteTurn(this.ws, bot, chat, run, task, { hostId });
    if (discovered.unavailable || !discovered.online) {
      throw new Error(discovered.host.name + " is currently unavailable.");
    }
    const caps = discovered.capabilities;
    const ops = Array.isArray(caps?.operations) ? caps.operations : [];
    if (!ops.some((op) => op === operation || op?.id === operation)) {
      throw new Error(`${discovered.host.name} does not advertise ${operation}.`);
    }
    const asks = (run.teamwork ??= []);
    const resourceId = typeof rest.project === "string" && rest.project.trim() ? rest.project.trim() : "";
    const label =
      operation === "system.run"
        ? (Array.isArray(rest.argv) ? rest.argv.join(" ") : String(rest.command ?? "")).slice(0, 80)
        : rest.path || rest.from || rest.title || operation;
    const entry = {
      id: randomUUID(),
      botId: "node:" + operation,
      fromBotId: bot.id,
      from: { kind: "bot", botId: bot.id, name: bot.name, chatId: chat.id, via: "remote" },
      remote: { hostId, hostName: discovered.host.name, botName: operation },
      message: `${operation}: ${label}`.slice(0, 200),
      status: "waiting",
      started: Date.now(),
    };
    bindRailStep(run, entry, { toolName, toolCallId: invocation?.toolCallId, args });
    asks.push(entry);
    this.ws.notify();
    try {
      const result = await remoteJob(
        this.ws,
        bot,
        chat,
        run,
        task,
        entry,
        { operation, resourceId, params: rest },
        discovered.pin,
        { signal, retryOffline: !control },
      );
      entry.reply = operation.startsWith("computer.") ? "Native operation completed." : JSON.stringify(result).slice(0, REPLY_MAX);
      entry.status = "answered";
      if (operation === "computer.step") return result;
      return JSON.stringify({ host: discovered.host, operation, ...result });
    } catch (error) {
      entry.status = task.stopped || task.ended ? "stopped" : "failed";
      entry.error = String(error.message).slice(0, 600);
      throw new Error(`${discovered.host.name} couldn't run ${operation}: ${entry.error}`);
    } finally {
      entry.finished = Date.now();
      delete entry.intent;
      this.ws.notify();
    }
  }
  /**
   * Where a teammate's session for an ask lives (see ASK_SESSIONS): `{ sessionId, record, fresh? }`.
   * `record` holds the session's state (established, per-harness sessions, its last messages). A task
   * scope is the task this turn works on or reviews; an Epic scope is that task's Epic (or the Epic itself).
   */
  sessionHolder(chat, run, helper, kind) {
    if (kind === "chat") return { sessionId: helperSessionId(chat, helper.id), record: ((chat.helpers ??= {})[helper.id] ??= { established: false }) };
    if (kind === "fresh") return { sessionId: helperSessionId(chat, helper.id) + "-fresh-" + randomUUID(), record: { established: false }, fresh: true };
    let item;
    if (kind === "project") {
      item = this.ws.projects.projectOf(chat);
      if (!item) throw new Error("This chat is in no project. Use session \"chat\" or \"fresh\".");
    } else {
      const taskId = run.taskId ?? run.taskReviewId;
      const work = taskId && this.ws.state.tasks?.find((t) => t.id === taskId);
      item = kind === "task" ? work : work && (work.kind === "epic" ? work : this.ws.tasks.ancestorEpic(work));
      if (!item) throw new Error(kind === "task" ? "This turn works on no task. Use session \"chat\" or \"fresh\"." : "This turn works on no task under an Epic. Use session \"task\", \"chat\" or \"fresh\".");
    }
    const sessionId = scopedSessionId(kind, item.id, helper.id);
    return { sessionId, record: ((this.ws.state.scopedHelpers ??= {})[sessionId] ??= { established: false }) };
  }
  /**
   * Drops the scoped sessions of a work item that is gone ({ kind, id }) or of a bot that is gone ({ botId }),
   * and deletes their provider history. Missing sessions are fine.
   */
  forgetScoped(match) {
    const gone = scopedSessionsOf(this.ws.state, match);
    if (!gone.length) return;
    const def = this.ws.providers.default.id;
    for (const [key] of gone) delete this.ws.state.scopedHelpers[key];
    this.ws.save();
    const sessions = gone.flatMap(([key, record]) => holderSessions(record, key, def));
    void Promise.allSettled(sessions.map(([id, provider]) => this.ws.providers.get(provider).deleteSession(id)));
  }
  /**
   * A model chosen for one ask (a name, with an effort) checked against the catalog, or `base` with `effort` set. A
   * model or effort the catalog doesn't offer fails here, so an ask never says it ran on something it didn't.
   */
  async dispatchModel(raw, effort, base) {
    const hasRaw = typeof raw === "string" && raw.trim().length > 0;
    if (!hasRaw && !base) return undefined;
    const catalog = await this.ws.models();
    let pickd;
    if (hasRaw) {
      const lower = raw.trim().toLowerCase();
      const live = catalog.filter((m) => m.available !== false && m.provider !== "botkins-router");
      const match = live.find((m) => (m.provider + "/" + m.id).toLowerCase() === lower) ?? live.find((m) => m.id.toLowerCase() === lower) ?? live.find((m) => m.name?.toLowerCase() === lower);
      if (!match) throw new Error("Unknown model \u201c" + raw.trim().slice(0, 80) + "\u201d for this ask.");
      pickd = { provider: match.provider, model: match.id, ...(match.source && { source: match.source }) };
    } else if (base) pickd = base.provider === "botkins-router" ? this.ws.router?.resolve(base) : base;
    if (!pickd?.model) return undefined;
    return validateSelection(catalog, { ...pickd, ...(effort && { reasoningEffort: effort }) });
  }
  /**
   * The session an ask runs in when it runs on a model other than the teammate's own: its own warm session for that
   * model, kept beside the teammate's usual one (`record.routes`), so a session never goes on under another model and
   * the next ask on the same model finds it warm. A one-shot ("fresh") stays a one-shot.
   */
  routedHolder(holder, helper, selection) {
    if (!holder || !selection?.model || holder.fresh) return holder;
    const own = helper.model?.provider === "botkins-router" ? this.ws.router?.resolve(helper.model) : helper.model ?? this.ws.state.settings.model;
    if (own && own.provider === selection.provider && own.model === selection.model && own.source === selection.source && (own.reasoningEffort ?? null) === (selection.reasoningEffort ?? null)) return holder;
    const slug = createHash("sha256").update([selection.provider ?? "", selection.model, selection.source ?? "", selection.reasoningEffort ?? ""].join("\0")).digest("hex").slice(0, 12);
    const sessionId = holder.sessionId + "-m-" + slug;
    const record = ((holder.record.routes ??= {})[slug] ??= { established: false, sessionId });
    return { sessionId, record };
  }
  /** One teammate's work on one ask, in the session `holder` names (sessionHolder). Returns its reply. */
  async helperTurn(chat, asker, helper, run, task, entry, prompt, holder = this.sessionHolder(chat, run, helper, "chat"), agent = null, { selection, policy } = {}) {
    const stopped = () => new Error("the reply was stopped");
    const over = () => task.stopped || task.ended;
    if (over()) throw stopped();
    entry.status = "working";
    this.ws.notify();
    const { record } = holder;
    // The teammate's view of the chat: the chat's id for approvals, its own session and instructions,
    // and the chat's project so it has that context. Writes reach the real records.
    const view = {
      id: chat.id,
      sessionId: holder.sessionId,
      botId: helper.id,
      title: chat.title,
      approval: chat.approval,
      ...(chat.channel && { channel: chat.channel }),
      messages: [],
      get helperMessages() { return record.messages; },
      projectId: chat.projectId,
      folder: chat.folder,
      helper: true,
      delegationRules: policy,
      ...(chat.hostDispatch && { hostDispatch: true, temporary: true }),
      // This ask's model (named, or the router's pick): on the view only, never on the bot.
      ...(selection && { model: selection }),
      createdBy: chat.createdBy,
      extraInstructions: this.helperNote(),
      get restartSession() { return record.restartSession; },
      set restartSession(value) { record.restartSession = value; },
      get sessionFolder() { return record.sessionFolder; },
      set sessionFolder(value) { record.sessionFolder = value; },
      get sessions() { return record.sessions; },
      set sessions(value) { record.sessions = value; },
      get forkContext() { return record.forkContext; },
      set forkContext(value) {
        if (value === undefined) delete record.forkContext;
        else record.forkContext = value;
      },
      get established() {
        return record.established;
      },
      set established(value) {
        record.established = value;
      },
      get sessionProvider() {
        return record.sessionProvider;
      },
      set sessionProvider(value) {
        record.sessionProvider = value;
      },
      get approvals() {
        return chat.approvals;
      },
      set approvals(value) {
        chat.approvals = value;
      },
    };
    let session, off, rootEventId;
    let failed = false;
    const recordExchange = (rawReply) => {
      const safePrompt = this.ws.scrubOutput(prompt);
      const safeText = this.ws.scrubOutput(rawReply);
      const replyTime = Date.now();
      // Record the teammate's exchange so switching harnesses hands off what this helper already discussed.
      // Tag each message with `askId` and keep a per-ask scrubbed copy on `entry.messages` so
      // childWorkDetail never mixes asks or reads another session scope's transcript.
      record.messages ??= [];
      const from = entry.from ?? { kind: "bot", botId: asker.id, name: asker.name, chatId: chat.id, via: "teamwork" };
      record.messages.push(
        { role: "user", text: safePrompt, time: entry.started, from, askId: entry.id },
        { role: "assistant", text: safeText, time: replyTime, askId: entry.id },
      );
      if (record.messages.length > 40) record.messages.splice(0, record.messages.length - 40);
      entry.messages = [
        { role: "user", text: safePrompt, time: entry.started },
        { role: "assistant", text: safeText, time: replyTime },
      ];
      const helperProviderId = session.providerId ?? record.sessionProvider;
      if (helperProviderId && record.sessions?.[helperProviderId]) {
        record.sessions[helperProviderId].through = record.messages.length;
      }
      this.ws.save();
      return safeText;
    };
    try {
      session = await this.ws.openSession(view, helper, run, task);
      (task.helpers ??= new Set()).add(session);
      if (over()) throw stopped();
      const liveModel = await session.currentModel?.().catch(() => null);
      if (agent && liveModel?.reasoningEffort && !agent.reasoningEffort) agent.reasoningEffort = liveModel.reasoningEffort;
      off = listenChild(task, session, (event) => {
        this.ws.artifactEvents.tool(chat, asker.id, run, event, entry);
        if (event.type === "user.message" && !event.agentId && rootEventId == null) rootEventId = event.id;
        this.ws.compacted(session, event);
        if (event.type === "assistant.intent" && !event.agentId) {
          entry.intent = this.ws.scrubOutput(String(event.data?.intent ?? "")).slice(0, 200);
          this.ws.notify();
        } else if (event.type === "assistant.usage") {
          // The teammate's tokens count toward the turn, without renaming the turn's model. On another provider than
          // the turn's, they are billed as that provider bills them (canvas.mjs).
          const provider = session.providerId ?? (selection ? this.ws.providers.for?.(selection)?.id : undefined);
          const own = provider && provider !== run.model?.provider ? { ...event, data: { ...event.data, workerProvider: provider } } : event;
          recordCanvas(run, null, null, { ...own, agentId: event.agentId ?? "teammate" });
        } else if ((event.type === "assistant.reasoning_delta" || event.type === "assistant.reasoning") && !event.agentId) {
          if (recordChildReasoning(entry, event, { scrubText: (text) => this.ws.scrubOutput(text) })) this.ws.notify();
        } else recordActivity(entry, event, this.ws.notify, { scrubText: (text) => this.ws.scrubOutput(text) });
      });
      if (run.inbox) this.ws.inbox.validate(run, task);
      const { text } = await session.send({ prompt });
      if (run.inbox) this.ws.inbox.validate(run, task);
      if (over()) throw stopped();
      if (!text) throw new Error("no reply came back");
      return recordExchange(text);
    } catch (error) {
      if (error?.code === "BOTKINS_SESSION_LOST") {
        let recovered;
        try {
          recovered = await session?.completedReply?.(rootEventId);
        } catch {
          // A disconnected journal cannot be recovered here; preserve the original error.
        }
        if (typeof recovered === "string" && recovered.trim()) {
          if (over()) throw stopped();
          if (run.inbox) this.ws.inbox.validate(run, task);
          return recordExchange(recovered.trim());
        }
      }
      failed = true;
      if (session) await session.abort().catch(() => {});
      throw error;
    } finally {
      off?.();
      if (session) {
        task.helpers.delete(session);
        // A one-shot leaves nothing behind; a failed ask drops a session that may be broken.
        await session.close({ discard: !!view.temporary || holder.fresh || (failed && !task.stopped && !task.ended) });
        if (chat.hostDispatch && session.promptKey) this.ws.sessionPrompts.delete(session.promptKey);
      }
    }
  }
}
