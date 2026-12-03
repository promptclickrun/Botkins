// How a model on this phone is worded on its page. Pure, for the tests.
export type PhoneJob = { state: "downloading" | "failed"; received: number; total: number; error?: string };

export type PhoneModelView = { installed: boolean; job?: PhoneJob };

export function phoneModelState(model: PhoneModelView): string {
  if (model.installed) return "Installed";
  if (model.job?.state === "downloading") return "Downloading " + Math.min(100, Math.floor((100 * model.job.received) / Math.max(1, model.job.total))) + "%";
  if (model.job?.state === "failed") return "Didn't install";
  return "Not installed";
}

export function phoneModelAction(model: PhoneModelView): "remove" | "cancel" | "install" | "retry" {
  if (model.installed) return "remove";
  if (model.job?.state === "downloading") return "cancel";
  return model.job?.state === "failed" ? "retry" : "install";
}
