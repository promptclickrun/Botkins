/** The overview never needs an account, a path or a provider's diagnostic output. */
export function modelCountLabel(count: number) {
  return count === 1 ? "1 model" : count + " models";
}

export function availableModels(models: readonly { provider?: string; available?: boolean }[], provider?: string) {
  return models.filter((m) => m.provider !== "botkins-router" && (!provider || m.provider === provider) && m.available !== false).length;
}

export type RuntimeChannel = "stable" | "prerelease";

/** The Copilot runtime (the CLI the SDK drives), reported beside the SDK by a host with runtime updates. */
type ProviderRuntime = {
  installedVersion?: string;
  latestVersion?: string;
  source?: string;
  channel?: string;
  fallbackReason?: string;
  updateAvailable?: boolean;
};

type ProviderUpdate = {
  state?: string;
  /** Any update: the SDK's or, when `runtime` is present, the runtime's. */
  updateAvailable: boolean;
  /** The SDK alone, from a host that also reports `runtime`. */
  sdkUpdateAvailable?: boolean;
  checkedAt?: number;
  latestVersion?: string;
  installedVersion?: string;
  error?: string;
  binarySource?: string;
  binaryPath?: string;
  canUpdate?: boolean;
  runtime?: ProviderRuntime;
};

const RUNTIME_SOURCE: Record<string, string> = {
  system: "Copilot CLI on this computer",
  managed: "Managed by Botkins",
  bundled: "Bundled with the SDK",
};

/** Where the running Copilot runtime comes from, in a few words. */
export function runtimeSourceLabel(source?: string) {
  return (source && RUNTIME_SOURCE[source]) || "";
}

export function runtimeChannel(cli?: ProviderUpdate): RuntimeChannel {
  return cli?.runtime?.channel === "prerelease" ? "prerelease" : "stable";
}

/** Whether the SDK itself has an update; an older host without `runtime` only ever reports the SDK. */
export function sdkUpdate(cli?: ProviderUpdate) {
  if (!cli) return false;
  return cli.runtime ? !!cli.sdkUpdateAvailable : !!cli.updateAvailable;
}

/** What one Install would change, as "SDK 2.0.1 → 2.1.0 · Runtime 1.0.1 → 1.0.2". */
export function pendingUpdates(cli?: ProviderUpdate) {
  if (!cli) return "";
  const step = (name: string, from?: string, to?: string) => name + " " + (from ? from + " → " : "") + (to ?? "");
  return [
    sdkUpdate(cli) && cli.latestVersion && step("SDK", cli.installedVersion, cli.latestVersion),
    cli.runtime?.updateAvailable && cli.runtime.latestVersion && step("Runtime", cli.runtime.installedVersion, cli.runtime.latestVersion),
  ]
    .filter(Boolean)
    .join(" · ");
}

/** Older hosts can report newer bundled versions without offering a separate update. */
export function hasProviderUpdate(cli?: ProviderUpdate) {
  if (cli?.runtime?.updateAvailable) return true;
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
    if (sdk && cli.runtime) return "Couldn't check or update Copilot. Try again.";
    return sdk ? "Couldn't check or update the SDK. Try again." : "Couldn't check or update the CLI. Try again.";
  }
  if (sdk && cli.runtime) {
    const both = sdkUpdate(cli) && cli.runtime.updateAvailable;
    if (both) return "SDK and runtime updates available";
    if (cli.runtime.updateAvailable) return "Runtime update available";
    if (sdkUpdate(cli)) return cli.canUpdate ? "SDK update available" : "Newer SDK available";
    if (cli.runtime.fallbackReason) return "Using a fallback runtime";
    return cli.checkedAt && cli.latestVersion && cli.runtime.latestVersion && cli.runtime.installedVersion ? "SDK and runtime are up to date" : "Version check unavailable";
  }
  if (cli.binarySource === "bundled" && !cli.canUpdate) {
    if (cli.updateAvailable) return "Newer SDK available";
    return cli.checkedAt && cli.installedVersion && cli.latestVersion ? "Bundled SDK is up to date" : "Updates with Botkins";
  }
  if (cli.updateAvailable) return sdk ? "SDK update available" : "Update available";
  if (cli.checkedAt && cli.installedVersion && cli.latestVersion) return sdk ? "SDK is up to date" : "Up to date";
  return "Version check unavailable";
}
