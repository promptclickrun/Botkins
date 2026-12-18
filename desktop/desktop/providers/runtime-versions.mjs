import semver from "semver";

export function validRuntime(version, channel) {
  return typeof version === "string" && semver.valid(version) === version &&
    (channel === "prerelease" || (channel === "stable" && !semver.prerelease(version)));
}

// The opt-in breaks ties only between a release and its previews. Keep SemVer
// order across release bases and between two previews of the same release.
export function compareRuntimes(a, b, channel) {
  const left = new semver.SemVer(a);
  const right = new semver.SemVer(b);
  const base = left.compareMain(right);
  if (base) return base;
  if (channel === "prerelease" && !!left.prerelease.length !== !!right.prerelease.length) {
    return left.prerelease.length ? 1 : -1;
  }
  return left.comparePre(right);
}

export function meetsRuntimeFloor(version, floor, channel) {
  return validRuntime(version, channel) && (!floor ||
    (semver.major(version) === semver.major(floor) && compareRuntimes(version, floor, channel) >= 0));
}
