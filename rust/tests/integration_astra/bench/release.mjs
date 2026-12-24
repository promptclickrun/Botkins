import { basename, dirname, join, sep } from "node:path";

import { requireBench } from "./macos.mjs";

export function requireQuiet(load) {
  requireBench(Number.isFinite(load) && load >= 0 && load < 30,
    "The one-minute system load must stay below 30 for a comparison. Use --verify for workload checks only.");
}

const roles = ["workspace", "link", "harness"];
const identifier = /^[A-Za-z][A-Za-z0-9_.:-]*$/;
const pid = value => Number.isSafeInteger(value) && value > 1;
const port = value => Number.isInteger(value) && value > 0 && value <= 65535;

export function isReleaseHost(path) {
  return basename(path) === "botkins-host" && basename(dirname(path)) === "release" &&
    !path.split(sep).includes("debug");
}

export const runArgs = root => ["--root", root, "run", "--key-source", "file", "--tied", "--link-port", "0"];
export const controlArgs = (root, ...args) => ["--root", root, ...args];
export const engineBinDir = (root, _kind, version) =>
  join(root, "data/botkins-harness/default/bin", version);

export function releaseVersion(result, bind) {
  requireBench(result.status === 0, "The release botkins-host could not run its local version check.");
  requireBench(result.stderr?.includes(bind), "The release botkins-host did not load the loopback binding guard.");
  const version = /^botkins-host (\d+\.\d+\.\d+(?:-[a-zA-Z0-9.]+)?)$/.exec(result.stdout?.trim())?.[1];
  requireBench(version, "The release executable did not identify itself as botkins-host.");
  return version;
}

function inventory(names) {
  return Array.isArray(names) && names.every(name => typeof name === "string" && identifier.test(name)) &&
    new Set(names).size === names.length;
}

export function jsMethods(methods) {
  requireBench(inventory(methods) && methods.length > 0, "The JavaScript host's handlers inventory is unavailable or invalid.");
  return methods;
}

export function releaseMethods(report) {
  requireBench(inventory(report?.missing) && inventory(report?.methods) && report.methods.length > 0,
    "The release botkins-host did not return a valid methods and missing-features inventory.");
  requireBench(report.missing.length === 0, `The release botkins-host is missing features: ${report.missing.join(", ")}.`);
  return report.methods;
}

// Only the six package operations of the retired Pi harness are out of
// scope. A newly introduced name in that namespace must still fail the gate.
export const retiredPiMethods = Object.freeze([
  "piPackages.browse", "piPackages.install", "piPackages.list",
  "piPackages.preview", "piPackages.remove", "piPackages.setEnabled",
]);

export function methodCoverage(js, rust) {
  const registered = new Set(rust);
  const absent = js.filter(name => !registered.has(name)).sort();
  return {
    missing: absent.filter(name => !retiredPiMethods.includes(name)),
    dropped: absent.filter(name => retiredPiMethods.includes(name)),
  };
}

export function requireMethodParity(js, rust) {
  const { missing } = methodCoverage(js, rust);
  requireBench(missing.length === 0, `The release botkins-host is missing JavaScript handlers: ${missing.join(", ")}.`);
}

export function inspectRelease(ctl, root) {
  const status = ctl("status");
  if (status === null) return null;
  requireBench(status?.dataDir === join(root, "data"), "The release botkins-host did not report the disposable workspace.");
  requireBench(typeof status.harness === "boolean", "The release botkins-host did not report the harness connection.");
  if (!status.harness) return null;
  const methods = releaseMethods(ctl("methods"));
  requireBench(["phoneLink", "setPhoneLink", "startPhonePairing"].every(method => methods.includes(method)),
    "The release botkins-host has no assembled Link controls (phoneLink, setPhoneLink and startPhonePairing).");
  return methods;
}

export function releaseLinkPort(ctl, link = ctl("call", "phoneLink", "[]")) {
  requireBench(typeof link?.enabled === "boolean" && !link.locked,
    "The release botkins-host did not report usable phone access on its assembled Link.");
  if (!link.enabled) {
    link = ctl("call", "setPhoneLink", "[true]");
    // The workspace can already answer while Link hasn't attached. Only
    // the explicit "still opening" refusal is retried, never a pairing.
    if (link === null) return null;
  }
  if (link?.enabled === true && !link.locked && link.listening === false) return null;
  requireBench(link?.enabled === true && link.listening === true && !link.locked && port(link.port),
    "The release botkins-host could not enable its assembled Link listener.");
  return link.port;
}

// Both drivers check the complete supervisor-generated command. Neither
// accepts an incomplete host as evidence that a strict launch works.
export function hostRole(command, binary, root, incomplete = false) {
  if (typeof command !== "string") return;
  for (const role of roles) {
    const prefix = `${binary} --root ${root} role ${role} --key-source file` + (incomplete ? " --incomplete" : "");
    if (!command.startsWith(prefix)) continue;
    const flags = /^(?: --trial)?(?: --link-port (0|[1-9]\d{0,4}))?$/.exec(command.slice(prefix.length));
    if (flags && (flags[1] === undefined || Number(flags[1]) <= 65535)) return role;
  }
}

export function releaseRoles(commands, sample, supervisor, binary, root) {
  requireBench(sample.complete && sample.processes[0]?.pid === supervisor,
    "Could not read the release supervisor's process tree.");
  const children = new Set(sample.processes.filter(process => process.parent === supervisor).map(process => process.pid));
  const found = {};
  for (const line of commands.split("\n")) {
    const [, id, command] = /^\s*(\d+)\s+(.+)$/.exec(line) ?? [];
    const role = hostRole(command, binary, root);
    const child = Number(id);
    if (!role || !pid(child) || !children.has(child)) continue;
    requireBench(!found[role] && !Object.values(found).includes(child), `The release process inventory has an ambiguous ${role} PID.`);
    found[role] = child;
  }
  const missing = roles.filter(role => !found[role]);
  requireBench(missing.length === 0, `The release supervisor is missing measured role processes: ${missing.join(", ")}.`);
  return found;
}

export function openReleasePairing(ctl) {
  const url = ctl("call", "startPhonePairing", "[]")?.pairing?.url;
  requireBench(typeof url === "string" && url.length > 0, "The release botkins-host could not open pairing on its assembled Link.");
  return url;
}

export function confirmsLinkListener(output, port, linkPid) {
  let listeningPid, found = false;
  for (const line of output.split("\n")) {
    if (line.startsWith("p")) listeningPid = Number(line.slice(1));
    if (!line.startsWith("n")) continue;
    if (line !== `n127.0.0.1:${port}`) return false;
    if (linkPid === undefined || listeningPid === linkPid) found = true;
  }
  return found;
}

export function releaseRoleBirths(sample, supervisor, roles) {
  if (!sample.complete || sample.processes[0]?.pid !== supervisor) return null;
  const children = Object.values(roles).map(pid => sample.processes.find(process => process.pid === pid));
  return children.every(child => child?.parent === supervisor) ? children.map(child => child.birth) : null;
}

export function hasHarnessEngine(sample, harnessPid) {
  if (!sample.complete) return false;
  const byPid = new Map(sample.processes.map(process => [process.pid, process]));
  return sample.processes.some(process => {
    if (!process.engineExecutable) return false;
    let parent = byPid.get(process.parent);
    for (let depth = 0; parent && depth < byPid.size; depth++, parent = byPid.get(parent.parent)) {
      if (parent.pid === harnessPid) return true;
    }
    return false;
  });
}
