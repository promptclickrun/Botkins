// A sealed place for the copy: a network of its own with a loopback and nothing else, a view of the
// disk that has no live data folder, no person's home and none of the computer's sockets, and an
// empty environment. Nothing that runs here can send a packet off this computer or talk to the live
// host, however it tries.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, readlinkSync } from "node:fs";

/** Why this computer can't seal a copy, or nothing. */
export function cannotSeal() {
  const tried = spawnSync("bwrap", ["--unshare-user", "--unshare-net", "--ro-bind", "/", "/", "true"], { stdio: "ignore" });
  if (tried.status !== 0) return "bubblewrap (`bwrap`) with a network of its own is needed: without it nothing keeps the copy on this computer.";
  return undefined;
}

export function sealed({ work, readOnly, env, command }) {
  const args = ["--die-with-parent", "--clearenv", "--unshare-user", "--unshare-net", "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp"];
  for (const dir of ["/usr", "/etc", "/bin", "/sbin", "/lib", "/lib32", "/lib64"]) {
    if (!existsSync(dir)) continue;
    if (lstatSync(dir).isSymbolicLink()) args.push("--symlink", readlinkSync(dir), dir);
    else args.push("--ro-bind", dir, dir);
  }
  for (const dir of readOnly) args.push("--ro-bind", dir, dir);
  args.push("--bind", work, work, "--chdir", work);
  for (const [name, value] of Object.entries(env)) args.push("--setenv", name, value);
  return spawn("bwrap", [...args, "--", ...command], { stdio: ["ignore", "inherit", "inherit"] });
}

// Read from inside: what the network has, and what was tried.

/** The interfaces of this network. Sealed, there is only "lo". */
export const interfaces = () => readFileSync("/proc/net/dev", "utf8").split("\n").slice(2).map((line) => line.split(":")[0].trim()).filter(Boolean);

/** Packets that had no way out: an attempt to reach another computer. */
export function refusedPackets() {
  const [names, values] = readFileSync("/proc/net/snmp", "utf8").split("\n").filter((line) => line.startsWith("Ip:")).map((line) => line.split(" "));
  const six = /Ip6OutNoRoutes\s+(\d+)/.exec(existsSync("/proc/net/snmp6") ? readFileSync("/proc/net/snmp6", "utf8") : "")?.[1];
  return Number(values[names.indexOf("OutNoRoutes")]) + Number(six ?? 0);
}

/** The addresses that open connections go to, without this computer's own. Sealed, there are none. */
export function outsidePeers() {
  const out = [];
  for (const name of ["tcp", "tcp6", "udp", "udp6"]) {
    if (!existsSync("/proc/net/" + name)) continue;
    for (const line of readFileSync("/proc/net/" + name, "utf8").split("\n").slice(1)) {
      const [address, port] = (line.trim().split(/\s+/)[2] ?? "").split(":");
      if (!address || /^0+$/.test(address) || /^[0-9A-F]{6}7F$/.test(address)) continue;
      // ::1 and ::ffff:127.x as the kernel writes them.
      if (address === "00000000000000000000000001000000" || /^0000000000000000FFFF0000[0-9A-F]{6}7F$/.test(address)) continue;
      out.push(name + " " + address + ":" + parseInt(port, 16));
    }
  }
  return out;
}
