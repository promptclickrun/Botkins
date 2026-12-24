// What a phone holds and is told right after it pairs with a new host.
export default [
  {
    name: "the first parts",
    async run(h) {
      for (const name of Object.keys(h.parts).sort()) h.keep("part " + name, h.parts[name]);
    },
  },
  {
    name: "calls without arguments",
    ignore: {
      "harnesses\\.ok\\[0\\]\\.(description|version)$": "JavaScript shows the version of its older engine and an empty description",
      "appInfo\\.ok\\.node$": "the Rust host has no Node",
      "workspaceStats\\.ok\\.bytes$": "the size of the data folder",
      "credentials\\.ok\\.protection$": "the comparison gives the Rust host a key file",
    },
    async run(h) {
      for (const method of ["models", "providers", "harnesses", "skills", "appInfo", "workspaceStats", "cacheInfo", "telemetryStatus", "wikiTree", "credentials", "mentionables", "personalities"])
        await h.try(method);
    },
  },
];
