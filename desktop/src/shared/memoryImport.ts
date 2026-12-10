// Platform-neutral logic for Continuity 8 (Memory Import with review), shared by desktop and phone.
// Pure TypeScript only: no React, Electron, DOM, or native imports.

export const MEMORY_IMPORT_CAPABILITY = "memory-import-v1";
export const MEMORY_IMPORT_MAX_ZIP_BYTES = 100 * 1024 * 1024;
export const MEMORY_IMPORT_MAX_SUMMARY_CHARS = 256 * 1024;
export const MEMORY_IMPORT_CHUNK_BYTES = 2 * 1024 * 1024;

export const SUMMARY_IMPORT_PROMPT =
  "Summarize what you know about me in plain Markdown bullets grouped under four headings: Facts, People, Preferences, and Projects. Include only durable, everyday details that are useful to remember (my work, active projects, preferences, tools I use, and key people with how I know them). Exclude passwords, API keys, account numbers, health or medical details, financial balances, government IDs, and exact street addresses. Write each item as one short factual sentence.";

export type MemoryImportGroup = "facts" | "people" | "preferences" | "projects";
export type MemoryImportProvider = "summary" | "chatgpt" | "claude" | "gemini" | "mail" | "calendar";
export type MemoryImportZipProvider = "auto" | "chatgpt" | "claude" | "gemini";

export type MemoryImportPersonMeta = {
  name: string;
  slug: string;
  relation?: string;
  aliases?: string[];
};

export type MemoryImportCandidateSource = {
  type: "import";
  importId: string;
  provider: MemoryImportProvider;
  file?: string;
  line?: number;
};

export type MemoryImportCandidate = {
  id: string;
  group: MemoryImportGroup;
  kind: "world" | "experience" | "opinion" | "rule" | "person";
  text: string;
  confidence: number;
  sensitivity: "normal";
  source: MemoryImportCandidateSource;
  person?: MemoryImportPersonMeta;
  domain?: string;
};

export type MemoryImportGroupSection = {
  group: MemoryImportGroup;
  label: string;
  items: MemoryImportCandidate[];
};

export const IMPORT_GROUP_ORDER: readonly { group: MemoryImportGroup; label: string }[] = [
  { group: "facts", label: "Facts" },
  { group: "people", label: "People" },
  { group: "preferences", label: "Preferences" },
  { group: "projects", label: "Projects" },
];

export const ZIP_PROVIDER_OPTIONS: readonly { value: MemoryImportZipProvider; label: string }[] = [
  { value: "auto", label: "Auto-detect" },
  { value: "chatgpt", label: "ChatGPT" },
  { value: "claude", label: "Claude" },
  { value: "gemini", label: "Gemini" },
];

/** Group candidates into stable display sections (Facts, People, Preferences, Projects), omitting empty groups. */
export function groupImportCandidates(candidates: readonly MemoryImportCandidate[]): MemoryImportGroupSection[] {
  const buckets = new Map<MemoryImportGroup, MemoryImportCandidate[]>();
  for (const cand of candidates) {
    const list = buckets.get(cand.group) ?? [];
    list.push(cand);
    buckets.set(cand.group, list);
  }
  const sections: MemoryImportGroupSection[] = [];
  for (const { group, label } of IMPORT_GROUP_ORDER) {
    const items = buckets.get(group);
    if (items && items.length > 0) sections.push({ group, label, items });
  }
  return sections;
}

/** Build the default selection set (all extracted candidates selected to keep). */
export function defaultImportSelection(candidates: readonly MemoryImportCandidate[]): Set<string> {
  return new Set(candidates.map((c) => c.id));
}

/** Toggle one candidate id in the kept selection set. */
export function toggleImportCandidate(selected: ReadonlySet<string>, id: string): Set<string> {
  const next = new Set(selected);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  return next;
}

/** Keep or drop every candidate inside one group section. */
export function setImportGroupSelection(
  selected: ReadonlySet<string>,
  items: readonly MemoryImportCandidate[],
  keep: boolean,
): Set<string> {
  const next = new Set(selected);
  for (const item of items) {
    if (keep) next.add(item.id);
    else next.delete(item.id);
  }
  return next;
}

/** Count how many items in a list are currently selected. */
export function countSelectedCandidates(
  selected: ReadonlySet<string>,
  items: readonly MemoryImportCandidate[],
): number {
  let count = 0;
  for (const item of items) {
    if (selected.has(item.id)) count += 1;
  }
  return count;
}

/** Return the ordered list of kept candidate ids matching the original candidate list. */
export function keptCandidateIds(
  selected: ReadonlySet<string>,
  candidates: readonly MemoryImportCandidate[],
): string[] {
  return candidates.filter((c) => selected.has(c.id)).map((c) => c.id);
}

/** Human-readable provider name. */
export function importProviderLabel(provider: string | undefined): string {
  switch (provider) {
    case "summary":
      return "Pasted summary";
    case "chatgpt":
      return "ChatGPT";
    case "claude":
      return "Claude";
    case "gemini":
      return "Gemini";
    case "mail":
      return "Mail";
    case "calendar":
      return "Calendar";
    case "connectors":
      return "Mail & Calendar";
    default:
      return "Import";
  }
}

/** Short provenance label shown under a review candidate. */
export function formatImportCandidateSource(source: MemoryImportCandidateSource): string {
  const prov = importProviderLabel(source.provider);
  if (!source.file) return prov;
  const line = typeof source.line === "number" && source.line >= 1 ? `:${source.line}` : "";
  return `${prov} · ${source.file}${line}`;
}

/** Validate a chosen ZIP archive before uploading or parsing. Returns a plain error message or null when valid. */
export function validateImportZipChoice(name: string | undefined, size: number | undefined): string | null {
  const cleanName = String(name ?? "").trim();
  if (!cleanName.toLowerCase().endsWith(".zip")) {
    return "Choose a .zip export file from ChatGPT, Claude, or Gemini.";
  }
  if (typeof size === "number" && Number.isFinite(size)) {
    if (size <= 0) return "That ZIP file is empty.";
    if (size > MEMORY_IMPORT_MAX_ZIP_BYTES) {
      return "That ZIP file is too big to import (100 MiB at most).";
    }
  }
  return null;
}

/** Validate pasted summary text before sending to extraction. Returns a plain error message or null when valid. */
export function validateImportSummaryText(text: string): string | null {
  if (!text.trim()) return "Paste a summary from another AI first.";
  if (text.length > MEMORY_IMPORT_MAX_SUMMARY_CHARS) {
    return `Summary is too long (${Math.round(MEMORY_IMPORT_MAX_SUMMARY_CHARS / 1024)} KiB at most).`;
  }
  return null;
}

/** Summarize filtered counts cleanly for the review banner, or null when nothing was filtered. */
export function formatImportFilterSummary(stats: {
  filteredGuard?: number;
  filteredSensitive?: number;
  filteredErased?: number;
  filteredDuplicate?: number;
} | undefined): string | null {
  if (!stats) return null;
  const parts: string[] = [];
  if (stats.filteredSensitive) parts.push(`${stats.filteredSensitive} sensitive`);
  if (stats.filteredGuard) parts.push(`${stats.filteredGuard} unsafe`);
  if (stats.filteredErased) parts.push(`${stats.filteredErased} previously erased`);
  if (stats.filteredDuplicate) parts.push(`${stats.filteredDuplicate} already remembered`);
  return parts.length > 0 ? `Filtered out: ${parts.join(", ")}.` : null;
}
