// More of a bot, and templates: the control socket's calls for the command line (desktop/terminal/control.mjs adds them).
// A call is `"<area>.<verb>"([...args], context)`. `handlers` are the app's own calls; each
// checks what it is given, and these wrap them with a lookup by name.
//
// What is here:
//  - a bot's copy, order, primary place, flags (pinned, hidden, teamwork, section) and memory,
//  - the sections that group the bots,
//  - the agents that a model provider already has, which can become bots,
//  - bot templates: save, list, rename, remove, and the text of a template file in and out,
//  - a whole bot as a portable agent file, out (`bots.export`) and in as a new bot (`bots.importFile`).
//
// A bot's memory, an agent's instructions and a template's text are words that steer a bot. They
// come out and go in as they are (the command line shows them before a change that brings in
// words from elsewhere). No call here answers a secret: none of these things holds one.
import { isDeepStrictEqual } from "node:util";
import { templateForReader } from "../link/template-bundle.mjs";
import { parseTemplateFile } from "../../desktop/templates.mjs";
import { exportAgent, importAgent, previewAgent, previewView } from "../bot-export.mjs";
import { defaultBotProactive } from "../proactive-settings.mjs";
import { personName } from "../team-turn.mjs";
import { ControlError } from "./socket.mjs";

const text = (value, max, what) => {
  if (typeof value !== "string" || !value.trim() || value.length > max) throw new ControlError("Give " + what + ".", "BAD_ARGUMENT");
  return value.trim();
};
/**
 * One of a list by its id, by its exact name (capitals do not matter), or by the start of a name
 * that only one has. `names(entry)` are the words that name an entry. A name that two have is refused, and the sentence says which.
 * With `exact`, the start of a name is not enough: a removal never takes a thing that was not named in full.
 */
function pick(list, ref, what, see, names = (entry) => [entry.name], exact = false) {
  const wanted = text(ref, 300, "a " + what + "'s name or id");
  const id = (entry) => entry.id ?? entry.key;
  const byId = list.find((entry) => id(entry) === wanted);
  if (byId) return byId;
  const lower = wanted.toLowerCase();
  const whole = list.filter((entry) => names(entry).some((name) => String(name ?? "").toLowerCase() === lower));
  const found = whole.length || exact ? whole : list.filter((entry) => names(entry).some((name) => String(name ?? "").toLowerCase().startsWith(lower)));
  if (found.length > 1) throw new ControlError("More than one " + what + " matches " + wanted + ": " + found.map((entry) => names(entry)[0]).join(", ") + ". Use its id" + (see ? " (see `" + see + "`)" : "") + ".", "AMBIGUOUS");
  if (!found.length) throw new ControlError("There is no " + what + " called " + wanted + "." + (see ? " See `" + see + "`." : ""), "NOT_FOUND");
  return found[0];
}

/**
 * @param workspace  The app's workspace.
 * @param handlers   `runtime.handlers`.
 * @param bot        (ref) → a bot, by id or by a name only one bot has (desktop/terminal/control.mjs).
 */
export function botsApi({ workspace, handlers, bot }) {
  const state = () => workspace.state;
  const sections = () => state().sections ?? [];
  const section = (ref, exact) => pick(sections(), ref, "section", "botkins bots sections list", undefined, exact);
  const templates = () => workspace.templates.all;
  const template = (ref, exact) => pick(templates(), ref, "template", "botkins templates list", undefined, exact);
  const time = (value) => (value ? new Date(value).toISOString() : null);

  /** A person's name for the command line: "owner", or a team member's name. */
  const personLabel = (person) => (person === "owner" ? "owner" : personName(workspace.teamOf(), person) || person);
  /** A person by "owner", a member's id, or a member's name (capitals do not matter). */
  const person = (ref) => {
    const wanted = text(ref, 200, "a person: owner, or a team member's name or id");
    if (["owner", "me"].includes(wanted.toLowerCase())) return "owner";
    const members = workspace.teamOf()?.members ?? [];
    const found = members.find((member) => member.id === wanted) ?? members.filter((member) => String(member.name ?? "").toLowerCase() === wanted.toLowerCase());
    if (Array.isArray(found) && found.length > 1) throw new ControlError("Two team members are named " + wanted + ". Use the member's id (see `botkins team members`).", "AMBIGUOUS");
    const one = Array.isArray(found) ? found[0] : found;
    if (!one) throw new ControlError("No team member is named " + wanted + ". Say owner, or a member's name or id.", "NOT_FOUND");
    return one.id;
  };
  /**
   * A bot's Proactive agent as the command line shows it: its settings (the usual ones when it has none), who it looks
   * out for, and what the owner's own check did. `running` is the owner's check; each person has their own.
   */
  const proactiveView = (entry) => {
    const { activity: _others, people, ...view } = { ...defaultBotProactive, ...workspace.proactive.view(entry.id) };
    return {
      id: entry.id,
      name: entry.name,
      computerOn: workspace.proactive.master,
      running: workspace.proactive.active(entry.id, "owner"),
      ...view,
      people: Object.entries(people).map(([id, own]) => ({ id, name: personLabel(id), on: own.on, notify: own.notify, running: workspace.proactive.active(entry.id, id) })),
      // What the owner was told lately and may still act on (`bots alert`).
      alerts: workspace.proactive.alerts(entry.id, "owner"),
    };
  };

  /** What a bot has of its place in the list: where it stands, and its flags. */
  const placeView = (entry) => {
    const own = sections().find((item) => item.id === entry.sectionId);
    return {
      id: entry.id,
      name: entry.name,
      role: entry.role,
      primary: state().bots[0]?.id === entry.id,
      pinned: entry.pinned === true,
      hidden: entry.hidden === true,
      // Bots may ask each other for help; a bot with this off is left out of that.
      teamwork: entry.teamwork !== false,
      section: own ? { id: own.id, name: own.name } : null,
    };
  };
  const sectionView = (entry) => ({ id: entry.id, name: entry.name, bots: state().bots.filter((item) => item.sectionId === entry.id).map((item) => ({ id: item.id, name: item.name })) });
  /** A template without its text: what a list shows. */
  const templateView = (entry) => ({
    id: entry.id,
    name: entry.name,
    role: entry.role,
    ...(entry.summary && { summary: entry.summary }),
    source: entry.source,
    ...(entry.from && { from: entry.from }),
    characters: entry.instructions.length,
    createdAt: time(entry.createdAt),
  });
  /** A template whole: its instructions too. */
  const templateWhole = (entry) => ({ ...templateView(entry), instructions: entry.instructions, ...(entry.bundle && { bundle: entry.bundle }), ...(entry.look && { look: true }) });

  /** The agents a provider has, as the app offers them (desktop/agents.mjs `importable`). */
  const agentView = (entry) => ({
    key: entry.key,
    name: entry.name,
    agent: entry.agent,
    role: entry.role,
    provider: entry.provider,
    providerName: entry.providerName,
    ...(entry.summary && { summary: entry.summary }),
    ...(entry.modelName && { model: entry.modelName }),
    ...(entry.missingModel && { missingModel: entry.missingModel }),
    ...(entry.file && { file: entry.file }),
    ownTools: entry.ownTools === true,
    added: entry.added === true,
    ...(entry.problem && { problem: entry.problem }),
    instructions: entry.instructions,
  });
  const agents = async () => (await handlers.importableAgents()).map(agentView);
  const agentsNamed = async (refs) => {
    if (!Array.isArray(refs) || !refs.length || refs.length > 100) throw new ControlError("Name at least one agent.", "BAD_ARGUMENT");
    const offered = await agents();
    if (!offered.length) throw new ControlError("No provider has an agent to bring in. See `botkins bots import`.", "NOT_FOUND");
    const chosen = [];
    for (const ref of refs) {
      const found = pick(offered, ref, "agent", "botkins bots import", (entry) => [entry.name, entry.agent, entry.key]);
      if (!chosen.includes(found)) chosen.push(found);
    }
    return chosen;
  };

  return {
    // ── A bot's place and flags ──
    /** Makes a copy of a bot. The answer is the copy. */
    async "bots.duplicate"([ref]) {
      const found = bot(ref);
      const id = await handlers.duplicateBot(found.id);
      return { ...placeView(bot(id)), from: { id: found.id, name: found.name } };
    },
    /**
     * Puts the named bots first, in the order given. The other bots follow in the order they have
     * now. The first bot is the primary bot. The answer is every bot, in the new order.
     */
    async "bots.order"([refs]) {
      if (!Array.isArray(refs) || !refs.length) throw new ControlError("Name at least one bot.", "BAD_ARGUMENT");
      const named = refs.map((ref) => bot(ref));
      const twice = named.find((entry, index) => named.indexOf(entry) !== index);
      if (twice) throw new ControlError(twice.name + " is named twice.", "BAD_ARGUMENT");
      const ids = [...named, ...state().bots.filter((entry) => !named.includes(entry))].map((entry) => entry.id);
      await handlers.reorderBots(ids);
      return state().bots.map(placeView);
    },
    /** Reconnects a bot's tools: each of its chats starts its harness afresh at its next turn. */
    async "bots.reloadTools"([ref]) {
      const found = bot(ref);
      await handlers.reloadBotTools(found.id);
      return placeView(found);
    },
    /** Makes a bot the primary bot: the first one, which is never hidden. */
    async "bots.primary"([ref]) {
      const found = bot(ref);
      await handlers.makePrimary(found.id);
      return placeView(bot(found.id));
    },
    /** A bot's flags and section. */
    "bots.flags": ([ref]) => placeView(bot(ref)),
    /**
     * Changes a bot's flags: { pinned?, hidden?, teamwork? } as true or false, and
     * `section` as a section's name or id, or null for none. Only what is given changes.
     */
    async "bots.flags.set"([ref, patch]) {
      const found = bot(ref);
      if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw new ControlError("Give what to change.", "BAD_ARGUMENT");
      const next = {};
      for (const key of ["pinned", "hidden", "teamwork"]) {
        if (patch[key] === undefined) continue;
        if (typeof patch[key] !== "boolean") throw new ControlError(key + " is true or false.", "BAD_ARGUMENT");
        next[key] = patch[key];
      }
      if (patch.section !== undefined) next.sectionId = patch.section === null ? null : section(patch.section).id;
      if (!Object.keys(next).length) throw new ControlError("Give what to change.", "BAD_ARGUMENT");
      await handlers.setBotFlags(found.id, next);
      return placeView(bot(found.id));
    },

    // ── A bot's Proactive agent (experimental) ──
    /** A bot's Proactive agent: its settings, and whether it runs now (the computer's switch is `preferences`' `proactive.enabled`). */
    "bots.proactive": ([ref]) => proactiveView(bot(ref)),
    /**
     * Changes a bot's Proactive agent: { enabled?, setUp?, every?, sweepHours?, activeHours?, maxPerDay?, deliver?, watch?, instructions?,
     * people? }, or null to forget its settings and routines. `people` is `{ [person]: { on?, notify? } | null }`, each person
     * by "owner" or a team member's name or id; null takes a person out. Turning it on, or marking its setup as finished
     * (`setUp`), needs `{ agreed: true }` as the third argument: the caller showed the person that the bot then wakes with
     * nobody watching, reads what its tools reach and messages them, and got a yes.
     */
    async "bots.proactive.set"([ref, patch, options]) {
      const found = bot(ref);
      if (patch !== null && (!patch || typeof patch !== "object" || Array.isArray(patch))) throw new ControlError("Give what to change, or null to forget the settings.", "BAD_ARGUMENT");
      const held = workspace.proactive.config(found.id);
      if (((patch?.enabled === true && held?.enabled !== true) || (patch?.setUp === true && held?.setUp !== true)) && options?.agreed !== true)
        throw new ControlError("Turning on a bot's Proactive agent lets it wake on its own, read what its tools reach (such as your inbox and calendar) and message you, with nobody watching. Each wake uses the model. Show that to the person, and give `{ \"agreed\": true }` after the settings (on the command line, `--yes`).", "NEEDS_YES");
      let next = patch;
      if (patch?.people !== undefined) {
        if (!patch.people || typeof patch.people !== "object" || Array.isArray(patch.people)) throw new ControlError("Give the people as { person: { on, notify } }, or null to take a person out.", "BAD_ARGUMENT");
        next = { ...patch, people: Object.fromEntries(Object.entries(patch.people).map(([who, own]) => [person(who), own])) };
      }
      await handlers.setBotProactive(found.id, next);
      return proactiveView(bot(found.id));
    },
    /**
     * What the owner does with an alert a bot sent them: "take" or "alternative" starts a normal turn in a new private chat with what the bot
     * offered (it answers that chat's id; tools still ask for approval), "later" holds the evidence back across their bots
     * for a day. The alert is named by its run id (`bots.proactive` lists them).
     */
    async "bots.proactive.act"([ref, runId, action]) {
      const found = bot(ref);
      const answer = await handlers.proactiveAct(found.id, text(runId, 200, "the alert's id (see `botkins bots alert <bot>`)"), action);
      return { id: found.id, name: found.name, alert: runId, action, ...answer };
    },

    // ── A bot's memory ──
    /** What a bot remembers: the text of its memory file. */
    async "bots.memory"([ref]) {
      const found = bot(ref);
      const memory = await handlers.botMemory(found.id);
      return { id: found.id, name: found.name, characters: memory.length, text: memory };
    },
    /** Replaces a bot's memory with the text given. An empty text clears it. */
    async "bots.memory.set"([ref, memory]) {
      const found = bot(ref);
      if (typeof memory !== "string") throw new ControlError("Give the memory as text.", "BAD_ARGUMENT");
      await handlers.setBotMemory(found.id, memory);
      return { id: found.id, name: found.name, characters: (await handlers.botMemory(found.id)).length };
    },
    /** Lists tiered memory history (bank + daily log + recent forgotten entries) for a bot. */
    async "bots.memory.history"([ref, options]) {
      const found = bot(ref);
      const history = await handlers.botMemoryHistory(found.id, options && typeof options === "object" ? options : {});
      return { id: found.id, name: found.name, ...history };
    },
    /** Searches a bot's tiered memory (bank and daily logs). */
    async "bots.memory.search"([ref, options]) {
      const found = bot(ref);
      const res = await handlers.botMemorySearch(found.id, options && typeof options === "object" ? options : {});
      return { id: found.id, name: found.name, ...res };
    },
    /** Explains provenance and supersede history for a memory entry or query. */
    async "bots.memory.explain"([ref, options]) {
      const found = bot(ref);
      const res = await handlers.botMemoryExplain(found.id, options && typeof options === "object" ? options : {});
      return { id: found.id, name: found.name, ...res };
    },
    /** Marks a bank memory entry as forgotten (30-day undo tombstone) and removes it from MEMORY.md. */
    async "bots.memory.forget"([ref, entryId]) {
      const found = bot(ref);
      const cleanId = text(entryId, 160, "the memory entry id");
      const res = await handlers.botMemoryForget(found.id, cleanId);
      return { id: found.id, name: found.name, ...res };
    },
    /** Restores a forgotten bank memory entry within its 30-day undo window. */
    async "bots.memory.undoForget"([ref, entryId]) {
      const found = bot(ref);
      const cleanId = text(entryId, 160, "the memory entry id");
      const res = await handlers.botMemoryUndoForget(found.id, cleanId);
      return { id: found.id, name: found.name, entryId: cleanId, ...res };
    },
    /** Sets a bot's continuity memory sharing override ("on", "off", or null for host default). */
    async "bots.memory.share"([ref, share]) {
      const found = bot(ref);
      const normalized = share == null || share === "" || share === "default" ? null : share;
      if (normalized !== null && normalized !== "on" && normalized !== "off") {
        throw new ControlError("Choose on, off, or default.", "BAD_ARGUMENT");
      }
      const res = await handlers.setBotContinuityShare(found.id, normalized);
      return { id: found.id, name: found.name, continuityShare: res?.continuityShare ?? normalized };
    },
    /** Checks which read-only mail and calendar connectors are enabled and allowed for memory import. */
    async "bots.memory.import.connectors"([ref]) {
      const found = bot(ref);
      const res = await handlers.botMemoryImportConnectors(found.id);
      return { id: found.id, name: found.name, ...res };
    },
    /**
     * Read-only preview of a pasted summary or local export ZIP over the control socket.
     * Connector scans and review confirmation require an authenticated owner at the desktop or phone app
     * because the local control socket is shared with bot shells (`BOTKINS_SOCKET`).
     */
    async "bots.memory.import.parse"([ref, input]) {
      const found = bot(ref);
      if (!input || typeof input !== "object" || Array.isArray(input)) {
        throw new ControlError("Give an import source to parse.", "BAD_ARGUMENT");
      }
      const mode = String(input.mode ?? "").trim().toLowerCase();
      if (mode === "connectors") {
        throw new ControlError(
          "The 30-day mail and calendar scan requires direct owner consent in the Botkins desktop or phone app.",
          "OWNER_APP_REQUIRED",
        );
      }
      if (mode !== "summary" && mode !== "zip") {
        throw new ControlError("Choose summary or zip preview mode.", "BAD_ARGUMENT");
      }
      const res = await handlers.botMemoryImportParse(found.id, input);
      return { id: found.id, name: found.name, ...res };
    },
    /** Polls status/result of an operation-bound memory import preview. */
    async "bots.memory.import.status"([ref, operationId]) {
      const found = bot(ref);
      const cleanOp = text(operationId, 160, "the operation id");
      const res = await handlers.botMemoryImportStatus(found.id, cleanOp);
      return { id: found.id, name: found.name, ...res };
    },
    /** Cancels an active memory import preview or staged upload and cleans up artifacts. */
    async "bots.memory.import.cancel"([ref, targetId]) {
      const found = bot(ref);
      const cleanId = text(targetId, 160, "the import or upload id");
      const res = await handlers.botMemoryImportCancel(found.id, cleanId);
      return { id: found.id, name: found.name, targetId: cleanId, ...res };
    },

    // ── A bot's profile files (desktop/bot-profile-files.mjs) ──
    /** A bot's profile files: each one's name, what it is for and its text. */
    async "bots.profile"([ref]) {
      const found = bot(ref);
      return { id: found.id, name: found.name, ...(await handlers.botProfile(found.id)) };
    },
    /** Saves one profile file over the text it had when it was read (`previous`), so an edit made meanwhile is never lost. */
    async "bots.profile.set"([ref, file, previous, text]) {
      const found = bot(ref);
      if (typeof file !== "string" || typeof previous !== "string" || typeof text !== "string") throw new ControlError("Give the file's name, the text it had and its new text.", "BAD_ARGUMENT");
      const saved = await handlers.setBotProfile(found.id, file, previous, text);
      return { id: found.id, name: found.name, file: saved.file, characters: saved.text.length };
    },

    // ── A bot's proactive run traces (desktop/proactive-traces.mjs) ──
    async "bots.traces"([ref, query]) {
      const found = bot(ref);
      return { id: found.id, name: found.name, traces: await handlers.proactiveTraces(found.id, query ?? {}) };
    },
    async "bots.trace"([ref, runId]) {
      const found = bot(ref);
      if (typeof runId !== "string" || !runId.trim()) throw new ControlError("Give the proactive run id.", "BAD_ARGUMENT");
      return handlers.proactiveTrace(found.id, runId.trim());
    },

    // ── A bot's compiled voice context digest (desktop/voice-context.mjs) ──
    /** A bot's compiled voice context digest: body, timestamp, size, freshness and source list. */
    async "bots.voiceContext"([ref]) {
      const found = bot(ref);
      return { id: found.id, name: found.name, ...(await handlers.botVoiceContext(found.id)) };
    },
    /** Rebuilds a bot's compiled voice context digest right away. */
    async "bots.voiceContext.rebuild"([ref]) {
      const found = bot(ref);
      return { id: found.id, name: found.name, ...(await handlers.rebuildBotVoiceContext(found.id)) };
    },

    // ── A bot's self-improvement (desktop/hill-climber.mjs) ──
    /** What a bot learned: its switch, the patterns waiting, its changes being watched with their verdicts, and the latest decided. */
    async "bots.learning"([ref]) {
      return handlers.botLearning(bot(ref).id);
    },
    /** Changes a bot's self-improvement: { on?, report?, reset? }. `reset` forgets its signals, changes and counts (the command line asks first). */
    async "bots.learning.set"([ref, patch]) {
      const found = bot(ref);
      if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw new ControlError("Give what to change: on, report or reset.", "BAD_ARGUMENT");
      return handlers.setBotLearning(found.id, patch);
    },
    // ── The computer's learning policy (desktop/learning-policy.mjs, "learning-policy-v1") ──
    /** Whether agents learn as you go, whether learning updates show, each agent's switch and recent receipts. */
    async "learning.status"() {
      return handlers.learningPolicy();
    },
    /** One change: { learn?, showUpdates?, agent? } with a request id, so a retried command never applies twice. */
    async "learning.set"([change]) {
      if (!change || typeof change !== "object" || Array.isArray(change)) throw new ControlError("Give what to change: learn, showUpdates or agent.", "BAD_ARGUMENT");
      return handlers.setLearningPolicy(change);
    },
    /** Background upkeep status and recent runs for a bot (or all bots on this host when ref is omitted). */
    async "bots.upkeep"([ref, limit]) {
      const found = ref ? bot(ref) : null;
      return handlers.upkeepRuns(found?.id ?? null, limit);
    },
    /** Undo a promoted background upkeep run by its promoteId. */
    async "bots.upkeep.undo"([promoteId]) {
      if (typeof promoteId !== "string" || !promoteId.trim()) throw new ControlError("Give the promoteId of the run to undo.", "BAD_ARGUMENT");
      return handlers.upkeepUndo(promoteId.trim());
    },
    /** Stop a currently running background upkeep pass for a bot (or all running passes when ref is omitted). */
    async "bots.upkeep.stop"([ref]) {
      const found = ref ? bot(ref) : null;
      const result = handlers.upkeepStop(found?.id ?? null);
      return found ? { ...result, id: found.id, name: found.name } : result;
    },

    // ── The sections that group the bots ──
    "bots.sections": () => sections().map(sectionView),
    /** One section. With `{ exact: true }` a name is taken only in full (the command line asks before a removal with this). */
    "bots.sections.get": ([ref, options]) => sectionView(section(ref, options?.exact === true)),
    async "bots.sections.add"([name]) {
      const id = await handlers.addSection(name);
      return sectionView(section(id));
    },
    async "bots.sections.rename"([ref, name]) {
      const found = section(ref);
      await handlers.renameSection(found.id, name);
      return sectionView(section(found.id));
    },
    /** Moves one section to a place (1 is the top); the others keep their order around it. */
    async "bots.sections.move"([ref, place]) {
      const found = section(ref);
      const at = Number(place);
      const list = sections().filter((item) => item.id !== found.id);
      if (!Number.isInteger(at) || at < 1 || at > list.length + 1) throw new ControlError("Give a place from 1 to " + (list.length + 1) + ".", "BAD_ARGUMENT");
      list.splice(at - 1, 0, found);
      await handlers.orderSections(list.map((item) => item.id));
      return sections().map(sectionView);
    },
    /** Removes a section. Its bots stay and are in no section. */
    async "bots.sections.remove"([ref]) {
      const found = section(ref, true);
      const view = sectionView(found);
      await handlers.deleteSection(found.id);
      return { removed: found.id, name: found.name, bots: view.bots };
    },

    // ── The agents that a model provider already has ──
    /** The agents of the providers that are on, with their instructions, and whether each is a bot already. */
    "bots.importable": () => agents(),
    /** What bringing in the named agents would add: each agent as it is, before anything is made. */
    "bots.import.preview": async ([refs]) => (await agentsNamed(refs)).map((entry) => ({ ...entry, willAdd: !entry.added && !entry.problem })),
    /** Makes a bot of each named agent. An agent that is a bot already is left out. */
    async "bots.import"([refs]) {
      const chosen = await agentsNamed(refs);
      const ids = await handlers.importAgents(chosen.map((entry) => entry.key));
      return {
        added: ids.map((id) => ({ id, name: bot(id).name })),
        skipped: chosen.filter((entry) => entry.added).map((entry) => entry.name),
      };
    },

    // ── A bot as a portable agent file (desktop/bot-export.mjs) ──
    /**
     * A bot as the text of an agent file: { name, file, text, warnings }. Options: { memory, routines, scripts,
     * userProfile, format }. Nothing from the vault, no connection id and no path of this computer is in it.
     */
    "bots.export": ([ref, options = {}]) => {
      const found = bot(ref);
      if (!options || typeof options !== "object" || Array.isArray(options)) throw new ControlError("Give the export's options as an object.", "BAD_ARGUMENT");
      try {
        return exportAgent(workspace, found.id, {
          memory: options.memory === true,
          routines: options.routines === true,
          scripts: options.scripts === true,
          userProfile: options.userProfile !== false,
          ...(options.format !== undefined && { format: options.format }),
        });
      } catch (error) {
        throw new ControlError(error.message, "BAD_ARGUMENT");
      }
    },
    /** What an agent file would make, before anything is made: { name?, text } and an optional bot name. */
    "bots.importFile.preview": ([file, name]) => {
      const text = agentText(file);
      try {
        return previewView(previewAgent(workspace, text, { name: name ?? undefined }));
      } catch (error) {
        throw new ControlError(error.message, "BAD_ARGUMENT");
      }
    },
    /**
     * Makes a new bot from an agent file: { name?, text }. Never changes a bot that exists; a taken name
     * gets a number. Routines come in paused. A file with routine scripts needs `{ agreed: true }` as the
     * third argument: the caller showed the person each script, which runs on this computer, and got a yes.
     */
    async "bots.importFile"([file, name, mark]) {
      const text = agentText(file);
      try {
        const made = await importAgent(workspace, text, { name: name ?? undefined, scripts: mark?.agreed === true });
        return { ...placeView(bot(made.id)), renamed: made.renamed, report: made.report };
      } catch (error) {
        throw new ControlError(error.message, /scripts/.test(error.message) ? "NEEDS_YES" : "BAD_ARGUMENT");
      }
    },

    // ── Templates ──
    "templates.list": () => templates().map(templateView),
    "templates.get": ([ref, options]) => templateWhole(template(ref, options?.exact === true)),
    /** Saves a bot's setup as a template, under its own name or the one given. */
    async "templates.save"([ref, name]) {
      const found = bot(ref);
      if (name !== undefined && name !== null) text(name, 48, "the template a name");
      const id = await handlers.saveTemplate(found.id, name ?? undefined);
      return templateWhole(template(id));
    },
    async "templates.rename"([ref, name]) {
      const found = template(ref);
      await handlers.renameTemplate(found.id, name);
      return templateView(template(found.id));
    },
    async "templates.remove"([ref]) {
      const found = template(ref, true);
      await handlers.deleteTemplate(found.id);
      return { removed: found.id, name: found.name };
    },
    /**
     * The text of a template's file, from a template ({ template }) or from a bot ({ bot }), with
     * the name to save it under: { name, text }. The app keeps a copy among the bot's files, as it does for a phone's export.
     */
    async "templates.export"([target]) {
      if (!target || typeof target !== "object" || (target.template === undefined) === (target.bot === undefined)) throw new ControlError("Give a template or a bot, one of them.", "BAD_ARGUMENT");
      const file = await handlers.exportTemplateText(target.template !== undefined ? { templateId: template(target.template).id } : { botId: bot(target.bot).id });
      return { name: file.name, text: file.text };
    },
    /** What a template file holds, before anything is saved: the fields as the app would keep them. */
    "templates.import.preview": ([file]) => {
      const { name, fields } = importFile(file);
      const { look, ...plain } = fields;
      return { ...plain, ...(name && { from: name }), look: look !== undefined, exists: templates().some((entry) => entry.name.toLowerCase() === fields.name.toLowerCase()) };
    },
    // ── Agent templates in the marketplaces ("agent-templates-v1") ──
    /** The templates the marketplaces offer: { agents, categories }, as Marketplace › Agents shows them. */
    "templates.browse": ([query]) => handlers["agents.browse"](query ?? {}),
    /** One marketplace template with its instructions (its id is name@marketplace). */
    "templates.market": ([id, version]) => handlers["agents.template"](id, version),
    /** Create from the template the person reviewed. Older clients can use any plain marketplace template. */
    async "templates.use"([id, name, review]) {
      const found = review?.saved === true ? workspace.templates.get(id) : await handlers["agents.template"](id, review?.version);
      templateForReader(found, review?.version);
      if (review?.version === 2 && !isDeepStrictEqual(review.template, review.saved ? templateWhole(found) : found)) {
        throw new ControlError("This template changed. Review it again before creating the bot.", "BAD_ARGUMENT");
      }
      if (name !== undefined && name !== null) text(name, 48, "the bot a name");
      const botId = await handlers.addBot({ name: name ?? found.name, role: found.role, instructions: found.instructions, ...(found.summary && { summary: found.summary }), ...(found.look && { look: found.look }), ...(found.bundle && { bundle: found.bundle }) });
      const made = bot(botId);
      return { id: made.id, name: made.name, role: made.role, template: found.id };
    },
    /** Saves the template of a file that someone shared: { name?, text }. It makes no bot. */
    async "templates.import"([file]) {
      importFile(file);
      const id = await handlers.importTemplateText({ ...(file.name && { name: file.name }), text: file.text });
      return templateWhole(template(id));
    },
  };
}

/** An agent file's text, as the command line sends it: { name?, text }. */
function agentText(file) {
  if (!file || typeof file !== "object" || typeof file.text !== "string") throw new ControlError("Give the file's text.", "BAD_ARGUMENT");
  return file.text;
}

/** A file as the command line sends it: { name?, text }. Its text is read as the app reads a template file. */
function importFile(file) {
  if (!file || typeof file !== "object" || typeof file.text !== "string") throw new ControlError("Give the file's text.", "BAD_ARGUMENT");
  const name = typeof file.name === "string" && file.name.trim() ? file.name.trim().split(/[\\/]/).pop().slice(0, 120) : undefined;
  return { name, fields: parseTemplateFile(file.text) };
}
