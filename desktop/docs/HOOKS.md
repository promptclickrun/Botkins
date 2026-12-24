# Hooks

A hook runs a shell command on this computer when something happens in a chat: a message is sent, a tool is about to run, a tool finished, the bot ends its turn. Use one to format files after the bot edits them, block edits to files you care about, add context to every message, or send the bot back to work until the tests pass.

Hooks stand on their own. You don't need a plugin. They use the same events and answers as plugin hooks, so a hook written for a plugin works here too.

## Make a hook

- **In the app.** Open **Settings → Hooks** on the computer, or **More → Hooks** on the phone. Choose **New hook**, pick the event, write the command, and choose the bots. **Test** runs it once with a sample event.
- **By asking a bot.** Say what you want, such as "format TypeScript files after every edit". The bot proposes the hook with `hook_add`. You see the whole command, its event, conditions and bots on a card, and nothing is saved until you approve it.
- **From the command line.** `botkins hooks add --name "Format TS" --event postToolUse --tools edit,write --files '*.ts' --command-file format.sh`. See [the terminal guide](terminal.md#hooks).
- **From a Marketplace.** Open **Marketplace → Hooks**, choose a hook, read the command, choose the bots and install it. Installing never runs it.

Only the computer's owner can make, change, test or install hooks, from the computer or the owner's paired phone. Team members can't, and a gadget can only list them.

## Events

| Event | When | What the answer can do |
| --- | --- | --- |
| `sessionStart` | Once when a chat's session opens | Add context before the first message |
| `userPromptSubmitted` | Each message to the bot | Add context, rewrite (`modifiedPrompt`) or block (`decision: "block"`) |
| `preToolUse` | Before each tool call | Change the arguments (`modifiedArgs`), ask you (`permissionDecision: "ask"`) or deny (`"deny"`). It can't allow a call by itself |
| `postToolUse` | After a tool call that worked | Add guidance, replace the result (`modifiedResult`) |
| `postToolUseFailure` | After a tool call that failed | Add guidance |
| `agentStop` | The bot ends its turn | Send it back to work (`decision: "block"`, `reason`), at most 3 times in a row |
| `subagentStart` | The bot starts a subagent | Add context to the subagent's task |
| `subagentStop` | A subagent answers | Rewrite its reply (`modifiedResponse`) |
| `sessionEnd` | The session closes | Nothing |
| `errorOccurred` | A model request fails | Nothing |

`UserPromptSubmit`, `Stop` and other capitalizations are read as these names.

## Conditions

Tool events (`preToolUse`, `postToolUse`, `postToolUseFailure`) can run only for some calls:

- **Tools.** Names or globs, such as `edit`, `write*` or `shell`. Matching ignores case.
- **Files.** Globs, such as `*.ts`, `src/**/*.tsx` or `.env`. A pattern without `/` matches the file name in any folder. Botkins reads the file from the call's `path`, `filePath`, `file_path`, `file`, `paths` or `files` argument, or from the `*** Update File:` lines of a patch.

With both, a call must match a tool and a file. A hook with no conditions runs for every call.

## What a command gets

- **Standard input:** the event as one JSON object. For a tool event: `toolName`, `toolArgs`, `toolCallId`, `workingDirectory`, `chatId`, `botId`, and `toolResult` or `error` after the call.
- **Folder:** the chat's working folder, or the hook's own folder when the chat has none.
- **Environment:** your `PATH`, `HOME`, user and locale, plus `HOOK_DATA` (a folder that the hook keeps across runs), `BOTKINS_HOOK_ID`, `BOTKINS_HOOK_EVENT`, `BOTKINS_CHAT_ID`, `BOTKINS_BOT_ID` and `BOTKINS_HOOK_CHAIN` (see No loops). `BOTKINS_SOCKET` and `BOTKINS_DATA_DIR` point `botkins` at this app, as for a script command. Botkins' own keys, tokens and sockets are never passed. A bot's shell can't add, change, switch on, test or install a hook with `botkins hooks`; it uses the hook tools, which ask you.
- **Answer:** print nothing, or one JSON object on the last line of standard output. Exit with 0. Any other exit code, a timeout or output that isn't JSON is a run that did nothing.
- **Time limit:** 10 seconds by default, from 0.25 to 30.

The command runs with your account's access. Read a hook before you turn it on.

## A formatter example

```sh
node -e 'let d="";process.stdin.on("data",b=>d+=b).on("end",()=>{const a=JSON.parse(d).toolArgs||{};const f=a.path||a.filePath;if(f)require("child_process").spawnSync("npx",["--no-install","prettier","--write",f],{stdio:"ignore"})})'
```

Event `postToolUse`, tools `edit, write, patch`, files `*.ts, *.tsx`.

## History and failures

Each hook keeps its last 50 runs (Botkins' bound on its history file, not on how often it runs): the outcome (Ran, Failed, Timed out, Couldn't start, Skipped), the event, the chat, the tool, how long it took and what its answer did. A failed run keeps the last 1,000 characters of its error output. Any saved credential or active secret in it is replaced by `[redacted]` before it's saved or shown. If Botkins can't read the secrets, the error is withheld.

## Safety rules

- **Each hook runs once per event.** Plugin hooks run first, then standalone hooks, in the order you added them. A change one makes (a rewritten message or changed arguments) is passed to the next. A denied call stops there.
- **No loops, no quotas.** A hook runs for every event it matches, however many, in every chat, and parallel tool calls each run it. A hook gets `BOTKINS_HOOK_CHAIN`, a token that is good only while it runs. A message it sends with `botkins chat` (which finds this app through `BOTKINS_SOCKET`) passes the token on, and the turn that message starts doesn't run that hook again (or any hook that led to it). That message is never merged with others in the queue. Every other hook still runs there. That skip shows as Skipped in the hook's history. A guard (`preToolUse`) skipped this way denies the call.
- **A limit on keeping a turn going.** An `agentStop` hook can send the bot back to work 3 times in a row. All hooks and plugins together can do it 6 times in one turn. Botkins says so in the turn's activity when it stops one.
- **A failing hook doesn't decide.** A standalone `preToolUse` hook that fails, times out or prints no JSON doesn't deny the call. (A plugin's failing `preToolUse` hook still denies, as before.) When Botkins itself holds a `preToolUse` hook back (its own message started the turn, or secrets it can't read), the call is denied, so a guard is never silently skipped.
- **Changes apply at once.** A hook you switch off, remove, take from a bot or change stops running in open sessions immediately. A changed command runs from the next turn.
- **Not in turns nobody watches by bots.** Bots can't propose or test hooks in routines, tasks, workflow runs or panel refreshes. Hooks you made do run in those turns, as plugin hooks do.
- **Not for outside agents.** A turn for an external agent runs no hooks, as it runs no plugins. Background work that uses tools (sweeps, retros) runs them as plugin hooks run there.

## Where hooks run

Botkins has one harness, and your hooks run on it as plugin hooks do. What runs depends on the chat's model:

| Model | Hooks |
| --- | --- |
| ChatGPT, Claude and GitHub Copilot plans, OpenCode, OpenRouter, Azure Foundry and OpenAI-compatible endpoints | All events |
| Grok, Kiro, Antigravity and fx | Only `subagentStart` and `subagentStop`, around Botkins' own subagents |
| Codex with an OpenAI API key, Amazon Bedrock or Google Cloud | Only `subagentStart` and `subagentStop`, around Botkins' own subagents |

The models in the last two rows come with a program that runs its own conversation, so Botkins has no point at which to run the other events. Don't rely on a `preToolUse` guard there.

`subagentStart` and `subagentStop` run around Botkins' own subagents (`subagent_run`) with every model. A subagent's session runs the other events with its `agentId`, and no session events of its own. A turn without plugin access, such as an outside agent's, runs no hooks.

## Share a hook in a Marketplace

A Marketplace catalog in format version 2 can list hooks next to skills, packs and templates. Add a `hooks` entry in `.github/plugin/marketplace.json`:

```json
{
  "name": "format-typescript",
  "version": "1.0.0",
  "source": "./hooks/format-typescript.json",
  "summary": "Run Prettier on a TypeScript file after the bot edits it.",
  "category": "development",
  "author": "Your name",
  "license": "MIT"
}
```

`name` uses lowercase letters, numbers and dashes. `source` must be `./hooks/<name>.json`. The file is:

```json
{
  "format": "botkins.hook",
  "version": 1,
  "name": "Format TypeScript",
  "description": "Prettier on each edited .ts or .tsx file.",
  "event": "postToolUse",
  "conditions": { "tools": ["edit", "write", "patch"], "files": ["*.ts", "*.tsx"] },
  "command": "…",
  "timeoutSec": 20
}
```

Only these keys are read. A file with other keys, a command with hidden characters, or an event Botkins doesn't have is refused. The person who installs chooses the bots. Botkins reads the file at the catalog's commit, shows the command whole, and installs exactly what was shown, even if the catalog changes after the review. A working example is in [`test/fixtures/hook-marketplace`](../test/fixtures/hook-marketplace).

## For developers

The host is written in Rust: hooks are in `rust/crates/bk-plugins/src/hooks.rs`, and the harness runs them in `rust/crates/bk-next/src/asks.rs`. The files below are the frozen JavaScript host that it follows.

- Store and runner: `desktop/hooks.mjs`. Hooks are saved in `hooks.json`, runs in `hook-runs.jsonl`, and each hook's folder in `.botkins-hook-data/` in the workspace folder.
- The command runs through `runHookProcess` and its answer is read by `parseHookOutput` in `desktop/plugin-runtime.mjs`, the same code plugin hooks use.
- `combineHooks` joins a turn's plugin and standalone handlers in `Workspace.openSession`, so every harness gets one set.
- Bot tools: `desktop/hook-tools.mjs` (family `hooks`, owner only, never in unattended turns).
- Link calls (`hooks-v1`): `hooks.list`, `hooks.create`, `hooks.update`, `hooks.setEnabled`, `hooks.remove`, `hooks.test`, `hooks.runs`. Marketplace (`hooks-market-v1`): `market.hookPreview`, `market.hookInstall`. Shared client types: `src/shared/hooks.ts`.
- Tests never run a person's hook. They use fixture commands in temporary folders or replace `Hooks.run`: `test/hooks.test.mjs`, `test/hook-tools.test.mjs`, `test/hooks-workspace.test.mjs`, `test/hooks-market.test.mjs`.
