// Short labels for the live conversation. Details still use the full activity model.
// Take marks from the local catalog, never request a favicon for a model-supplied URL.
type Step = { name: string; status: string; label?: string; source?: string; input?: string; started: number };
export type ToolLine = { label: string; marks: string[]; icon?: "images" | "places" | "web" };
const short = (s: unknown) => typeof s === "string" ? s.replace(/\s+/g, " ").trim().slice(0, 96) : "";

function site(value: unknown) {
  const raw = short(value);
  if (!raw || !/^(?:https?:\/\/)?[a-z0-9.-]+\.[a-z]{2,}(?:[/?#:]|$)/i.test(raw)) return "";
  try {
    const url = new URL(/^https?:/i.test(raw) ? raw : "https://" + raw);
    return url.username || url.password ? "" : url.hostname.replace(/^www\./, "");
  } catch { return ""; }
}

export function toolLine(step: Step, fallback: string): ToolLine {
  const name = step.name.split("__").at(-1)!.toLowerCase().replace(/[-.]/g, "_");
  const live = step.status === "Running";
  const source = short(step.source || step.name.split("__").at(-2));
  let args: Record<string, unknown> = {};
  if (step.input && step.input.length <= 12000 && step.input.startsWith("{")) {
    try { args = JSON.parse(step.input); } catch { /* A shortened step can still have its label. */ }
  }
  // A command can include long paths and flags. Keep its full text in the details.
  if (!source && /^(?:bash|powershell|shell|terminal|run_command|exec|exec_command)$/.test(name)) {
    const description = short(args.description);
    const command = short(args.command ?? args.cmd);
    const script = /^(?:npm|pnpm|yarn|bun) (?:test|(?:run )?[\w:-]+)$/.test(command);
    return { label: description || (live ? "Running " : "Ran ") + (script ? command : "a command"), marks: [] };
  }
  const sites = new Set<string>();
  for (const field of [args.url, args.urls, args.domains, args.allowed_domains, args.sites]) {
    for (const item of Array.isArray(field) ? field : [field]) {
      const host = site(item);
      if (host) sites.add(host);
    }
  }
  const marks = sites.size ? [...sites].slice(0, 3) : source ? [source] : [];
  const hasLabel = step.label && step.label !== step.name;
  const query = short(args.query ?? args.q ?? args.search_query ?? args.textQuery) || (hasLabel ? short(step.label) : "");
  const lookup = /search|lookup|find|browse/.test(name);
  const icon = /image|photo/.test(name) ? "images" : /place|restaurant|nearby|maps/.test(name) ? "places" : /web|browse|fetch_url/.test(name) ? "web" : undefined;
  if (lookup && sites.size > 1) return { label: (live ? "Searching " : "Searched ") + sites.size + " websites", marks, icon };
  if (lookup && (icon || source)) {
    const where = icon === "images" ? "images" : icon === "places" ? "places" : sites.size ? [...sites][0] : source || "the web";
    const label = (live ? "Searching " : "Searched ") + where + (query && !site(query) ? " for " + query : "");
    return { label, marks, icon };
  }
  if (sites.size && /fetch|navigate|read|open|visit/.test(name)) {
    return { label: (live ? "Reading " : "Read ") + [...sites][0], marks, icon };
  }
  const friendly = name.replaceAll("_", " ").trim();
  const label = !hasLabel && (source || name.includes("_")) && (fallback === step.name || fallback.includes(" / "))
    ? (live ? "Using " : "Used ") + (source ? source + " · " : "") + friendly
    : short(fallback);
  return { label, marks, icon };
}

export function brandId(mark: string) {
  const id = mark.toLowerCase().split(".")[0].replace(/[^a-z0-9-]/g, "");
  return Object.hasOwn(Object.prototype, id) ? "" : id;
}
