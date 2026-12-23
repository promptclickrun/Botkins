// The view of an MCP App in a chat: a tool of an MCP server declared an interactive view, and the
// computer kept the view's page, the tool's input and its result (desktop/mcp-apps.mjs). The page loads
// from botkins-app://mcpview-<card>/ into a frame with scripts only and an origin of its own, under the
// policy its server declared (desktop/main.mjs); it gets no bridge of the window's. It talks MCP Apps
// over postMessage with the official AppBridge, which has no MCP client here: each call it makes goes
// to the computer ("mcpApps.callTool", "mcpApps.readResource"), which sends it only to the card's own
// server and checks the chat's access each time. A tool that may change something, and a link, ask
// the person first, in the card. Showing the card again never runs the tool again. The view's own
// full screen takes the card to the top layer (a popover): the frame is never moved or loaded again.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { AppWindow, PanelRight, PanelRightClose, X } from "lucide-react";
import A2uiSurface from "./A2uiSurface";
import { appSurface, repeatsName } from "./shared/statusSurface";
import { AppBridge, PostMessageTransport, type McpUiHostContext } from "@modelcontextprotocol/ext-apps/app-bridge";
import { APPEARANCE_EVENT } from "./appearance";
import { FrostSheet } from "./FrostSheet";
import type { McpAppCard as Card, McpAppView, McpToolResult } from "./types";

const api = window.botkins;
const MIN = 80;
const MAX = 2000;
/** How long a view may take to say it is ready before the card shows the saved summary instead. */
const PATIENCE = 10_000;

const theme = (): "light" | "dark" => (document.documentElement.dataset.mode === "dark" ? "dark" : "light");
const clamp = (n: unknown, fallback: number) => (typeof n === "number" && Number.isFinite(n) ? Math.round(Math.min(MAX, Math.max(MIN, n))) : fallback);
const refused = (text: string): McpToolResult => ({ content: [{ type: "text", text }], isError: true });

/** A question the view's action needs answered by the person: allow a tool, or open a link. */
type Ask = { text: string; yes: string; answer: (yes: boolean) => void };

// MCP Apps calls a view alongside the conversation "pip". The host owns the
// destination; an app can only request a mode, never supply a card or URL.
export type AppMode = "inline" | "pip";
/** A lookup the bot made for itself (`quiet`): one line of the turn's work, which opens its app. */
export function QuietApp({ chatId, card, open, expanded }: { chatId: string; card: Card; open?: () => void; expanded?: boolean }) {
  const [own, setOwn] = useState(false);
  const name = card.title || card.tool;
  return (
    <div className="mcp-app-quiet">
      <AppWindow size={14} aria-hidden="true" />
      <span>{name}</span>
      <button type="button" className="link-button" aria-label={"Open " + name} aria-haspopup="dialog" aria-expanded={open ? !!expanded : own} onClick={open ?? (() => setOwn(true))}>Open app</button>
      {own && <FrostSheet title={name} close={() => setOwn(false)}><McpAppCard chatId={chatId} card={card} /></FrostSheet>}
    </div>
  );
}

export function McpAppCard({ chatId, card, mode = "inline", changeMode }: {
  chatId: string; card: Card; mode?: AppMode; changeMode?: (mode: AppMode) => void;
}) {
  const ref = useRef<HTMLIFrameElement>(null);
  const change = useRef(changeMode);
  useLayoutEffect(() => { change.current = changeMode; }, [changeMode]);
  const canSwitch = !!changeMode;
  const [view, setView] = useState<McpAppView | null>(null);
  const [phase, setPhase] = useState<"loading" | "ready" | "failed">("loading");
  const [height, setHeight] = useState(220);
  const [ask, setAsk] = useState<Ask | null>(null);
  const section = useRef<HTMLElement>(null);
  const [full, setFull] = useState(false);
  const fullRef = useRef(false);
  /** Tells the view its mode and room as they are now; set while the bridge is up. */
  const tell = useRef<() => void>(undefined);

  useEffect(() => {
    let live = true;
    api["mcpApps.view"](chatId, card.id).then(
      (found) => live && setView(found),
      () => live && setPhase("failed"),
    );
    return () => {
      live = false;
    };
  }, [chatId, card.id]);

  // A layout effect, so the bridge listens before the frame's page can say anything.
  useLayoutEffect(() => {
    const frame = ref.current?.contentWindow;
    if (!view || !frame) return;
    let open = true;
    let switching = false;
    // One question at a time: a second one while the first is open is answered no.
    let asking: ((allowed: boolean) => void) | undefined;
    const question = (text: string, yes: string) =>
      asking || switching
        ? Promise.resolve(false)
        : new Promise<boolean>((resolve) => {
          asking = resolve;
          setAsk({
            text,
            yes,
            answer: (allowed) => {
              asking = undefined;
              setAsk(null);
              resolve(allowed);
            },
          });
        });
    const element = ref.current!;
    // The chat's sheet grows with the view (at most MAX); the side pane and full screen fix its height.
    const now = (): McpUiHostContext => {
      const box = element.getBoundingClientRect();
      const width = Math.round(box.width), height = Math.round(box.height);
      const fixed = fullRef.current || mode === "pip";
      return {
        theme: theme(), platform: "desktop", displayMode: fullRef.current ? "fullscreen" : mode,
        availableDisplayModes: canSwitch ? ["inline", "pip", "fullscreen"] : [mode, "fullscreen"],
        toolInfo: { tool: { ...view.tool, inputSchema: { type: "object", ...view.tool.inputSchema } } },
        ...(fixed ? width && { containerDimensions: { width, height } } : { containerDimensions: { ...(width && { width }), maxHeight: MAX } }),
      };
    };
    const context = now();
    const bridge = new AppBridge(null, { name: "Botkins", version: "1" }, { openLinks: {}, serverTools: {}, serverResources: {} }, { hostContext: context });
    bridge.onrequestdisplaymode = async ({ mode: requested }) => {
      const shown = fullRef.current ? "fullscreen" : mode;
      if (!open || switching || asking) return { mode: shown };
      if (requested === "fullscreen") {
        // A page may not open itself: the person is in it and has just done something (the browser's own record).
        if (!fullRef.current && !(document.activeElement === element && navigator.userActivation.isActive)) return { mode: shown };
        setFull(true);
        return { mode: requested };
      }
      setFull(false);
      if (!change.current || requested === mode || (requested !== "inline" && requested !== "pip")) return { mode };
      // The SDK posts the reply after this handler returns. Start teardown in
      // the next task so the frame receives that reply before React removes it.
      switching = true;
      setTimeout(async () => {
        if (!open) return;
        await bridge.teardownResource({}, { timeout: 500 }).catch(() => {});
        if (open) change.current?.(requested);
      }, 0);
      return { mode: requested };
    };
    bridge.oncalltool = async (params) => {
      if (switching) return refused("The view is moving.");
      const args = (params.arguments ?? {}) as Record<string, unknown>;
      const first = await api["mcpApps.callTool"](chatId, card.id, params.name, args);
      if ("result" in first) return first.result;
      const { title, server, recipients, account, approvalId } = first.needsApproval;
      const isEmailSend = Array.isArray(recipients) && recipients.length > 0;
      const recipientSummary = isEmailSend ? recipients.join(", ") : "";
      const prompt = isEmailSend
        ? `Allow ${server} to send email to ${recipientSummary}${account ? ` via ${account}` : ""} using “${title}” from this view?`
        : "Allow " + server + " to run “" + title + "” from this view?";
      if (!open || !(await question(prompt, "Allow"))) return refused("The person didn't allow this.");
      const again = await api["mcpApps.callTool"](chatId, card.id, params.name, args, {
        approved: true,
        ...(approvalId ? { approvalId } : {}),
      });
      return "result" in again ? again.result : refused("The person didn't allow this.");
    };
    bridge.onreadresource = (params) => api["mcpApps.readResource"](chatId, card.id, params.uri);
    bridge.onopenlink = async ({ url }) => {
      let host = "";
      try {
        const parsed = new URL(url);
        if (parsed.protocol === "https:" || parsed.protocol === "http:") host = parsed.host;
      } catch {
        // Not an address: refused below.
      }
      if (!host || !open || !(await question("Open " + host + " in your browser?", "Open"))) return { isError: true };
      await api.openLink(url);
      return {};
    };
    if (mode === "inline") bridge.onsizechange = ({ height: next }) => { if (!fullRef.current) setHeight((was) => clamp(next, was)); };
    bridge.oninitialized = () => {
      if (!open) return;
      setPhase("ready");
      void bridge.sendToolInput({ arguments: view.input });
      void bridge.sendToolResult(view.result);
    };
    void bridge.connect(new PostMessageTransport(frame, frame));
    const late = setTimeout(() => open && setPhase((now) => (now === "loading" ? "failed" : now)), PATIENCE);
    const update = () => bridge.setHostContext(now());
    tell.current = update;
    window.addEventListener(APPEARANCE_EVENT, update);
    // Sends only what changed: a resized window, pane or text size.
    const resized = new ResizeObserver(update);
    resized.observe(element);
    return () => {
      open = false;
      asking?.(false);
      clearTimeout(late);
      window.removeEventListener(APPEARANCE_EVENT, update);
      resized.disconnect();
      tell.current = undefined;
      if (!switching) void bridge.teardownResource({}).catch(() => {});
      void bridge.close().catch(() => {});
    };
  }, [view, chatId, card.id, mode, canSwitch]);

  useEffect(() => { if (phase === "failed") setFull(false); }, [phase]);
  useLayoutEffect(() => {
    const node = section.current;
    if (!node || !full) return;
    fullRef.current = true;
    node.setAttribute("popover", "manual");
    node.showPopover();
    tell.current?.();
    // Escape leaves full screen before it closes the sheet around the card.
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || node.querySelector(".mcp-app-ask") || document.querySelector("[role=alertdialog]")) return;
      event.preventDefault();
      event.stopPropagation();
      setFull(false);
    };
    window.addEventListener("keydown", escape, true);
    return () => {
      fullRef.current = false;
      window.removeEventListener("keydown", escape, true);
      node.hidePopover();
      node.removeAttribute("popover");
      tell.current?.();
    };
  }, [full]);

  const name = card.title || card.tool;
  return (
    <section
      ref={section}
      data-full={full || undefined}
      className={"mcp-app-card" + (mode === "inline" ? " chat-card" : "") + (view?.prefersBorder === false ? " borderless" : "")}
      data-card-capture="true"
      data-card-title={name}
      aria-label={name + " from " + card.server}
    >
      {full ? (
        <div className="mcp-app-bar">
          <strong>{name}</strong>
          <button type="button" className="secondary" aria-label={"Close " + name} onClick={() => setFull(false)}><X size={16} aria-hidden="true" /> Close</button>
        </div>
      ) : mode === "pip" && phase !== "failed" ? <span className="muted">{repeatsName(card.server, name) ? "" : card.server}</span> : (
        <div role="status"><A2uiSurface chatId={chatId} surface={appSurface(card, phase === "failed")} /></div>
      )}
      {changeMode && phase === "ready" && !full && (
        <button type="button" className="secondary mcp-app-mode" disabled={!!ask} onClick={() => changeMode(mode === "inline" ? "pip" : "inline")}>
          {mode === "inline" ? <><PanelRight size={16} aria-hidden="true" /> Open in side pane</> : <><PanelRightClose size={16} aria-hidden="true" /> Back to chat</>}
        </button>
      )}
      {phase !== "failed" && (
        view && (
          <div className={"mcp-app-frame" + (phase === "loading" ? " loading" : "")}>
            <iframe ref={ref} title={name} src={"botkins-app://mcpview-" + card.id + "/"} sandbox="allow-scripts" referrerPolicy="no-referrer" style={{ height: full || mode === "pip" ? "100%" : height }} />
          </div>
        )
      )}
      {ask && (
        <FrostSheet title={name} close={() => ask.answer(false)}>
        <div className="mcp-app-ask" role="alertdialog" aria-label={ask.text}>
          <span>{ask.text}</span>
          <button className="secondary" onClick={() => ask.answer(false)}>
            Don't allow
          </button>
          <button className="primary" onClick={() => ask.answer(true)}>
            {ask.yes}
          </button>
        </div>
        </FrostSheet>
      )}
    </section>
  );
}
