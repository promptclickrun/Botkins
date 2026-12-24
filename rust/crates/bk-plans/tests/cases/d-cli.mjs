import { load, run, write } from "../lib.mjs";
import { posix, win32 } from "node:path";

const { dirname, isAbsolute, join, normalize } = posix;

const cli = await load("providers/cli.mjs");
const search = await load("providers/cli-search.mjs");

const parts = [["a", "b"], ["/a", "b", "../c"], ["", "x"], [], [""], ["a/", "/b"], ["/", ".."], ["../..", "x"], ["a", ".", "b", "."], ["/a//b///c"], ["a", "..", ".."], ["/a/b/", "c/"]];
write("cli-join", parts.map((p) => ({ i: p, o: run(() => join(...p)) })));
const paths = ["", "/", "//", "a", "a/", "/a", "/a/b/", "/a/b/c.txt", "a/b", "./a", "../a", "a/../..", "/..", "/a/./b/../c", "///a///b"];
write("cli-path", paths.map((p) => ({ i: p, n: normalize(p), d: dirname(p), a: isAbsolute(p) })));

// Node's `path` as it is on Windows, which it gives on any system.
const winParts = [["a", "b"], ["C:\\a", "b", "..\\c"], ["C:\\Users\\me\\AppData\\Roaming", "npm"], ["C:\\Windows", "System32", "cmd.exe"], ["", "x"], [], [""], ["a/", "/b"], ["C:", "a"], ["C:/", "a/b/"], ["\\", ".."], ["..\\..", "x"], ["a", ".", "b", "."], ["/home/me", ".local/share"], ["a", "..", ".."], ["\\\\server\\share", "a", "..", "b"], ["//server", "share"], ["\\", "\\server", "share"], ["C:\\a\\", "c\\"]];
write("cli-join-win32", winParts.map((p) => ({ i: p, o: run(() => win32.join(...p)) })));
const winPaths = ["", ".", "\\", "/", "C:", "C:\\", "C:/", "c:\\Program Files\\nodejs\\", "C:\\x\\codex.cmd", "C:x\\y", "a", "a\\", "\\a", "/a/b/c.txt", "a/b", ".\\a", "..\\a", "a\\..\\..", "C:\\..", "C:\\a\\.\\b\\..\\c", "\\\\server\\share", "\\\\server\\share\\", "\\\\server\\share\\a\\b", "\\\\?\\C:\\a", "C:\\a//b\\\\c"];
write("cli-path-win32", winPaths.map((p) => ({ i: p, n: win32.normalize(p), d: win32.dirname(p), a: win32.isAbsolute(p) })));

const envs = [{}, { APPDATA: "/ad", LOCALAPPDATA: "/lad", ProgramFiles: "/pf", ProgramData: "/pd" }, { APPDATA: "", LOCALAPPDATA: "" }];
const folders = [];
for (const platform of ["darwin", "linux"]) for (const env of envs) for (const systemDirs of [undefined, [], ["/sys/a", "/sys/b"]]) folders.push({ i: { home: "/home/me", env, platform, systemDirs: systemDirs ?? { undefined: true } }, o: run(() => cli.usualFolders("/home/me", env, platform, systemDirs)) });
write("cli-folders", folders);

const names = [];
for (const platform of ["win32", "darwin", "linux"]) for (const name of ["codex", "claude", ""]) names.push({ i: { name, platform }, o: run(() => cli.binaryNames(name, platform)) });
write("cli-names", names);

// Scripts and programs that don't exist, so nothing is read: only the decisions that don't need a file.
const launches = [];
for (const platform of ["darwin", "linux", "win32"]) for (const file of ["/bin/codex", "/x/codex.exe", "/x/codex.cmd", "/x/codex.BAT", "/x/codex.ps1", "C:\\x\\codex.cmd"]) for (const args of [[], ["--version"], ["a b"], ['say "hi"'], ["50%"], ["a&b"], ["x\ny"]]) for (const env of [{}, { PATH: "/x;/y" }])
  launches.push({ i: { file, args, env, platform }, o: run(() => cli.cliLaunch(file, args, env, platform)) });
write("cli-launch", launches);

const probes = [{}, { HOME: "/h", PATH: "/p", GITHUB_TOKEN: "t", OPENAI_API_KEY: "k", APPDATA: "/a", TMPDIR: "/t", LANG: "en", NVM_DIR: "/n", npm_config_prefix: "/np", NPM_CONFIG_PREFIX: "/NP", SystemRoot: "", XDG_DATA_HOME: "/x", BOTKINS_SOCKET: "/s" }];
write("cli-probe", probes.map((env) => ({ i: env, o: run(() => search.probeEnv(env, "/home/me", "/usr/bin:/bin")) })));
