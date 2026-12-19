// Standalone hooks: the control socket's calls for `botkins hooks` (desktop/terminal/control.mjs adds them).
// The app's own calls (`hooks.*`, desktop/hooks.mjs hookHandlers) take a hook's id and bots' ids. These
// take a hook by its id or name and bots by their names, and keep one rule that the socket cannot
// show by itself: a hook runs a shell command on this computer, so a call that saves a command, makes
// one run for more bots, switches one on or runs it now needs `{ agreed: true }` as its last argument.
// The command line gives it only after it showed the whole command and got a yes.
import { normalizeHook } from "../hooks.mjs";
import { needsYesToLose } from "./control-tools.mjs";
import { ControlError } from "./socket.mjs";

const plain = (value) => !!value && typeof value === "object" && !Array.isArray(value);
/** The app's own rules throw plain errors. A caller gets their sentence, as a refusal of what it gave. */
const checked = async (work) => {
  try {
    return await work();
  } catch (error) {
    if (error instanceof ControlError) throw error;
    throw new ControlError(String(error?.message ?? error), "BAD_ARGUMENT");
  }
};
const needAgreed = (options, what) => {
  if (options?.agreed !== true) throw new ControlError(what + " runs a shell command on this computer, as the user that runs Botkins. Show the person the whole command and give `{ \"agreed\": true }` as the last argument (on the command line, `--yes`).", "NEEDS_YES");
};
const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
/** Does `after` run for a bot that `before` did not? */
const wider = (before, after) => before !== "all" && (after === "all" || after.some((id) => !before.includes(id)));

export function hooksApi({ workspace, handlers, bot }) {
  const botNames = (bots) => (bots === "all" ? "all" : (Array.isArray(bots) ? bots : []).flatMap((id) => workspace.state.bots.find((entry) => entry.id === id)?.name ?? []));
  const view = (row) => ({ ...row, botNames: botNames(row.bots) });
  const all = () => handlers["hooks.list"]().hooks;
  /** A hook by its id, or by its name when exactly one has it. */
  const hook = (ref) => {
    if (typeof ref !== "string" || !ref.trim()) throw new ControlError("Give a hook's id or name.", "BAD_ARGUMENT");
    const wanted = ref.trim();
    const list = all();
    const found = list.find((entry) => entry.id === wanted) ?? (() => {
      const named = list.filter((entry) => String(entry.name).toLowerCase() === wanted.toLowerCase());
      if (named.length > 1) throw new ControlError("More than one hook is called " + wanted + ". Use its id (see `botkins hooks list`).", "AMBIGUOUS");
      return named[0];
    })();
    if (!found) throw new ControlError("No hook is called " + wanted + ". See `botkins hooks list`.", "NOT_FOUND");
    return found;
  };
  /** "all", or bots by their names or ids, as the app's own calls take them: ids. */
  const botIds = (bots) => {
    if (bots === "all") return "all";
    if (!Array.isArray(bots) || !bots.length) throw new ControlError("Give `all`, or the bots.", "BAD_ARGUMENT");
    return [...new Set(bots.map((ref) => bot(ref).id))];
  };
  /** What a caller gave, with its bots as ids. */
  const input = (data) => {
    const { bots, ...rest } = plain(data) ? data : {};
    return { ...rest, ...(bots !== undefined && { bots: botIds(bots) }) };
  };
  const kept = (row) => ({ name: row.name, description: row.description, event: row.event, command: row.command, conditions: row.conditions, bots: row.bots, timeoutSec: row.timeoutSec });
  /** A hook as it will be after `data` (a new one when `before` is null), what changes, and whether it needs a yes. */
  const review = async (before, data) => {
    const given = input(data);
    const { enabled, ...fields } = given;
    const after = await checked(() => normalizeHook(fields, before ? kept(before) : {}));
    const on = typeof enabled === "boolean" ? enabled : (before?.enabled ?? true);
    if (!before) return { ...after, enabled: on, botNames: botNames(after.bots), changes: [], asks: true };
    const changes = [
      after.name !== before.name && "name",
      (after.description ?? null) !== (before.description ?? null) && "description",
      after.event !== before.event && "event",
      after.command !== before.command && "command",
      !same(after.conditions, before.conditions) && "conditions",
      !same(after.bots, before.bots) && "bots",
      after.timeoutSec !== before.timeoutSec && "time limit",
      on !== before.enabled && (on ? "switched on" : "switched off"),
    ].filter(Boolean);
    // What runs is new (its command, event, conditions or time limit), it runs for more bots, or it is switched on.
    const asks = after.event !== before.event || after.command !== before.command || !same(after.conditions, before.conditions) || after.timeoutSec !== before.timeoutSec || wider(before.bots, after.bots) || (on && before.enabled === false);
    return { id: before.id, ...after, enabled: on, botNames: botNames(after.bots), changes, asks };
  };
  return {
    "hooks.list": () => {
      const { hooks, events } = handlers["hooks.list"]();
      return { hooks: hooks.map(view), events };
    },
    "hooks.get": ([ref]) => view(hook(ref)),
    /** Saves nothing: the hook as it would be, for the command line to show before it asks. `ref` is null for a new one. */
    "hooks.review": ([ref, data]) => review(ref == null ? null : hook(ref), data),
    async "hooks.create"([data, options]) {
      needAgreed(options, "A hook");
      return view(await checked(() => handlers["hooks.create"](input(data))));
    },
    async "hooks.update"([ref, patch, options]) {
      const before = hook(ref);
      if ((await review(before, patch)).asks) needAgreed(options, "This change to the hook " + before.name);
      return view(await checked(() => handlers["hooks.update"](before.id, input(patch))));
    },
    async "hooks.setEnabled"([ref, on, options]) {
      const before = hook(ref);
      if (on === true && before.enabled === false) needAgreed(options, "Switching on the hook " + before.name);
      return view(await checked(() => handlers["hooks.setEnabled"](before.id, on === true)));
    },
    async "hooks.remove"([ref, options]) {
      const found = hook(ref);
      needsYesToLose(options, "Removing the hook " + found.name + ", with its run history,", "botkins hooks remove");
      return { ...(await checked(() => handlers["hooks.remove"](found.id))), id: found.id, name: found.name };
    },
    async "hooks.test"([ref, options]) {
      const found = hook(ref);
      needAgreed(options, "Testing the hook " + found.name);
      return { id: found.id, name: found.name, ...(await checked(() => handlers["hooks.test"](found.id))) };
    },
    "hooks.runs": async ([ref, limit]) => {
      const found = hook(ref);
      return { id: found.id, name: found.name, ...(await checked(() => handlers["hooks.runs"](found.id, limit))) };
    },
    /** Installs the hook that `market.hookPreview` gave the token for. Its bots by name; all bots when none are given. */
    async "market.hookInstall"([token, options = {}]) {
      needAgreed(options, "A hook from a marketplace");
      const { agreed: _agreed, bots, ...rest } = plain(options) ? options : {};
      return view(await checked(() => handlers["market.hookInstall"](token, { ...rest, ...(bots !== undefined && { bots: botIds(bots) }) })));
    },
  };
}
