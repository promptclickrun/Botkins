import type { ProviderStatus } from "@/link/types";
import type { Tone } from "@/ui";

/** Concise CLI update notice for a provider row, or null when up to date / non-CLI. */
export function cliUpdateLine(provider: ProviderStatus): string | null {
  const cli = provider.cliUpdate;
  if (!cli) return null;
  if (cli.state === "waiting-for-idle") return "Updating when idle…";
  if (cli.state === "updating") return "Updating…";
  if (cli.state === "restarting") return "Restarting…";
  if (cli.updateAvailable && cli.installedVersion && cli.latestVersion) {
    return `Update available: ${cli.installedVersion} -> ${cli.latestVersion}`;
  }
  if (cli.updateAvailable && cli.latestVersion) {
    return `Update available: ${cli.latestVersion}`;
  }
  return null;
}

/** A provider's state in a word or two, for its badge. */
export function providerBadge(provider: ProviderStatus): { label: string; tone: Tone } {
  if (!provider.installed) return { label: "Not installed", tone: "warning" };
  if (!provider.enabled) return { label: "Off", tone: "neutral" };
  if (provider.starting) return { label: "Starting…", tone: "info" };
  if (provider.error) return { label: "Problem", tone: "danger" };
  if (provider.cliUpdate?.state === "waiting-for-idle") return { label: "Waiting", tone: "info" };
  if (provider.cliUpdate?.state === "updating" || provider.cliUpdate?.state === "restarting") return { label: "Updating…", tone: "info" };
  if (provider.cliUpdate?.updateAvailable) return { label: "Update", tone: "accent" };
  if (provider.connected) return { label: "Connected", tone: "success" };
  if (provider.signIn === "key") return { label: "Not set up", tone: "accent" };
  return { label: "Sign in", tone: "accent" };
}

/** The line under a provider's name: CLI update notice when available, else who is signed in or what to do. */
export function providerLine(provider: ProviderStatus) {
  if (provider.enabled) {
    const update = cliUpdateLine(provider);
    if (update) return update;
  }
  if (provider.connected && (provider.account || provider.plan)) return [provider.account, provider.plan].filter(Boolean).join(" · ");
  return provider.error ?? provider.keyed?.needs ?? provider.message ?? provider.description;
}
