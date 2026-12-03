// How Settings › Voice › Local models words a model, on the desktop and the phone. Pure: no React or
// native APIs (desktop/AGENTS.md, "Code shared with the phone").

export type LocalModelView = {
  installed: boolean;
  supported?: boolean;
  sizeMB?: number;
  sizeBytes?: number;
  job?: { state: string; received: number; total: number; error?: string };
};

export function modelPercent(model: LocalModelView): number {
  if (!model.job) return 0;
  return Math.min(100, Math.floor((100 * model.job.received) / Math.max(1, model.job.total)));
}

export function modelSize(model: LocalModelView): string {
  return (model.sizeMB ?? Math.round((model.sizeBytes ?? 0) / 1e6)) + " MB";
}

export function modelState(model: LocalModelView): string {
  if (model.installed) return "Installed";
  if (model.job?.state === "downloading") return "Downloading " + modelPercent(model) + "%";
  if (model.job?.state === "failed") return "Didn't install";
  if (model.supported === false) return "Not on this computer yet";
  return "Not installed";
}

/** What the main button does now. */
export function modelAction(model: LocalModelView): "remove" | "cancel" | "install" | "retry" | "none" {
  if (model.installed) return "remove";
  if (model.job?.state === "downloading") return "cancel";
  if (model.supported === false) return "none";
  return model.job?.state === "failed" ? "retry" : "install";
}
