// Keep live-only models out of chat, routing and failover. The owner selects
// an ID; only the local host can decide which connection it belongs to.
export const CHATGPT_LIVE = "chatgpt-realtime";
export const GEMINI = "gemini-live";
const row = (provider, providerName, id, name, description) => ({
  provider,
  providerName,
  id,
  name,
  description,
  efforts: [],
  vision: true,
  tools: true,
  available: true,
  computerDuplex: true,
});

export async function computerCatalog(ws, catalog) {
  const extra = [];
  for (const p of ws.providers.enabled()) {
    if (typeof p.computerModels === "function" && p.snapshot?.().connected) extra.push(...p.computerModels());
    if (p.id === "codex" && ws.computerConnections?.chatgpt) {
      const status = await ws.providers.status(p.id).catch(() => null);
      if (status?.connected && status.installed && p.metered === false) {
        extra.push({
          ...row(p.id, "ChatGPT", CHATGPT_LIVE, "ChatGPT Realtime", "Subscription · checks screen support on connection"),
          computerProbe: true,
        });
      }
    }
  }
  const voice = ws.computerConnections?.voice;
  if (voice?.hasKey("gemini")) {
    const { models } = await voice.options("live", "gemini").catch(() => ({ models: [] }));
    for (const { id, name } of models) {
      extra.push(row(GEMINI, "Gemini Live", id, name, "Two-way screen and commands · uses the Gemini connection in Voice"));
    }
  }
  const keys = new Set(extra.map((m) => `${m.provider}/${m.id}`));
  return [...extra, ...catalog.filter((m) => !keys.has(`${m.provider}/${m.id}`))];
}

export function computerProtocol(ws, choice) {
  if (!choice?.model || !choice.provider) return null;
  if (choice.provider === GEMINI) return "gemini-live";
  if (choice.provider === "codex" && choice.model === CHATGPT_LIVE) return "chatgpt-rtc";
  const provider = ws.providers.byId.get(choice.provider);
  return provider?.computerModels?.().some((m) => m.id === choice.model && m.computerDuplex && m.vision && m.tools)
    ? "realtime-events"
    : null;
}
