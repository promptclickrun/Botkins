/** The overview never needs an account, a path or a provider's diagnostic output. */
export function modelCountLabel(count: number) {
  return count === 1 ? "1 model" : count + " models";
}

export function availableModels(models: readonly { provider?: string; available?: boolean }[], provider?: string) {
  return models.filter((m) => m.provider !== "botkins-router" && (!provider || m.provider === provider) && m.available !== false).length;
}

export function cliStatus(cli?: { state?: string; updateAvailable: boolean; checkedAt?: number; latestVersion?: string; installedVersion?: string; error?: string }) {
  if (!cli) return "";
  if (cli.state === "waiting-for-idle") return "Updating when idle…";
  if (cli.state === "updating") return "Updating…";
  if (cli.state === "restarting") return "Restarting…";
  if (cli.state === "error" || cli.error) return "Couldn't check or update the CLI. Try again.";
  if (cli.updateAvailable) return "Update available";
  return cli.checkedAt && cli.installedVersion && cli.latestVersion ? "Up to date" : "Version check unavailable";
}
