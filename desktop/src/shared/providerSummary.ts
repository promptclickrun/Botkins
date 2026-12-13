/** The overview never needs an account, a path or a provider's diagnostic output. */
export function modelCountLabel(count: number) {
  return count === 1 ? "1 model" : count + " models";
}

export function availableModels(models: readonly { provider?: string; available?: boolean }[], provider?: string) {
  return models.filter((m) => m.provider !== "botkins-router" && (!provider || m.provider === provider) && m.available !== false).length;
}

export function cliStatus(cli?: { state?: string; updateAvailable: boolean; checkedAt?: number; latestVersion?: string; installedVersion?: string; error?: string; binarySource?: string; canUpdate?: boolean }) {
  if (!cli) return "";
  if (cli.state === "waiting-for-idle") return "Updating when idle…";
  if (cli.state === "updating") return "Updating…";
  if (cli.state === "restarting") return "Restarting…";
  if (cli.state === "error" || cli.error) {
    if (cli.error?.includes("permission denied")) return "Update failed. Check install permissions.";
    if (cli.error?.includes("duplicate copies on PATH")) return "An older copy is still running. Check for duplicate installs.";
    if (cli.error?.includes("couldn't reach the update server")) return "Couldn't reach the update server. Try again.";
    return "Couldn't check or update the CLI. Try again.";
  }
  if (cli.binarySource === "bundled" && !cli.canUpdate) {
    if (cli.updateAvailable) return "Newer SDK available";
    return cli.checkedAt && cli.installedVersion && cli.latestVersion ? "Bundled SDK is up to date" : "Updates with Botkins";
  }
  if (cli.updateAvailable) return "Update available";
  return cli.checkedAt && cli.installedVersion && cli.latestVersion ? "Up to date" : "Version check unavailable";
}
