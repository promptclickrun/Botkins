/** The overview never needs an account, a path or a provider's diagnostic output. */
export function modelCountLabel(count: number) {
  return count === 1 ? "1 model" : count + " models";
}

export function availableModels(models: readonly { provider?: string; available?: boolean }[], provider?: string) {
  return models.filter((m) => m.provider !== "botkins-router" && (!provider || m.provider === provider) && m.available !== false).length;
}

type ProviderUpdate = {
  state?: string;
  updateAvailable: boolean;
  checkedAt?: number;
  latestVersion?: string;
  installedVersion?: string;
  error?: string;
  binarySource?: string;
  binaryPath?: string;
  canUpdate?: boolean;
};

/** Older hosts can report newer bundled versions without offering a separate update. */
export function hasProviderUpdate(cli?: ProviderUpdate) {
  return !!cli?.updateAvailable && (cli.binarySource !== "bundled" || cli.canUpdate === true);
}

export function providerCopyLabel(providerId: string, cli?: ProviderUpdate) {
  if (cli?.binarySource !== "bundled") return cli?.binaryPath;
  return providerId === "copilot" && cli.canUpdate ? "Managed by Botkins" : "Bundled with Botkins";
}

export function cliStatus(cli?: ProviderUpdate, providerId?: string) {
  if (!cli) return "";
  const sdk = providerId === "copilot";
  if (cli.state === "waiting-for-idle") return "Updating when idle…";
  if (cli.state === "updating") return "Updating…";
  if (cli.state === "restarting") return "Restarting…";
  if (cli.state === "error" || cli.error) {
    if (cli.error?.includes("permission denied")) return "Update failed. Check install permissions.";
    if (cli.error?.includes("duplicate copies on PATH")) return "An older copy is still running. Check for duplicate installs.";
    if (cli.error?.includes("couldn't reach the update server")) return "Couldn't reach the update server. Try again.";
    return sdk ? "Couldn't check or update the SDK. Try again." : "Couldn't check or update the CLI. Try again.";
  }
  if (cli.binarySource === "bundled" && !cli.canUpdate) {
    if (cli.updateAvailable) return "Newer SDK available";
    return cli.checkedAt && cli.installedVersion && cli.latestVersion ? "Bundled SDK is up to date" : "Updates with Botkins";
  }
  if (cli.updateAvailable) return sdk ? "SDK update available" : "Update available";
  if (cli.checkedAt && cli.installedVersion && cli.latestVersion) return sdk ? "SDK is up to date" : "Up to date";
  return "Version check unavailable";
}
