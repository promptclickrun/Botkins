// One instance per explicit Show browser. Never persist pictures, input, viewer IDs or leases.
export const TAB_CAPABILITY = "screen-tab-v1";
export const RECOVERY_CAPABILITY = "screen-tab-recovery-v1";
export const RESUME_TOOLS = "Finish private entry and clear or close private fields first. Bots will be able to see and use the browser and computer again. Screen sharing settings won’t change.";
export const HAND_BACK = "Finished entering private information? Bots can see and use the page again after you hand it back.";
export type TabAction = "show" | "frame" | "take" | "input" | "back" | "stop";
export type TabInput =
  | { type: "move" | "down" | "up" | "click" | "doubleClick" | "rightClick"; x: number; y: number }
  | { type: "scroll"; x: number; y: number; dx: number; dy: number }
  | { type: "text"; text: string }
  | { type: "key"; key: string; modifiers?: ("cmd" | "ctrl" | "alt" | "shift" | "super")[] };
export type TabOptions = { id?: string; after?: number; lease?: string; events?: TabInput[]; confirmed?: true; recovery?: true };
export type TabStatus = {
  id: string; lease?: string; kind: "native" | "extension" | "recovery"; tabId: number; browser?: string;
  phase: "watch" | "paused" | "control"; canControl: boolean;
  frame?: { width: number; height: number; jpeg?: string; seq: number };
};
export type TabCall = (action: TabAction, options: TabOptions) => Promise<TabStatus | void>;
export type TabView = {
  message: string; picture?: { uri: string; width: number; height: number };
  canTake?: boolean; controlling?: boolean; canRecover?: boolean; error?: string; disconnected?: boolean;
};

export function tabViewer(call: TabCall, paint: (view: TabView) => void) {
  let current: TabStatus | undefined;
  let picture: TabView["picture"];
  let after: number | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false, changing = false, sending = false;
  let warning = "";
  const queue: TabInput[] = [];
  function stop() {
    if (stopped) return;
    stopped = true;
    clearTimeout(timer);
    queue.length = 0;
    picture = undefined;
    if (current) void call("stop", { id: current.id }).catch(() => {});
    current = undefined;
  }
  function fail(error: unknown) {
    if (stopped) return;
    const message = changing || current?.phase === "control" || current?.phase === "paused"
      ? "Reconnect to check control. Stopping does not resume bots." : "Browser unavailable.";
    stop();
    paint({ message, disconnected: true, error: error instanceof Error ? error.message : "Connection lost." });
  }
  function render() {
    if (!current || stopped) return;
    if (current.kind === "recovery") {
      paint({ message: changing ? "Checking private entry…" : "Browser and computer tools are paused. No picture or remote control.", canRecover: !changing, error: warning });
      return;
    }
    const extension = current.kind === "extension";
    const prefix = extension ? `Use tab ${current.tabId} in ${current.browser || "the paired browser"}. No remote picture or input. ` : `Browser tab ${current.tabId}. `;
    const controlling = current.phase === "control";
    const state = changing ? "Waiting for handoff…" : controlling ? "You have control. Stop leaves bots paused."
      : current.phase === "paused" ? "Bots paused. Take control to hand back." : current.canControl ? "Watching" : "View only";
    paint({ message: prefix + state, picture, canTake: !changing && current.canControl && !controlling,
      controlling: !changing && controlling, error: warning });
  }
  async function read() {
    if (stopped) return;
    const opening = !current;
    try {
      const result = current ? await call("frame", { id: current.id, after }) : await call("show", {});
      if (!result) throw new Error("No browser viewer.");
      if (stopped) {
        if (opening && result.id) void call("stop", { id: result.id }).catch(() => {});
        return;
      }
      if (current && (result.id !== current.id || result.kind !== current.kind || result.tabId !== current.tabId)) throw new Error("The working tab changed.");
      // A frame already in flight cannot grant or restore a lease after a handoff.
      current ??= result;
      if (result.kind === "recovery") { render(); return; }
      if (!changing && result.phase === "paused" && !current.lease) current.phase = "paused";
      const f = result.frame;
      if (result.kind === "native") {
        if (!f || (!f.jpeg && after !== f.seq)) throw new Error("Missing browser picture.");
        after = f.seq;
        if (f.jpeg) picture = { uri: "data:image/jpeg;base64," + f.jpeg, width: f.width, height: f.height };
      }
      render();
      timer = setTimeout(read, result.kind === "extension" ? 1800 : 150);
    } catch (error) { fail(error); }
  }
  async function recover() {
    if (stopped || changing || current?.kind !== "recovery") return;
    changing = true;
    warning = "";
    render();
    try {
      const result = await call("back", { id: current.id, recovery: true, confirmed: true });
      if (stopped) return;
      if (!result || result.id !== current.id || result.phase !== "watch") throw new Error("Check control again.");
      stop();
      paint({ message: "Browser and computer tools resumed." });
    } catch (error) { fail(error); }
  }
  async function change(action: "take" | "back") {
    if (stopped || changing || !current?.canControl || (action === "back") !== !!current.lease) return;
    if (sending) { warning = "Wait for input to finish, then try again."; render(); return; }
    changing = true;
    warning = "";
    render();
    try {
      const result = await call(action, { id: current.id, ...(action === "back" && { confirmed: true, lease: current.lease }) });
      if (stopped) return;
      if (!result || result.id !== current.id || (action === "take" ? !result.lease || result.phase !== "control" : result.phase !== "watch")) throw new Error("Check control again.");
      current = result;
    } catch (error) {
      if (action === "back" && error instanceof Error && /private/i.test(error.message)) warning = error.message;
      else fail(error);
    } finally { changing = false; render(); }
  }
  async function input(event: TabInput) {
    if (stopped || changing || !current?.lease || current.kind !== "native" || !picture) return;
    if (event.type === "move" && queue.at(-1)?.type === "move") queue.pop();
    if (queue.length >= 64) return fail(new Error("Too many pending actions. Reconnect."));
    queue.push(event);
    if (sending) return;
    sending = true;
    try {
      while (!stopped && queue.length) await call("input", { id: current.id, lease: current.lease, events: queue.splice(0, 16) });
    } catch { fail(new Error("Couldn’t send input. Check the page before trying again.")); }
    finally { sending = false; }
  }
  // Let a discarded mount cancel before it opens a viewer.
  void Promise.resolve().then(read);
  return { stop, input, recover, take: () => change("take"), back: () => change("back") };
}
