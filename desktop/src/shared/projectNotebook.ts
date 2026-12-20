export const NOTEBOOK_CAPABILITY = "project-notebook-v1";
export const notebookKinds = ["blocker", "decision", "handoff", "finding"] as const;
export type NotebookKind = (typeof notebookKinds)[number];

export type NotebookInput = {
  kind: NotebookKind;
  text: string;
  topic?: string;
  branch?: string;
  pr?: string;
  commit?: string;
  artifact?: string;
  suggestWiki?: boolean;
  replaces?: string;
};

export type NotebookNote = NotebookInput & {
  id: string;
  by: string;
  botId?: string;
  author: "bot" | "person";
  at: string;
  unattended?: boolean;
  task?: { id?: string; title: string };
  project?: string;
  historical?: boolean;
  resolved?: { at: string; by: string; reason?: string; replacedBy?: string };
};

export type NotebookQuery = {
  view?: "overview" | "journal" | "wiki";
  history?: string;
  query?: string;
  kind?: NotebookKind;
  author?: string;
  topic?: string;
  task?: string;
  since?: string;
  until?: string;
  cursor?: string;
  limit?: number;
};

export type NotebookPage = {
  notes: NotebookNote[];
  next?: string;
  related?: NotebookNote[];
  pages?: { path: string; title: string; summary: string; updatedAt: number }[];
};

export const notebookSections = {
  blocker: "Needs attention",
  decision: "Decisions",
  handoff: "Next steps",
  finding: "Findings",
};
