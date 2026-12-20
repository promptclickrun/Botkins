// A provider's or harness's own command-line tool, as the selected computer finds it
// ("provider-cli-setup-v1", mobile/docs/link-contract.md "Provider commands"). Shared by the desktop
// app (src/ProviderCommand.tsx) and the phone (mobile/src/features/models/ProviderCommand.tsx).
// Keep pure: no React, Electron, DOM or native APIs, and no imports from outside src/shared/.

export const PROVIDER_CLI_CAPABILITY = "provider-cli-setup-v1";

/** `ready` means the command runs. Sign-in is the provider's own status, never this. */
export type ProviderCliState = "ready" | "missing" | "broken" | "incompatible";

/** One copy of the command the computer found. */
export type ProviderCliCandidate = {
  path: string;
  version?: string | null;
  /** Where the copy came from, in the computer's words (for example "PATH" or "Homebrew"). */
  source?: string | null;
  state: ProviderCliState;
  message?: string | null;
};

/** Making the selected copy available outside Botkins, for one account or for the whole computer. */
export type ProviderCliAccess = {
  scope: "user" | "system";
  /** Where the computer puts or removes the command. The client never chooses it. */
  path: string;
  enabled: boolean;
  /** The switch can change now. */
  available: boolean;
  /** The computer's own sentence about this scope ("On. Terminals run claude from …"). */
  message?: string | null;
  /** Send it back unchanged with a confirmed change; the computer checks it again. */
  revision: string;
};

export type ProviderCliScan = {
  command: string;
  state: ProviderCliState;
  selected: ProviderCliCandidate | null;
  candidates: ProviderCliCandidate[];
  /** True when the person chose the selected path; false when the computer picks one by itself. */
  explicit: boolean;
  access: ProviderCliAccess[];
};

export type ProviderCliRequest =
  | { action: "scan" }
  | { action: "select"; path: string | null }
  | { action: "enable" | "disable"; scope: ProviderCliAccess["scope"]; revision: ProviderCliAccess["revision"]; confirmed: true };

/** Only a missing command offers installation. Without a scan (an older computer) the provider's own status decides. */
export function offersInstall(scan: ProviderCliScan | null | undefined, installed: boolean): boolean {
  if (scan === undefined) return false;
  return scan ? scan.state === "missing" : !installed;
}

export const CLI_STATE_LABEL: Record<ProviderCliState, string> = {
  ready: "Ready",
  missing: "Not found",
  broken: "Doesn't run",
  incompatible: "Version not supported",
};

/** The line under a copy: version, source and, when it can't be used, why. */
export function candidateLine(candidate: ProviderCliCandidate): string {
  const problem = candidate.state === "ready" ? "" : candidate.message || CLI_STATE_LABEL[candidate.state] || candidate.state;
  return [candidate.version, candidate.source, problem].filter(Boolean).join(" · ");
}

/** The copies the person can switch to: every one but the selected copy. */
export function alternatives(scan: ProviderCliScan): ProviderCliCandidate[] {
  return scan.candidates.filter((candidate) => candidate.path !== scan.selected?.path);
}

/**
 * A typed path the computer can check, or a sentence saying why not. Absolute only: a Unix path,
 * a Windows drive path or a network share. The computer checks the file itself.
 */
export function typedCommandPath(text: string): { path: string } | { problem: string } {
  const path = text.trim();
  if (!path) return { problem: "Enter the full path to the command." };
  if (!/^(\/|[A-Za-z]:[\\/]|\\\\)/.test(path)) return { problem: "Use a full path that starts at the top of the disk." };
  return { path };
}

export const ACCESS_LABEL: Record<ProviderCliAccess["scope"], string> = {
  user: "Your account",
  system: "Everyone on this computer",
};

/** The line under a scope: the computer's sentence, else its state and path. */
export function accessLine(access: ProviderCliAccess): string {
  return access.message || [access.enabled ? "On" : "Off", access.path].filter(Boolean).join(" · ");
}

/** The confirmation for turning outside access on or off: names the command, scope, path and what follows. */
export function accessConfirmation(scan: ProviderCliScan, access: ProviderCliAccess, computer: string): { title: string; body: string; confirm: string } {
  const who = access.scope === "user" ? "your account" : "every account";
  if (!access.enabled)
    return {
      title: "Use " + scan.command + " outside Botkins?",
      body:
        computer + " makes " + (scan.selected?.path ?? scan.command) + " available at " + access.path + " for " + who + " on that computer. " +
        "Terminals and other apps run this copy when they call " + scan.command + ".",
      confirm: "Turn on",
    };
  return {
    title: "Stop using " + scan.command + " outside Botkins?",
    body:
      computer + " removes " + scan.command + " from " + access.path + " for " + who + " on that computer. " +
      "Terminals and other apps can't find it there. Botkins keeps using its selected copy.",
    confirm: "Turn off",
  };
}
