import bundled from "./supplemental.json" with { type: "json" };

const url = "https://raw.githubusercontent.com/promptclickrun/Botkins/main/desktop/desktop/providers/supplemental.json";

// Only explicit refresh contacts GitHub. Never send provider data or accept remote
// labels, capabilities, aliases, defaults or routing instructions.
export class SupplementalCatalog {
  ids = bundled.claude;
  pending = null;

  constructor(fetchCatalog = fetch) {
    this.fetchCatalog = fetchCatalog;
  }

  refresh() {
    return this.pending ??= this.load().catch(() => {
      // Offline or malformed: keep the last valid list for this host process.
    }).finally(() => { this.pending = null; });
  }

  async load() {
    const response = await this.fetchCatalog(url, { redirect: "error", credentials: "omit", signal: AbortSignal.timeout(2500) });
    if (!response.ok) {
      await response.body?.cancel();
      return;
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > 16384) return;
      chunks.push(chunk);
    }
    const { version, claude } = JSON.parse(Buffer.concat(chunks).toString());
    if (version !== 1 || !Array.isArray(claude) || claude.length > 128) return;
    if (!claude.every(id => typeof id === "string" && id.length <= 80 && /^claude-[a-z]+-\d+(?:-\d+)*$/.test(id))) return;
    this.ids = [...new Set(claude)];
  }
}
