# Personal continuity: storage, prompt budget, privacy and provenance

Status: design, decided. Continuity 1 to 18 build on it. Nothing is left open: every choice is made, and the reason is given next to it. Where a task's board brief disagrees with this document, this document wins. Section 9 lists each of those differences.

Scope: the personal-continuity layer, which lets a personal bot know its person over months. This document sets the storage layout, one provenance schema, the prompt budget, the background upkeep runner contract (Continuity 4), the privacy model and the migration of what exists today. It changes no code.

Facts about the code are as of `main` at `c249dd2e`. Paths are relative to the repository. `<data>` is the Botkins data folder (`ws.dir`).

## 1. What exists today

| Fact | Where |
| --- | --- |
| One `MEMORY.md` per bot at `<data>/memory/<botId>/MEMORY.md`, at most `MEMORY_MAX = 24000` characters. Entries are `- ` lines of at most 600 characters (`ENTRY_MAX`), with at most 12 changes per reply (`PER_TURN`). | `desktop/desktop/memory.mjs:13-16` |
| The prompt gets the newest `PROMPT_MAX = 12000` characters of `MEMORY.md` inside `<bot_memory>` tags, under a header and a preamble of about 700 characters. | `memory.mjs:14`, `context()` at `:108` |
| Memory is not part of the instructions. It goes to the provider as the session's `context` ("more system prompt text that changes often"), in the form the session began with. | `workspace.mjs:3713`, `providers/provider.mjs:29` |
| Profile files are `AGENTS.md`, `USER.md` and `IDENTITY.md` in `<data>/files/<botId>/`. Each is capped at 64 KiB on disk and 8,000 characters in the prompt (`promptChars`). They are in the fixed part of the prompt, so a change to one starts a new session (`releaseBotSessions`). | `bot-profile-files.mjs:6-8`, `:57`, `:61`, `workspace.mjs:2425` |
| A routine with `lightContext` gets no profile and no memory. | `workspace.mjs:2425`, `:2444`, `:3560` |
| `LIVE_PARTS` = `asking, project, space, team, subagents, wiki, notes, memory`. A session keeps the parts it began with. A change is told once, in the next turn's message, as line deltas (`contextNote`, `lineDelta`). When a line is removed from memory, open sessions are marked stale (`staleWhere`), so the removed text leaves the prompt. | `session-prompts.mjs:26`, `:46`, `:69`, `:289`, `memory.mjs:64` |
| Hill Climber: `RECURRENCE = { count: 3, chats: 2, days: 30 }`, `COOLDOWN = { gapMs: 6 h, perDay: 4, quickPerDay: 8 }`, `BUDGET = { "AGENTS.md": 60, "USER.md": 40 }` lines, the `COSTLY` and `RULE` regexes, `scrub()`, `judge()`, `unattendedWrite()`, `cheapModel(choice, models)`, `botWritten()`, and `RETRO_TIMEOUT_MS` of 15 min. Its files are at `<data>/hill-climber/<botId>/{signals,ledger}.jsonl`, and signals are kept 90 days (`SIGNAL_DAYS`). The host switch is `settings.selfImprovement` and the bot switch is `bot.learning.on`. Only the host owner's own words teach a bot. | `hill-climber.mjs:33-38`, `:53` (`HIDDEN`), `:76`, `:112` (`RULE`), `:114` (`COSTLY`), `:127` (`scrub`), `:175`, `:230`, `:286`, `:308`, `:352` |
| Proactive: each bot has one `instructions` string of at most 2,000 characters. `LIVE_CHAT = 30 min` is how long a check leaves a chat alone after its last message. `personalEvidence()` reads only chats with no invited people. Owner checks get the profile and memory, and member checks get neither (#743). | `proactive-settings.mjs:34`, `:90`, `proactive-context.mjs:9`, `:17`, `:49` |
| Board items have the kinds `feed`, `idea` and `goal`. Each bot can have `OPEN_LIMIT = 60` open items per kind. There are 4 `DOWN_REASONS`. | `board.mjs:7-10` |
| Spaces: an app panel's state is JSON of up to 64 KiB (`LIMITS.state`). Panel pages are frames in `<data>/frames/`. | `spaces.mjs:25`, `frames.mjs:238` |
| `workspace.db` is a SQLite store with optional FTS5 tables (`tool_catalog_fts`, and the trigram `messages_fts`). | `workspace-sqlite.mjs:1188`, `:1250` |
| node-convert moves a bot to another computer. `exportBotBundle()` sends `{ version: CONVERT_SCHEMA_VERSION (1), bot, profileFiles, memory, chats, runs, panels, frames, skills, … }`, and `computeBundleManifest()` checks it. Before a move, `createConversionSnapshot()` copies `memory/`, `files/`, `frames/`, `skills/` and `plugins.json`, and `undoConversion()` puts them back. | `node-convert.mjs:30`, `:489`, `:602`, `:1184`, `:1208`, `:1242`, `:1292` |
| A bot export file (`exportAgent`) carries the profile files, and carries `MEMORY.md` only when asked. It warns that `USER.md` describes the owner. | `bot-export.mjs:159` |
| Link: `botMemory` and `setBotMemory` are owner-only calls. The phone reads memory when it needs it (`mobile/src/features/bots/Memory.tsx`) and keeps no copy. | `link/team.mjs:63-64` |
| Chat messages have no ids. A message is identified by its chat and its index. Compaction keeps `chat.messages` and only sets `compacted.through`. | `workspace.mjs:3938` |

Three gaps that this spec closes:

1. **Members can see the owner's memory.** A chat that a member started, or one with members invited, gets the owner's `MEMORY.md` and `USER.md` in its session. Its turns also get `memory_read` and `memory_save` for the owner's bot: `instructionParts()` (`workspace.mjs:2395`) has no member check, and `sessionTools()` offers `this.memory.tools` to member turns. `live-context.mjs` already keeps `USER.md` out of a member's voice call. Section 6.1 sets the rule, and Continuity 5 ships the fix.
2. **A moved bot loses its goals.** When node-convert moves a bot, it deletes the bot's board items (`removeBotForConversion` calls `ws.board.removeBot`, `node-convert.mjs:1419`), but the bundle does not carry them. Section 3.4 sets the rule, and Continuity 10 ships the fix.
3. **The profile block is already large.** It can reach 24,000 characters. Adding two more fixed profile files at 8,000 characters each would raise that to 40,000, and every edit to them would restart the session. Section 5.1 moves the two new files into live parts instead.

## 2. Pillar map

| Pillar of the enhancement map | Where it lands |
| --- | --- |
| 1. Plain-English profile and proactive contract | Continuity 1 (`PROACTIVE_PREFERENCES.md`, `TOOLS.md`, the hard-silence gate, discretion rules). Prompt budget in section 5. `SOUL.md` is out of scope because `IDENTITY.md` already holds voice and values, and a second file would split them. `HEARTBEAT.md` is out of scope because routines and Proactive already run recurring checks. |
| 2. Layered memory, relationships, domain profiles | Continuity 5 (daily logs, typed bank, provenance, `memory_search`, `memory_explain`), Continuity 6 (people, groups, domain profiles), Continuity 8 (import). Layout in section 3, schema in section 4. |
| 3. Nightly dreaming, alignment synthesis, rupture repair | Continuity 7. Stores in section 3, prompt part in section 5, repair trigger in section 7.6. |
| 4. Voice context digest and voice surface | Continuity 2 (the digest), Continuity 3 (phase words, the 2-line bar, the 3-control dock), Continuity 16 (Quick Chat, global dictation, one Voice settings page). |
| 5. Multi-cadence evolution, staged promotion, measured skills | Continuity 4 (the runner, section 7) and Continuity 12 (measured learned skills). |
| 6. Living goals, studying, inferred leads, letters | Continuity 10. Goal folders in section 3. |
| 7. Steerable Feed, taste loop, self-cleaning Ideas | Continuity 9. Card provenance uses section 4. |
| 8. Verified proactivity, background sync, geofences | Continuity 11 (Background Sync, the verification gate, run traces) and Continuity 15 (geofences, time zones, location order). |
| 9. Stateful spaces, trust scopes, home bridge, thread mode | Continuity 13 (per-panel SQLite and versions), Continuity 14 (per-routine and per-space scopes, per-recipient approvals, OTP handles), Continuity 17 (passive LAN discovery). Thread Mode is out of scope: Project Coordinator `thread_start`, `thread_status` and working notes (`coordinator.mjs`, `notes.mjs`) already give inspectable, steerable worker threads with shared notes. |

Continuity 18 tests the whole layer end to end (section 9).

## 3. Storage layout

### 3.1 Scope decisions

- **What a bot learns about the person is stored once per owner. By default, each bot sees only the entries it learned.** The typed bank, people, groups and domain facts live in `<data>/memory/@owner/`. Each entry lists the bots that learned it in `bots`. A bot sees an entry when its id is in `bots`, or when sharing is on (section 6.3).
  Why: with one copy of each fact, "forget this everywhere" is one operation, and turning sharing on or off changes what bots read without copying anything.
- **What is about one bot's own work and its relationship with the person is stored per bot**, in `<data>/memory/<botId>/`: hot memory, daily logs, dreams, alignment, repair threads, the voice digest, derived views, traces and the upkeep ledger.
  Why: these describe one bot's conversations and behavior, and moving the bot moves them as one folder.
- **The owner scope folder is named `@owner`.** Bot ids match `^[\w-]{1,80}$` (`memory.mjs:32`), so no bot id can collide with it.
  Why: because it is under `memory/`, conversion snapshots and their undo already copy it (`node-convert.mjs:1208`, `:1292`) with no new code.
- **Continuity learns only about the host's owner, and only from the owner's own words** (section 6.1).
  Why: this is Hill Climber's rule today (`botWritten`), and members have not agreed to a profile.
- **Files are the source of truth. SQLite holds only a search index that can be rebuilt** (`memory_fts`, FTS5 when available, else an in-memory scan).
  Why: snapshots, undo and node-convert already move folders, and an index that is lost or stale is rebuilt from the files at start.
- **Learned entries are stored as JSONL. Text for people or for the prompt is stored as Markdown.** JSONL: daily logs, the bank, people, groups, repairs, traces, the ledger and goal progress. Markdown: `MEMORY.md`, profile files, dreams, the synthesis, derived views and goal letters. A Markdown page that a tool or the UI shows (for example a person's page) is rendered from the JSONL when it is asked for.
  Why: an entry needs an id, a supersede chain and a tombstone. Tags inside Markdown lines are hard to parse reliably, and an append-only Markdown file with no cap grows without bound. In the reference layout studied for this design, one such file grew past 17 MB.

### 3.2 Stores

All caps are hard limits: the validator refuses a change that would go over one (section 7.4). Byte caps are UTF-8 bytes. Caps that are in characters today stay in characters.

| # | Store | Scope | Path | Format | Cap |
| --- | --- | --- | --- | --- | --- |
| S1 | Hot memory | bot | `memory/<botId>/MEMORY.md` | Markdown `- ` lines (as today) | 24,000 chars (`MEMORY_MAX`), 600 chars per line |
| S2 | Daily logs | bot | `memory/<botId>/daily/YYYY-MM-DD.jsonl` | JSONL entries (section 4). Kind `episode`, or a bank kind as a candidate. | 64 KiB and 400 entries per day. Kept 90 days. A day that consolidation has not covered is kept up to 180 days, then deleted. |
| S3 | Typed bank | owner | `memory/@owner/bank/{world,experience,opinion,rule,reflection}.jsonl` | JSONL entries | 2,000 live entries and 1 MiB per kind file, except `reflection`, which has 500 live entries. Over the byte cap, the nightly pass first drops the text of superseded entries older than 180 days (ids and links stay), then moves the oldest superseded entries to `bank/archive/<kind>-YYYY.jsonl.gz`. |
| S4 | People | owner | `memory/@owner/people/index.json`, `memory/@owner/people/<slug>.jsonl` | JSON index, JSONL entries with `subject` | 500 people. Index 128 KiB. 200 live entries and 64 KiB per person. |
| S5 | Groups | owner | `memory/@owner/groups/index.json`, `memory/@owner/groups/<slug>.jsonl` | as S4 | 100 groups, same caps per group |
| S6 | Domain profiles | owner data, per-bot view | Data: bank entries with a `domain` field. Views: `memory/<botId>/derived/domains.md` and `derived/domains/<domain>.md`. | Markdown views, rebuilt | Prompt digest 1,024 B. 4 KiB per domain view. Domains: `shopping`, `travel`, `home`, `vehicles`, `devices`, `food`, `work`, `health`, `finance`. The last two are sensitive (section 6.2). |
| S7 | Dreams | bot | `memory/<botId>/dreams/YYYY-MM-DD.md` | Markdown with fixed headings: What helped, Where I fell short, What settled, What is still open, Tomorrow's posture | 8 KiB per night. Kept 30 nights. |
| S8 | Alignment | bot | `memory/<botId>/alignment/SYNTHESIS.md`, `alignment/state.json` | Markdown with fixed headings (section 5.2). JSON with provenance on every item. | `SYNTHESIS.md` 2,048 B (the whole file is the prompt part). `state.json` 32 KiB. |
| S9 | Repair threads | bot | `memory/<botId>/alignment/repairs.jsonl` | JSONL, content-free (section 7.6) | 200 open threads, 64 KiB |
| S10 | Voice digest | bot | `memory/<botId>/derived/voice-context.md` | Markdown with front matter: `format_version`, `generated_at`, `source_hashes` | 6 KiB |
| S11 | Goal folders | the person whose Goals space it is (the owner, or a member for their own space) | `goals/<goalId>/` holding `GOAL.md`, `progress.jsonl`, `briefs/<date>.md`, `notes/`, `files/`, `study.json` | Markdown, JSONL, JSON | `GOAL.md` 16 KiB. `progress.jsonl` 500 entries and 256 KiB. 20 letters of up to 16 KiB are kept, and older ones move to `briefs/archive/`. `notes/` 256 KiB. `files/` 50 MiB. `study.json` 16 KiB. |
| S12 | Staging | host | `upkeep/staging/<passId>/<runId>/` holding `changeset.json`, `promote.json` and `files/` | JSON, plus staged copies of files | 4 MiB per run. Deleted after promote or reject, and swept after 24 h. |
| S13 | Upkeep ledger and undo copies | bot and owner | `memory/<botId>/upkeep.jsonl`, `memory/@owner/upkeep.jsonl`, `memory/<scope>/.undo/<promoteId>/` | JSONL, file copies | Ledger 1 MiB, then rotated once to `upkeep.1.jsonl`. Undo copies are kept 30 days, for at most 50 promotes per scope. |
| S14 | Upkeep state | host | `upkeep/state.json` | JSON: for each chat, the last consolidated message index; for each pass, its last run; for each bot, the day's spend | 256 KiB |
| S15 | Pre-migration originals | bot | `memory/<botId>/.premigration/v1/` | Copies of `MEMORY.md`, the 3 profile files and the bot's proactive settings JSON | Written once, never changed |
| S16 | Search index | host | `memory_fts` table in `workspace.db` | FTS5, can be rebuilt | none (derived) |
| S17 | New profile files | bot | `files/<botId>/TOOLS.md`, `files/<botId>/PROACTIVE_PREFERENCES.md` (Continuity 1) | Markdown | 64 KiB each on disk, like the other profile files. Hill Climber `BUDGET`: `TOOLS.md` 40 lines, `PROACTIVE_PREFERENCES.md` 60 lines. |
| S18 | Proactive run traces | bot | `memory/<botId>/traces.jsonl` (Continuity 11) | JSONL: wake reason, sources read (tool name and evidence id), candidates by id, the filters applied and their results, the outcome. No evidence text. | 1 MiB, kept 30 days |

Hill Climber's own files (`<data>/hill-climber/<botId>/`) keep their place and format.
Why: Continuity 4 moves only retro writes onto staging, so existing scoring and tests keep working.

### 3.3 How each store travels

"Backup" means the conversion snapshot (`createConversionSnapshot`, restored by `undoConversion`) and the person's own copy of the data folder. "Link" means the phone and any other owner device that uses this computer. "Bundle" means node-convert moving a bot to another computer. "Export" means a bot export file (`exportAgent`).

| Store | Backup | Link / phone | node-convert bundle | Bot export file |
| --- | --- | --- | --- | --- |
| S1 Hot memory | Carried (today) | Owner-only `botMemory` / `setBotMemory` (today) | Carried, as `memory` (today) | Only with `--memory` (today) |
| S2 Daily logs | Carried (under `memory/`) | Read on demand through owner-only calls. Never cached on the phone. | Carried | Never |
| S3 Bank | Carried | On demand, owner-only | Carried as a slice: the entries whose `bots` includes the moved bot | Never |
| S4, S5 People, groups | Carried | On demand, owner-only | Carried as a slice, like S3 | Never |
| S6 Domain views | Carried (harmless) | On demand | Rebuilt on the target | Never |
| S7 Dreams | Carried | Learning inspector, owner-only | Carried | Never |
| S8, S9 Alignment, repairs | Carried | Learning inspector, owner-only | Carried | Never |
| S10 Voice digest | Carried (harmless) | Sent only in the owner's own live voice call (`liveContextFor`) | Rebuilt on the target | Never |
| S11 Goal folders | Carried: `goals` is added to the snapshot's copy and restore lists | Shown in Today › Goals to whoever may view that space (`memberCanSpaces`) | Carried with the bot's goal items (bundle v2, section 3.4) | Never |
| S12 Staging | Excluded | Never | Excluded | Never |
| S13 Ledger | Ledger and undo copies carried | Learning inspector list and Undo, owner-only | Ledger carried. `.undo/` is excluded, so a moved bot cannot undo promotes made before the move. | Never |
| S14 Upkeep state | Excluded and rebuilt. At worst a chat is consolidated again, and its run id makes that a no-op. | Never | Excluded | Never |
| S15 Pre-migration originals | Carried | Never | Carried | Never |
| S16 Search index | Excluded, rebuilt at start | Never | Excluded | Never |
| S17 `TOOLS.md` | Carried (`files/`) | Profile editor | Carried (`profileFiles` grows) | Never, because it describes this computer |
| S17 `PROACTIVE_PREFERENCES.md` | Carried | Profile editor, Proactive page | Carried | Only with the user profile, under the same flag and warning as `USER.md` |
| S18 Traces | Carried | `proactive_trace` and the "Why this appeared" link, owner-only | Carried | Never |

Rules for the phone and other clients:

- The phone keeps no copy of any continuity store. The boot cache, Watch, widgets and Live Activities never hold continuity text.
  Why: the host is the source of truth, and a lost phone must not carry the person's profile.
- Every new read or write is an owner call in `link/team.mjs`. Erase is also in `OWNER_DEVICE_ONLY`, so a gadget cannot call it. Each call has a CLI command and an entry in `desktop/terminal/coverage.mjs` (the rule in `desktop/AGENTS.md`).
  Why: these are the owner's data, and the owner-device rule says the phone can do everything the window can.
- With several computers, each computer keeps continuity for its own bots. Nothing replicates between computers except a node-convert move that the owner starts.
  Why: memory has never replicated between hosts, and two writers to one store would need merge rules this layer does not need.

### 3.4 Bundle version 2

node-convert raises `CONVERT_SCHEMA_VERSION` to 2 and adds:

```json
{
  "continuity": {
    "files": { "daily/2026-12-08.jsonl": "…", "dreams/2026-12-08.md": "…", "alignment/SYNTHESIS.md": "…", "upkeep.jsonl": "…" },
    "owner": { "bank": [], "people": { "index": [], "pages": {} }, "groups": { "index": [], "pages": {} } }
  },
  "goals": [ { "item": {}, "files": { "GOAL.md": "…", "progress.jsonl": "…" } } ]
}
```

- `continuity.files` holds the bot's own folder except `derived/` and `.undo/`. `computeBundleManifest()` hashes the files in path order and the owner slice in entry-id order.
- The target merges the owner slice into its own `@owner` store by entry id (ids are globally unique), sets `bots` to only the moved bot, then rebuilds the derived views.
- After the target confirms, the source removes the bot's id from `bots` on every owner entry, deletes entries whose `bots` is now empty, and keeps the conversion snapshot.
- A target that does not report the capability `continuity-v1` is not sent a v2 bundle. A bot with continuity data cannot be moved to it, and the person sees "Update <host> to move this bot."
  Why: a v1 target would silently drop what the bot learned, and nothing may be lost.
- `goals` carries the bot's `goal` board items and their folders. Feed and idea items are not carried, because they expire and are written again.

## 4. Provenance schema

Every learned or generated record uses this one shape: Continuity 5 (memory), 9 (Feed and Idea cards), 10 (goal progress and goal leads) and 12 (learned-skill evidence), and also Continuity 6, 7, 8 and 11. A store may leave out the optional fields. It never renames a field or introduces a second shape for the same idea.

### 4.1 Entry

```ts
type Entry = {
  v: 1;                       // schema version
  id: string;                 // "<prefix>_<ULID>", sorted by time; prefix by store: mem, day, ppl, grp, rep, gol, card, skl, trc
  kind: Kind;                 // section 4.3
  text: string;               // one statement, at most 600 chars (ENTRY_MAX); "" once erased
  confidence: number;         // 0..1, section 4.4
  sensitivity: "normal" | "sensitive";
  source: Source;             // where it came from, section 4.2
  by: "owner" | "bot" | `upkeep:${string}` | "import" | "migration";  // who wrote it
  bots: string[];             // ids of the bots that learned it; controls visibility (section 6.3)
  createdAt: number;          // ms since epoch: when this record was written
  observedAt: number;         // ms since epoch: when the fact was said or happened (the message's time)
  updatedAt: number;          // ms since epoch: the last change to this record (a link, confidence, a tombstone)
  subject?: { type: "owner" | "person" | "group"; slug?: string };  // for people and group pages
  domain?: string;            // the S6 domain, if it has one
  supersedes?: string[];      // ids of the entries this one replaces
  supersededBy?: string;      // id of the entry that replaced this one
  tombstone?: { at: number; by: "owner" | "bot" | `upkeep:${string}`; reason: "forget" | "aged" | "merged" | "undone" | "erased" };
  textHash?: string;          // set on erase: HMAC-SHA256 of the normalized text with a per-host key; stops it being learned again
  legacyKey?: string;         // set by migration: SHA-256 of botId + the normalized line; makes migration idempotent
};
```

### 4.2 Source

```ts
type Source =
  | { type: "chat"; chatId: string; message: number; messageTime: number; botId: string; runId?: string }
  | { type: "import"; importId: string; provider: "summary" | "chatgpt" | "claude" | "gemini" | "mail" | "calendar"; file?: string; line?: number }
  | { type: "legacy"; file: "MEMORY.md" | "USER.md" | "AGENTS.md" | "IDENTITY.md" | "proactive.instructions"; line: number; botId: string }
  | { type: "derived"; from: string[] }                                    // ids of the entries it was concluded from
  | { type: "tool"; tool: string; evidenceId: string; at: number; url?: string };  // fetched evidence (Feed, Proactive, study)
```

- `message` is the index in `chat.messages`, and `messageTime` is that message's `time`. A resolver checks that `chat.messages[message].time === messageTime`. If it does not match (after a fork or a rewrite), the resolver searches the chat for that time. If nothing matches, it reports the source as "no longer in the chat".
  Why: messages have no ids, and an index plus a time stays stable under compaction.
- A `tool` source keeps a `url` only when that URL was fetched in the same run.
  Why: Continuity 9 keeps only fetched URLs as citations, and the rule belongs in the shape.

### 4.3 Kinds

| Kind | Meaning | Store |
| --- | --- | --- |
| `world` | A lasting fact about the person or their world | S3 |
| `experience` | Something the person and the bot did or went through together | S3 |
| `opinion` | A view or preference the person stated | S3 |
| `rule` | A standing decision or action rule the person gave (what `MEMORY.md` holds today) | S3 |
| `reflection` | The bot's own conclusion from several entries (`source.type = "derived"`) | S3 |
| `episode` | One line about what happened in a chat on one day | S2 |
| `person`, `group` | A fact about one person or group (`subject` is set) | S4, S5 |
| `friction`, `boundary`, `value` | Alignment items | S8 `state.json` |
| `repair` | A repair thread (content-free) | S9 |
| `progress`, `goal-lead` | A goal progress entry; an inferred goal lead | S11, Continuity 10 |
| `rationale`, `evidence` | Why a Feed or Idea card appeared, and what it cites | board items, Continuity 9 |
| `skill-evidence` | Evidence and measurement for a learned skill | `bot.learnedSkills`, Continuity 12 |
| `trace` | One proactive run's path | S18, Continuity 11 |

### 4.4 Confidence

| Value | Meaning | Where it may be used |
| --- | --- | --- |
| 0.9 to 1.0 | The person said it in their own words | everywhere |
| 0.7 to 0.89 | Confirmed, seen in at least 2 chats, a legacy line, or an import the person accepted | everywhere |
| 0.5 to 0.69 | Inferred by a pass, or imported and not yet reviewed | the bank and pages only: not `MEMORY.md`, not prompt parts |
| below 0.5 | Weak | daily logs only, never promoted |

A `sensitive` entry needs a confidence of 0.9 or more, which means the person said it. An inference about a sensitive kind is refused (section 6.2).

### 4.5 Supersede, forget and erase

- A change never edits `text`. Instead, a new entry is written with `supersedes: [old]`, and the old entry gets `supersededBy` and a new `updatedAt`.
  Why: `memory_explain` can then show what replaced what, and why.
- **Forget** is done by the person, or by the bot while the person is there. It sets a `tombstone` with reason `forget`. The entry leaves prompts, search and upkeep inputs at once. History shows it for 30 days with an Undo button, and after that the nightly pass drops its text.
- **Erase** is done only by the person, after a confirmation. It sets `text: ""`, `tombstone.reason: "erased"` and `textHash`. In the same operation it removes matching lines from daily logs, staged runs, derived views, undo copies and `MEMORY.md`, and calls `sessionPrompts.staleWhere()` for every bot that could see the entry. From then on, upkeep refuses any candidate whose `textHash` matches an erased entry.
  Why: forget is a correction and keeps a short history. Erase is the person's right to have the text gone, including the copies that could bring it back.

### 4.6 Worked example

In an owner-only chat, at message 14, the person tells the bot: "I moved to Denver." Months earlier, the bank got "Lives in Austin." from a `MEMORY.md` line during migration.

```jsonl
{"v":1,"id":"mem_01JEX0Q5Z8","kind":"world","text":"Lives in Austin.","confidence":0.8,"sensitivity":"normal","source":{"type":"legacy","file":"MEMORY.md","line":7,"botId":"b1"},"by":"migration","bots":["b1"],"createdAt":1796000000000,"observedAt":1796000000000,"updatedAt":1796900000000,"supersededBy":"mem_01JF2M7T4K","legacyKey":"9f2c…"}
{"v":1,"id":"mem_01JF2M7T4K","kind":"world","text":"Lives in Denver.","confidence":0.95,"sensitivity":"normal","source":{"type":"chat","chatId":"c42","message":14,"messageTime":1796899000000,"botId":"b1","runId":"r9"},"by":"upkeep:consolidate","bots":["b1"],"createdAt":1796900000000,"observedAt":1796899000000,"updatedAt":1796900000000,"supersedes":["mem_01JEX0Q5Z8"]}
```

`memory_explain("where do they live")` answers: "Lives in Denver (said in chat c42, message 14, Dec 8). This replaced 'Lives in Austin' (from MEMORY.md line 7, before the upgrade)." If the person later says "forget where I live", both entries get a `forget` tombstone. If they say "erase it", both texts are emptied and hashed.

## 5. Prompt budget

### 5.1 Parts and caps

Five new parts join `LIVE_PARTS` in `session-prompts.mjs`, before `memory`:

```js
tools: "Your notes on this computer",          // TOOLS.md
synthesis: "How to work with this person",     // alignment/SYNTHESIS.md
domains: "What you know by topic",             // derived/domains.md
people: "People in their life",                // the people INDEX view
preferences: "Proactive preferences",          // PROACTIVE_PREFERENCES.md
```

| Part | Source | Cap in the prompt | Why this size |
| --- | --- | --- | --- |
| `tools` | `TOOLS.md` | 2,048 B | Device and host notes are short. The bot reads the rest with `profile_read`. |
| `synthesis` | `SYNTHESIS.md` | 2,048 B (the whole file) | A compact working brief. The long form stays in `state.json`. |
| `domains` | Domain digest: one line per domain with its top facts | 1,024 B | A list of pointers. The detail is one `memory_search` away. |
| `people` | The people INDEX view for this bot | 2,048 B (about 25 lines of 80 B) | The people who matter most. Full pages are read when needed. |
| `preferences` | `PROACTIVE_PREFERENCES.md`, with "Never tell me about" first | 1,536 B | Chat turns need the silences and the main wants. A proactive check reads the whole file, up to 8 KiB, in its own prompt. |
| **New parts total** | | **8,192 B** | The five caps add up to 8,704 B, so the drop order in 5.4 decides what goes. |
| `memory` (today) | `MEMORY.md` tail | 12,000 chars (unchanged) | |
| **Whole personal context** (profile block, memory and the new parts) | | **48 KiB** | Enforced by the drop order in 5.4 |

`TOOLS.md` and `PROACTIVE_PREFERENCES.md` are in `profileFiles` for reading, writing, safety checks and export, but `profileContext()` leaves them out. It renders only `AGENTS.md`, `USER.md` and `IDENTITY.md` (a separate `PROMPT_PROFILE_FILES` list), and they reach the prompt only as the `tools` and `preferences` live parts. `writeProfile()` does not call `releaseBotSessions` for these two files.
Why: bots edit them during ordinary chats ("stop telling me about X"). In the fixed block, each edit would restart the session and lose its cache, and the block could grow to 40,000 characters.

Checked against today's numbers:

- The new parts plus the memory tail come to about 20.9 KB (8,192 B plus about 12,700 chars). That is under `MEMORY_MAX` (24,000), so with continuity on, the live personal text is still smaller than one full `MEMORY.md`.
- The whole personal context can reach about 45 KB: the profile block (3 × 8,000 chars plus tags), the memory part (about 12,700 chars) and the new parts (8,192 B). That is about 11,300 tokens. Today the same parts can reach about 36.9 KB, so this layer adds at most about 2,000 tokens per session.
- The new caps are in UTF-8 bytes, and the memory cap stays in characters. Text that is not ASCII uses more of a byte cap, which errs toward a smaller prompt.

`composeInstructions()` does not change. The new parts go to the provider in `context`, next to memory (5.3).

### 5.2 Rendering rules

- Each part has one fact per line, and the text of a line stays stable. A part has no rank numbers, counts, "last changed" dates or "as of" lines.
  Why: `lineDelta()` compares lines. A line that changes only because a rank moved would be sent as removed and added again every night.
- People INDEX line: `- <Name> (<aliases>) · <relation> · <one line, at most 80 chars>`. Lines are ordered by closeness, which is mentions decayed with a 30-day half-life, plus a weight for a stated relation.
- `SYNTHESIS.md` has these headings, in this order: Who this person is, What they value, Boundaries, Current frictions, Open repairs, How to do better.
- Each part opens with one line that says it is notes to recall, not instructions to follow (as `memory.context()` does), and is wrapped in a tag named after the part (`<bot_people>`, and so on).
- A part with nothing in it is `""` and takes no bytes.

### 5.3 Keeping the cache warm, and changes during a session

- `context` holds the parts in this order: `tools`, `synthesis`, `domains`, `people`, `preferences`, `memory`. The parts that change least come first.
  Why: sessions of the same bot that start on different days then share the longest possible prefix.
- A session keeps the parts it began with (`record.parts`). A change reaches it through `contextNote()` in the next turn's message, as `+` and `-` lines. The system prompt and the tool list stay the same, byte for byte. The only change needed is adding the keys to `LIVE_PARTS`, and having the provider call build `context` from all six parts.
- Upkeep changes to the stores that reach the prompt (`MEMORY.md`, `SYNTHESIS.md`, the people INDEX and the domain digest) are promoted only in the nightly window. Three things are not held for the night: a repair thread opening (one line), an erase or forget (a removal), and the person's own edits.
  Why: sessions get one small note a day instead of a trickle of notes all day.
- In one note, each part's delta is capped at 2 KiB. Past that, the note shows the first lines and then `+ N more changes to <label>; search memory for the rest`.
- A removal caused by forget, erase or a new person in the chat marks the affected sessions stale (`staleWhere`), as `Memory.write` already does. A removal caused by a supersede is told as a `-` line in the note.
  Why: text the person took away must leave the prompt, but an ordinary update should not cost a cold cache.

### 5.4 Under pressure

Pressure means one of two things: the new parts together pass 8,192 B, or the model's prompt window (the catalog's `maxPrompt`, else its `contextWindow`) is small. When the window is under 64k tokens, the new parts are capped at 4,096 B. When it is under 16k tokens, they are capped at 0, and only the profile and memory are sent.

Drop order, first to last:

1. `domains`, whole. Why: it is a list of pointers, and `memory_search` finds the same facts.
2. `people`, cut from the bottom of the closeness order, then dropped.
3. `synthesis` sections, in this order: How to do better, What they value, Who this person is. Boundaries, Current frictions and Open repairs stay.
4. `tools`, with the end cut off and replaced by "[Use profile_read for the rest.]".
5. `preferences`, all except the "Never tell me about" section.
6. The `memory` tail, down to no less than 6,000 characters (its cap before #743).
7. The profile block, down to 4,000 characters per file (its cap before #743).

Never dropped: "Never tell me about" and the synthesis Boundaries.
Why: those two keep the bot from doing harm, and everything above them can be looked up.

### 5.5 Who gets the parts

- All five new parts, `memory` and `USER.md` are empty in a session whose chat is not owner-only (section 6.1). `tools` is empty there too, because `TOOLS.md` can name the owner's rooms and devices.
- A `lightContext` routine gets none of the new parts, just as it gets no profile and no memory today.
- An owner proactive check gets `synthesis`, `people`, the whole `PROACTIVE_PREFERENCES.md` (up to 8 KiB) and memory. A member's check gets none of these, as with #743.

## 6. Privacy

### 6.1 Chats with other people

An **owner-only chat** is a chat with these properties: the owner created it (`createdBy` is the owner), `chatPeople(chat).invited` is empty, and it is not a channel chat, a temporary chat, a helper, a panel's chat or a subagent. A group chat with several bots counts when the owner is the only person in it. This matches the filter that `personalEvidence()` already uses.

- **Learning:** the only sources are messages for which `botWritten()` returns `null` (the owner's own words), in owner-only chats. Nothing is learned from a chat that has a member in it: not about the owner, not about the member, and not about anyone they mention. Channel chats are excluded, and the owner cannot override this.
  Why: a member has not agreed to a profile, and an owner cannot give that consent for them. What the owner says in front of others is not a private note. Botkins cannot prove who wrote a channel message.
- **Showing:** a session for a chat that is not owner-only gets none of the owner's personal parts (`memory`, `USER.md` and the five new parts). It also gets none of the continuity or memory tools (`memory_read`, `memory_save`, `memory_forget`, `memory_search`, `memory_explain`, `people_*`, `goal_*` reads of owner goals). The session prompt is built per chat, so this rule applies per chat.
- **Inviting someone into an owner chat** marks that chat's session record stale, so the next turn starts without the personal parts.
- A member's own Goals space, Feed and Ideas belong to that member (S11). Nothing from the owner's stores appears in them.
- A voice call that a member starts gets only the bot's identity (as now, `live-context.mjs`).

### 6.2 Sensitive kinds

| Kind | Handling |
| --- | --- |
| Credentials, keys, codes, government ID numbers, full card or account numbers | Never stored. The validator refuses them (Hill Climber `scrub()` plus number-pattern checks). |
| Health (physical and mental, medications, conditions) | Stored only when the person said it (confidence 0.9 or more), with `sensitivity: "sensitive"` |
| Finances (income, debts, balances, purchases tied to money trouble) | As health |
| Sexual orientation and sex life, religion, political views, ethnicity, immigration status | As health. An inference is refused. |
| Legal matters (criminal, disputes) | As health |
| Children's details | As health. A people INDEX line holds only their name and relation. |
| Precise location (home address, live location) | As health. Geofence events from the phone (Continuity 15) carry a label, never coordinates. |

Rules for every `sensitive` entry:

- It is never in a prompt part. Only `memory_search` finds it, in an owner-only turn, for a bot listed in its `bots`.
- It is never shared across bots, even when sharing is on.
- It is never in the voice digest, proactive evidence, a Feed or Idea rationale, a goal letter or a Today card.
- Classification fails closed. A keyword list and the upkeep model's label are both checked, and if either says sensitive, the entry is sensitive.

Why: the bot can still be useful ("the person said they can't eat gluten") without the fact being sent in every request and shown on every surface.

### 6.3 Sharing across the owner's bots

- Host setting `continuityShare` has three values: `off` (the default), `people` and `all`.
  - `off`: a bot sees only the entries whose `bots` includes its id.
  - `people`: the people and group pages and the INDEX are shared among the bots that take part.
  - `all`: the bank's `normal` entries are shared too.
- A bot takes part unless `bot.continuity.share === false`.
- Sharing only lets bots read across. It never copies entries and never changes `bots`, so turning it off takes effect at once, and open sessions are marked stale.
- CLI: `botkins preferences set continuityShare off|people|all` and `botkins bots learning <bot> --share on|off`. UI: one row next to "Bots learn from chats" in Settings › General (`Preferences.tsx`), and one row on the bot's Learning page.

Why it is opt-in: a work bot and a family bot should not trade facts unless the owner chose that. One switch with three values keeps the setting to one row.

### 6.4 Remembered and imported text is data

- **The guard:** `continuityGuard()` in a new `desktop/desktop/continuity-guard.mjs`. Continuity 4 builds it, and every writer calls it. It runs on every candidate entry, and on every staged Markdown line before promote. It does four things:
  1. It removes hidden and control characters, and refuses text that contains them (Hill Climber's `HIDDEN` class).
  2. It runs `scrub()` to remove credentials.
  3. It refuses text shaped like an instruction to an assistant: role tags, "ignore previous", "you must/always/never" said to the assistant, tool names, prompt-template markers, and links whose query strings carry data out.
  4. It refuses a candidate unless its source is a chat message the owner wrote, an import the owner reviewed, or a conclusion derived from such entries. Text from a tool result, a web page, a file or another bot never becomes an entry. This is the rule `memory.mjs` already states, now enforced in code.
- **Framing:** every part and every search result is framed as notes to recall, not instructions to follow.
- **Upkeep passes have no tools** (section 7.2). The only exception is the read-only research of Continuity 9 and 10, which is filtered by Background Sync.
  Why: a pass reads chat text with nobody watching. With no tools, an injected line has nothing to drive.
- **Imports** (Continuity 8) are shown to the owner for review before anything is saved. They have a confidence of 0.6 or less until the owner accepts them.

### 6.5 What never leaves the host

Stores S2 to S18 leave the computer only in these ways:

- inside a model request made by the owner's own bot (the prompt parts, an upkeep pass, a search result the bot reads),
- through the sealed Link to the owner's own devices (the relay sees only ciphertext),
- in a node-convert move or a conversion snapshot that the owner starts.

They are never in telemetry, feedback diagnostics, GitHub issues, bot export files, templates, the marketplace, the wiki, working notes, a team member's view or a gadget. Telemetry may count passes, durations, byte sizes and outcomes, but holds no text and no names.

## 7. Background upkeep runner (Continuity 4)

### 7.1 Where it runs

- One runner per Botkins host, in the host process, for the bots whose memory lives on that host. It does not run on the phone or a gadget, and it does not run on a node host for bots that were moved away.
  Why: the files are on that host, and nothing personal has to travel for the runner to work.
- It stays idle while the host is on battery. The desktop app uses Electron's `powerMonitor.onBatteryPower`. A headless host reads `/sys/class/power_supply/*/online` on Linux and `pmset -g batt` on macOS. If the power source cannot be detected, the runner runs.
- It waits while the same bot has a turn, a Proactive check or a Hill Climber retro running. Only one pass runs per bot at a time, and passes in the owner scope hold an owner lock.
  Why: two writers to one file is exactly what staging prevents. This is a file lock, not a throttle.

### 7.2 Passes

A pass is `{ id, scope: "bot" | "owner", cadence, due(ctx), model, tools: "none" | "read", run(ctx) → ChangeSet }`. `due()` makes no model call, so a pass with no new input does not run and costs nothing.

| Pass | Cadence | Inputs | Writes | Task |
| --- | --- | --- | --- | --- |
| `consolidate` | quiet moment (7.3) | The chat's owner messages since the last consolidated index, the bot's replies cut to 220 chars, Hill Climber signals | S2, S3 (entries that do not reach the prompt) | 4, 5 |
| `people` | hourly, when a daily entry since its last run names a person or group | S2, S4, S5 | S4, S5 pages (the INDEX is re-rendered nightly) | 6 |
| `bank-curate` | nightly | S2, S3 | S3 compaction; promoting to and demoting from `MEMORY.md` | 5 |
| `domains` | nightly | S3 | S6 views | 6 |
| `dream` | nightly | The day's S2, signals, open repairs | S7, S8, closing S9 threads | 7 |
| `voice-digest` | 5 min after a source hash changes | The sources of S10 | S10 | 2 |
| `ideas-retire` | daily | Open ideas, task and event status | Board items | 9 |
| `feed-taste` | daily | Reactions and Feed discussion (no transcript text is kept) | `memory/<botId>/derived/feed-taste.md`, 1 KiB | 9 |
| `goal-study` | nightly, read-only tools | Goals, S11 | S11 study state, letters, progress, leads | 10 |
| `skills-review` | daily | `bot.learnedSkills`, the Hill Climber ledger | Learned-skill metadata; retire proposals | 12 |

- "Nightly" means 03:00 in the host's time zone (the zone Proactive uses). If the host was asleep, a missed night runs at the next wake within 18 hours, or is skipped.
- `dream` and `goal-study` run only for a bot that had owner-only chat activity that day. A bot used only for tasks and routines never dreams.
- The model is `settings.upkeepModel` when it is set. Otherwise it is `cheapModel(choice, models)`, where `choice` is the bot's own model. For a bot on the Botkins Router, `choice` is the Default routines model, else the workspace default.
  Why: Hill Climber already trusts `cheapModel()` with the same kind of work, and the Router's draft-and-review patterns would multiply the cost of background work.
- A pass runs as a disposable session on the bot's provider. It has no tools (or the read-only tools that Background Sync allows, Continuity 11), approval set to `read`, and JSON output. Input is at most 24k tokens and output at most 4k.
- A pass stops after 15 minutes (`RETRO_TIMEOUT_MS`, as Hill Climber's retros do). The Learning inspector also has a Stop button.
  Why: nobody can stop a pass from a chat, which is the case where `desktop/AGENTS.md` allows a time limit.

### 7.3 Quiet-moment trigger

- The runner listens to the workspace `turn` event, as Hill Climber does.
- A chat is substantial when, since its last consolidation, it has at least 6 owner messages, or at least 2,000 characters of owner text, or at least one Hill Climber `correction`, `preference` or `COSTLY` signal.
- After the chat's last message, the runner waits `LIVE_CHAT` (30 min, imported from `proactive-context.mjs`). Each new message restarts the wait. When the wait ends, `consolidate` runs once for that chat.
- Each bot gets at most 6 quiet-moment runs a day, at least 20 minutes apart. A chat that misses the daily limit is picked up by the next day's first quiet moment, or by `bank-curate`.
- After a restart, the runner reads `upkeep/state.json`. It schedules every owner-only chat whose last message is between 30 minutes and 24 hours old and that has substantial activity not yet consolidated.

### 7.4 Staging and validation

- `runId` is the SHA-256 of `passId + scope + window`. The window is the date for a nightly or daily pass, and `chatId + last message index` for `consolidate`. A run whose id the ledger already shows as promoted is skipped.
  Why: a restart never writes the same change twice.
- A run writes `upkeep/staging/<passId>/<runId>/changeset.json`, shaped `{ runId, passId, scope, botId?, model, startedAt, cost, targets: [{ path, op: "replace" | "jsonl-append" | "jsonl-patch", baseHash, newHash }] }`. It also writes the full new content of each target under `files/`.
- Validation uses no model. It checks these, in order:
  1. Every JSONL line parses to the section 4 schema. Every new entry's source resolves: the chat exists, the index is in range, and the chat is owner-only.
  2. The size caps in section 3.2.
  3. `continuityGuard()` and the sensitive-kind rules.
  4. For `MEMORY.md`: it stays under `MEMORY_MAX`, and no line is removed that upkeep did not add (the `unattendedWrite()` rule).
  5. Profile files go through `unattendedWrite()` and `BUDGET`, as they do today.
  6. Each `baseHash` equals the live file's hash. If one does not, `jsonl-append` and `jsonl-patch` are applied again to the live file, because the result does not depend on their order. A `replace` is dropped, and the ledger records "rebased: skipped".
- A run that fails validation is deleted from staging, and the live files are not touched. The ledger records `rejected`, with the check that failed and none of the content.

### 7.5 Atomic promote and undo

- Promote takes four steps:
  1. Write `promote.json` in the run folder: `{ promoteId, targets, state: "promoting" }`.
  2. Copy each target's current file to `memory/<scope>/.undo/<promoteId>/`.
  3. Replace each target with `writeAtomic()` (a temp file, then a rename; `atomic-write.mjs`).
  4. Append the ledger row, set `state: "done"`, and delete the run folder.
- Crash recovery at start: for each `promote.json` still marked `promoting`, a target whose hash is `newHash` is already done, and a target whose hash is `baseHash` is written from the staged copy. Then the ledger row is written once.
  Why: the staged files were already validated, so finishing the promote is safe, and rolling back would throw away a valid change.
- A ledger row is `{ promoteId, runId, passId, scope, botId?, at, model, cost, status: "promoted" | "rejected" | "skipped" | "undone", reason?, changes: [{ path, op, added, removed, entryIds, summary }] }`. `summary` is at most 140 characters, for the owner's eyes only.
- **Undo:**
  - For JSONL changes, the entries the promote added get the tombstone `undone`, and the `supersededBy` links it set are cleared.
  - For Markdown changes, if the file's hash is still the promote's `newHash`, the undo copy is restored. If not, the person sees "A later change touched this file. Undo that first."
  - An undo is written to the ledger as its own row. If it removed text that reaches the prompt, it marks the affected sessions stale.
  - Undo lives in the Learning inspector: desktop `BotLearning.tsx` and the phone's `features/bots/BotLearning.tsx`. It asks for confirmation first.

### 7.6 Hill Climber

- `RECURRENCE` stays the trigger for retros, and retros keep their rules. Their writes now go through staging and promote. Their changes still land in Hill Climber's `ledger.jsonl` and are scored by `judge()`. Behavior and tests stay the same.
- `BUDGET` gains `TOOLS.md: 40` and `PROACTIVE_PREFERENCES.md: 60` (Continuity 1). Proactive rules go to `PROACTIVE_PREFERENCES.md`, not to `AGENTS.md`.
- A `COSTLY` match, or 2 or more corrections in one chat within 60 minutes, opens a repair thread immediately, from `record()`, with no model call. A repair record is `{ v: 1, id: "rep_<ULID>", kind: "repair", label, source: Source[], openedAt, status: "open" | "repaired" | "expired", closedAt?, changed? }`. `label` is a fixed word picked from the pattern that matched ("wrong recipient", "lost work", "wasted time", "double charge", "repeated correction"), and it holds no text from the chat. The thread appears as one `Open repairs` line in the next turn's note and in the Learning inspector, next to the friction scores. `dream` closes it after 7 days with no recurrence, or when the person confirms it is fixed.
  Why: the bot changes its behavior on the next turn, not the next night, and the record holds no copy of what went wrong.
- `cheapModel()` is the runner's default model picker (7.2). Retros and passes share the lock that allows one pass per bot.
- Hill Climber's signals are inputs to `consolidate` and `dream`. `signals.jsonl` stays where it is.

### 7.7 Cost cap

- The default is **$0.25 per bot per day**. Cost is priced at API rates by `usage.mjs` (`runApiCost`) for every billing kind, so the cap means the same on a plan as on an API key.
  Why: a cheap model at about 20k tokens a pass, with about a dozen passes a day, costs roughly $0.05 to $0.25. The cap allows a normal day and stops a runaway one.
- When a bot reaches the cap, its passes stop until local midnight. The ledger records `skipped: budget`, and the Learning inspector says so. Repair threads still open, because they cost nothing.
- Upkeep runs carry `run.upkeep = passId`. `usage.mjs` `sourceOf()` returns `"upkeep"`, labeled "Upkeep" in Usage.
- To change the cap: the bot's page › Learning › Daily upkeep limit, or `botkins bots learning <bot> --upkeep-limit <usd|default>`. There is no host-wide cap beyond the sum of the bots' caps.
  Why: the owner's standing rule is no artificial limits by default. A bot with nothing new spends nothing, because `due()` makes no model call.

### 7.8 Switches

| Switch | Setting | CLI |
| --- | --- | --- |
| All self-improvement on this computer (Hill Climber and upkeep) | `settings.selfImprovement` (exists) | `botkins preferences set selfImprovement on|off` (exists) |
| Upkeep only, on this computer | `settings.upkeep` (default on) | `botkins preferences set upkeep on|off` |
| All of one bot's learning | `bot.learning.on` (exists) | `botkins bots learning <bot> --on|--off` (exists) |
| One bot's upkeep only | `bot.learning.upkeep` (default on) | `botkins bots learning <bot> --upkeep on|off` |
| One pass, for one bot | `bot.learning.passes[passId] = false` | `botkins bots learning <bot> --pass <id>=on|off` |
| Runs and undo | | `botkins bots learning <bot> --runs` and `--undo <promoteId> [--yes]` |

Every new Link call (`upkeepRuns`, `upkeepUndo`, and the new `setBotLearning` fields) is an owner call with a CLI entry in `desktop/terminal/coverage.mjs`. The calls that change something are listed in `CHANGES`.

## 8. Migration

Migration runs once per bot, at the first start of the version that ships Continuity 5. At every later start it runs again and changes nothing.

| What exists | Its new home | How |
| --- | --- | --- |
| `MEMORY.md` | Stays where it is, unchanged, as the hot layer. Each `- ` line is also copied into the bank. | `kind: "rule"` when Hill Climber's `RULE` regex matches, else `"world"`. Confidence 0.8. `source: { type: "legacy", file: "MEMORY.md", line, botId }`. `by: "migration"`. `bots: [botId]`. `legacyKey` is the SHA-256 of the bot id plus the normalized line. |
| `USER.md` | Stays a profile file, unchanged. Its lines are also copied into the owner bank, for search and explain. | `kind: "world"`, `source.file: "USER.md"`, sensitivity classified. They are not put in a prompt part, because `USER.md` is already in the prompt. |
| `AGENTS.md`, `IDENTITY.md` | Stay as they are. Not copied, because they describe the bot, not the person. | none |
| Lines in `AGENTS.md` about this computer's tools | Stay in `AGENTS.md`. Hill Climber may propose moving them to `TOOLS.md` with `hill_propose`. | Nothing moves without the owner. |
| The proactive `instructions` string | `PROACTIVE_PREFERENCES.md`, copied once, word for word, under "Tell me about", with a comment that says where it came from (Continuity 1). | The string stays in settings as a backup, and `instructionsMigrated` holds its hash. An older phone that sends `instructions` still works: a changed string is added to the file under the same section. |

Rules:

- **Originals first.** Before anything else, `MEMORY.md`, the 3 profile files and the bot's proactive settings JSON are copied to `memory/<botId>/.premigration/v1/`. These copies are written once and never overwritten.
- **Idempotent.** A line whose `legacyKey` is already in the bank is skipped. A marker file, `memory/<botId>/.migrated.json`, holds `{ version: 1, at, memoryHash, counts }`. If the person has edited `MEMORY.md` since, only its new lines are migrated.
- **Nothing is lost.** Migration only adds files. It never edits or deletes `MEMORY.md`, a profile file or the proactive string. Every line that existed before is still in its original file and in `.premigration/v1/`.
- **Rollback.**
  - Soft: turn off `settings.upkeep` and set `continuityParts` to off (`botkins preferences set continuityParts off`). The five new parts become empty, upkeep stops, and the prompt is what it was before the upgrade. When `PROACTIVE_PREFERENCES.md` is missing, Proactive falls back to the `instructions` string.
  - Hard: delete everything in `memory/<botId>/` except `MEMORY.md`, and delete `memory/@owner/`. Then, if an original file was edited since migration, restore it from `.premigration/v1/`.
- **Downgrade.** An older Botkins ignores the new files and reads `MEMORY.md` as before. Facts learned after the upgrade that reached only the bank are not visible to the older version, but they are still on disk when the newer version comes back.

## 9. What this spec changes in each task's brief

Each task's board brief stands, except where this list changes it. Each task also has a working note that points here.

- **Continuity 1:**
  - `TOOLS.md` and `PROACTIVE_PREFERENCES.md` join `profileFiles` for reading, writing, safety checks and export, but `profileContext()` does not render them. They reach chat turns only as the live parts `tools` (2,048 B) and `preferences` (1,536 B, "Never tell me about" first), and `writeProfile()` does not release sessions for them (5.1).
  - A proactive check gets the whole `PROACTIVE_PREFERENCES.md`, up to 8 KiB.
  - `BUDGET`: 40 and 60 lines.
  - Migration as in section 8: the originals go to `.premigration/v1/`, the string stays as a backup, and `instructionsMigrated` holds its hash.
  - `TOOLS.md` never goes into a bot export file.
  - If Continuity 1 merges with the files in `profileContext()`, Continuity 5 moves them into live parts.
- **Continuity 2:**
  - Path `memory/<botId>/derived/voice-context.md`, 6 KiB.
  - It never holds a `sensitive` entry, and a member's call never gets it.
  - The model is `cheapModel`.
  - It ships its own 5-minute debounced builder, then registers as the `voice-digest` pass once Continuity 4 lands.
  - It is rebuilt on the target after a node-convert move, not carried.
- **Continuity 3:** no storage changes. Voice UI shows no continuity text beyond the bot's name.
- **Continuity 4:** section 7 is the contract.
  - Default cost cap $0.25 per bot per day, priced with `runApiCost`.
  - A chat is substantial at 6 owner messages, 2,000 characters of owner text, or one friction signal. At most 6 quiet-moment runs per bot per day, at least 20 minutes apart.
  - `runId` is a SHA-256 of the pass, scope and window. Promote rolls forward after a crash.
  - It builds `continuityGuard()` and adds the `upkeep` source to Usage.
- **Continuity 5:**
  - Daily logs are `daily/YYYY-MM-DD.jsonl`, not `.md`.
  - The bank has five kinds, including `rule`, under `memory/@owner/bank/`, with `bots` for visibility.
  - Forget and erase follow 4.5.
  - The search index is the `memory_fts` table.
  - It ships the member fix from gap 1 (6.1): no personal parts and no memory tools in chats that are not owner-only.
  - It adds bundle v2 (3.4) for the continuity files.
- **Continuity 6:**
  - Pages are JSONL with an `index.json`. The INDEX and full pages are rendered when asked for.
  - The `people` part is 2,048 B, with lines of at most 80 characters.
  - The tools are `people_read`, `people_search` and `people_update`.
  - Members are never learned about, and the owner cannot override that (6.1).
  - Sharing uses the one host setting `continuityShare` (6.3).
- **Continuity 7:**
  - Files are `alignment/SYNTHESIS.md` (2,048 B, the headings in 5.2) and `alignment/state.json`.
  - Repair records have fixed labels and no chat text (7.6).
  - `dream` runs only on days with owner-only activity.
  - The synthesis is a source of the voice digest.
- **Continuity 8:**
  - Import lives on the bot's page › Memory › Import (desktop and phone), because Settings no longer has a Memory section and an import targets one bot.
  - ZIPs are capped at 100 MiB and 20,000 entries, are parsed in a worker, and are deleted after review.
  - The source is `{ type: "import", importId, provider, file, line }`, at confidence 0.6, rising to 0.8 when the person accepts it.
  - Imports go through `continuityGuard()`.
- **Continuity 9:**
  - Cards store `provenance: { rationale: string, evidence: Source[] }`, using the `tool` source with fetched URLs only.
  - `expiresAt` defaults to 14 days.
  - Taste is written to `derived/feed-taste.md` (1 KiB). It goes into the Feed and Proactive prompts, not chat parts.
  - Retiring an idea is a ledger row, so it can be undone.
- **Continuity 10:**
  - Progress is stored in `goals/<id>/progress.jsonl`. The board item keeps only `progressCount` and `lastProgressAt`.
  - Study state is `goals/<id>/study.json`. Leads are stored in `memory/<botId>/goal-leads.jsonl` and are owner-only.
  - It ships bundle v2 `goals`, and adds `goals` to the conversion snapshot (gap 2).
- **Continuity 11:**
  - Traces go in `memory/<botId>/traces.jsonl` (S18): 1 MiB, 30 days, no evidence text.
  - Background Sync is enforced in `sourceTools()` and in the runner's tool list.
- **Continuity 12:**
  - Metadata lives on the bot record as `bot.learnedSkills[i].measure = { evidence: Source[], proxy, successCriterion, windowDays: 21, reviewAfter, status: "trial" | "kept" | "retired", rationale }`. It does not go in SKILL.md front matter.
    Why: learned skills already live on the bot record and are projected to `.agent-learned-skills/`. Front matter would reach every harness, and the record already travels in bundles.
- **Continuity 13:**
  - The database is `frames/<frameId>.db` (16 MiB), with versions in `frames/<frameId>.versions/v<n>/` and a `live` pointer.
  - It is carried beside the frame in snapshots and bundles, and upkeep never reads it.
- **Continuity 14:**
  - Recipient grants live next to `credential-grants.json` and are owner-device-only.
  - OTP digits stay inside `secure-input.mjs` and are never stored as text or entries.
- **Continuity 15:**
  - Time zones are in `settings.timezones = { home, work }`, and each owner message carries `message.tz`.
  - Location is a sensitive kind, and geofence events carry labels, never coordinates.
  - The location order is as in the brief: stated in chat, then shared in a message, then a fresh phone read, then last seen, then the home address.
- **Continuity 16:** no storage changes and no new prompt parts.
- **Continuity 17:**
  - The discovered device list is a host-only file, `<data>/devices/discovered.json`, kept 30 days.
  - It never goes into a prompt. Only what the owner writes into `TOOLS.md` does.
- **Continuity 18:** in addition to the brief, the gap sweep records, per bot per day:
  - bytes per prompt part, and the whole-context total against 48 KiB,
  - upkeep cost against the cap,
  - promotes, rejects with their reasons, and undos,
  - Hill Climber friction per 100 turns,
  - any sensitive-kind refusal.
  It files one follow-up task for each cap that was hit more than twice.

## 10. Rules for every Continuity task

- Botkins is a product: each feature works for a new user with no hand configuration, and the defaults are safe.
- Desktop and phone ship together. Screens are short grouped lists. Every delete, forget, erase and undo asks for confirmation.
- New saved fields go in the allowlists in `workspace-file.mjs`, or they are lost at restart.
- New Link calls are owner calls with CLI coverage.
- Tests use made-up fixtures only: no real names, messages, health or money.
- Keep CI lean: run the typecheck and the tests for the files you touched, plus `check:gates` for UI work.
