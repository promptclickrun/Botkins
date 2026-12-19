// A home folder of each team member's own, for the shells and programs their bots run.
//
// Everyone's bots run as the same user of this computer. Without this, a member's bot that runs
// `wrangler login`, `gh auth login` or writes a Himalaya config writes it into the owner's home,
// where every other person's bot reads it. A member's turn instead gets HOME (and the XDG folders,
// and USERPROFILE on Windows) inside <data>/people/<hash>/home, so each person's command-line
// sign-ins stay theirs. The owner keeps the computer's own home: their git, gh and ssh settings
// are where they always were.
//
// This keeps people apart from each other's bots. It is not an OS boundary: everything still runs
// as one user, so a command that names another folder by its full path can reach it.
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, statSync } from "node:fs";
import { join } from "node:path";

/** The folder name of one person: never their id itself, which a path should not carry. */
const folderOf = (person) => createHash("sha256").update("person:" + person).digest("hex").slice(0, 32);

/**
 * The home of the person a turn belongs to, created (0700) when missing. `null` for the owner,
 * whose turns keep the computer's own home. `env` is what a shell or program of theirs gets on
 * top of its usual environment.
 */
export function personHome(dataDir, person) {
  if (!dataDir || !person || person === "owner" || typeof person !== "string") return null;
  const root = join(dataDir, "people", folderOf(person));
  const home = join(root, "home");
  const dirs = { config: join(home, ".config"), data: join(home, ".local", "share"), state: join(home, ".local", "state"), cache: join(home, ".cache") };
  for (const dir of [root, home, ...Object.values(dirs)]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      if ((statSync(dir).mode & 0o077) !== 0) chmodSync(dir, 0o700);
    } catch {
      // Permissions are best effort on Windows.
    }
  }
  return {
    dir: home,
    env: {
      HOME: home,
      USERPROFILE: home,
      XDG_CONFIG_HOME: dirs.config,
      XDG_DATA_HOME: dirs.data,
      XDG_STATE_HOME: dirs.state,
      XDG_CACHE_HOME: dirs.cache,
    },
  };
}

/**
 * The command environment for a turn. `person` is a real person for private turns, or the
 * chat-and-audience-scoped identity from continuity-guard.mjs for a shared turn. Owner-private
 * commands retain the computer's home; every other identity gets a separate hashed home.
 */
export function commandHome(dataDir, person) {
  return personHome(dataDir, person);
}

/** The person whose accounts and home a chat's turns use: whoever the chat belongs to. */
export const personOfChat = (chat) => (typeof chat?.createdBy === "string" && chat.createdBy ? chat.createdBy : "owner");
