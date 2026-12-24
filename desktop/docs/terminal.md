# Run Botkins from a terminal

The terminal host runs Botkins as a service. You install, configure and operate it with the `botkins` command. A paired phone can use your bots and, on Linux, view and control a private desktop.

It runs on Linux (x64 and ARM64, with systemd), on Macs with Apple silicon and in Docker. 0.18.2 was the last version for Intel Macs. A small virtual machine with 1 vCPU and 1 GB of memory is sufficient.

- [Install](#install)
- [Connect an external agent](#connect-an-external-agent)
- [Sign a model provider in](#sign-a-model-provider-in)
- [Make a bot and talk to it](#make-a-bot-and-talk-to-it)
- [Use an optional profile](#use-an-optional-profile)
- [Run as a Node Host](#run-as-a-node-host)
- [Pair a phone](#pair-a-phone)
- [Configure the host](#configure-the-host)
- [Operate the service](#operate-the-service)
- [The dashboard](#the-dashboard)
- [Update](#update)
- [Docker](#docker)
- [Scripts and JSON](#scripts-and-json)
- [Security model](#security-model)
- [What stays in the desktop app](#what-stays-in-the-desktop-app)
- [Troubleshooting](#troubleshooting)
- [Uninstall](#uninstall)

## Install

### Linux, for the whole computer

Run the installer as root:

```sh
curl -fsSL https://github.com/promptclickrun/Botkins/releases/latest/download/install.sh | sudo sh
```

The installer does these things:

1. It downloads the release for your system and its signed checksums.
2. It checks the signature against the Botkins release key. Then it checks the checksum of the download. If a check fails, it installs nothing.
3. It uses Node.js 24 from the computer. If the computer has no Node.js 24, it downloads one for Botkins only.
4. It puts the program in `/opt/botkins` and the command in `/usr/local/bin/botkins`.
5. It creates the user `botkins` and the data folder `/var/lib/botkins`.
6. It installs a systemd unit and starts the service.

The signature check uses GnuPG. If GnuPG is not installed, install it first (`apt-get install -y gnupg` on Debian and Ubuntu).

The folder `/opt/botkins` and each folder above it must belong to root. Only root can have permission to write to them. An update installs a new version only into such a folder, because root runs what is in it. The installer makes the same check before it installs. If a folder is not correct, the installer stops, names the folder and prints the commands that correct it. Some cloud images make `/opt` writable for all users.

To pass options to the installer, put them after `sh -s --`:

```sh
curl -fsSL https://github.com/promptclickrun/Botkins/releases/latest/download/install.sh | sudo sh -s -- --version 0.17.0
```

| Option | Effect |
|---|---|
| `--user` | Install for your user only, without root. |
| `--version <x.y.z>` | Install this release. |
| `--no-service` | Install the program only. |
| `--no-start` | Install the service, but do not start it. |
| `--screen` | Prefer a private Linux desktop even when the service already has a personal X11 display. |
| `--no-screen` | Skip desktop provisioning and disable private desktop startup for this service. |
| `--bundle-node` | Download Node.js for Botkins although the computer has one. |
| `--checksum-only` | Skip the signature check. The checksum check stays. |

### Linux, for one user

Run the installer without root, or with `--user`:

```sh
curl -fsSL https://github.com/promptclickrun/Botkins/releases/latest/download/install.sh | sh -s -- --user
```

The program goes to `~/.local/share/botkins-terminal`, the command to `~/.local/bin/botkins` and the data to `~/.local/share/botkins`. The service is a `systemctl --user` unit. The installer turns lingering on, so the service runs while you are signed out. If your system refuses that, the installer prints the command to run as root.

### macOS

You need a Mac with Apple silicon. On an Intel Mac, the installer says that 0.18.2 was the last version for Intel Macs, and changes nothing. `--version 0.18.2` installs that one.

Run the same installer. Without `sudo`, it installs a LaunchAgent that runs in your session. With `sudo`, it installs a LaunchDaemon that starts with the Mac and runs as your user.

```sh
curl -fsSL https://github.com/promptclickrun/Botkins/releases/latest/download/install.sh | sh
```

The data folder is `~/Library/Application Support/Botkins Terminal`. It is not the folder of the desktop app, so the two can be on one Mac. Give the terminal host its own port if the desktop app also has phone access on (`botkins config set link.port 47611`).

### From a checkout

Use this to try the terminal host without an installation.

```sh
cd desktop
npm ci --omit=dev
node cli/botkins.mjs serve
```

`serve` runs the service in the foreground. Open a second terminal for the other commands. To keep this copy running as a service, run `node cli/botkins.mjs service install`.

### Check the installation

```sh
sudo botkins status
sudo botkins doctor
```

`doctor` checks Node.js, the permissions of the data folder, the configuration and the control socket. It also checks the port of the phone link, the relay and each model provider. It prints a fix for each problem.

For an installation for the whole computer, run `botkins` with `sudo`. The command then changes to the `botkins` user before it does anything. Only `botkins service` and `botkins update` stay root.

## Sign a model provider in

A bot uses a model from a provider: GitHub Copilot, Codex (ChatGPT), Claude Code, OpenCode, an agent that speaks ACP, or an endpoint that takes a key (OpenRouter, Azure Foundry, an OpenAI endpoint). Each provider signs in to your own account or key. You do not need a browser on the host.

```sh
botkins providers list
botkins providers login <provider>
```

GitHub Copilot is part of Botkins. For a provider that uses a separate command, the host checks existing copies before it offers installation. The host account can differ from your terminal account. A working command may still need `botkins providers login <provider>`.

### Choose a provider command

```sh
botkins providers command codex --json
botkins providers command codex --path /opt/tools/bin/codex
botkins providers command codex --auto
botkins providers install codex
```

The first command scans again. It lists paths, versions, sources and any startup problems. Botkins checks the service and login paths, package manager locations, version managers and supported app folders. A path set by the host environment takes precedence. A path you choose stays selected even if the file disappears. Use `--auto` to clear that choice. Only select programs you trust. Botkins runs the command to check it.

Install runs only if the command is missing. Repair a broken copy or choose another one. An app's copy stays under that app's control. On macOS, Botkins checks the Codex helper inside ChatGPT without opening the app. It uses that copy only if it starts independently and supports device sign-in. Otherwise, choose a standalone Codex CLI. The phone and desktop show the same choices under Model providers. For Pi, use Harness.

### Use a command outside Botkins

```sh
botkins providers command codex --enable user
botkins providers command codex --disable user
```

`user` means the account running the host. Botkins adds a shortcut in an existing search path, not a second install. It does not edit shell profiles, the Windows registry or other commands. `--disable` removes only the shortcut. Open a new terminal after a change. Desktop apps may need a new login. A Mac app opened from the Dock or Finder may not use your shell path.

On Linux and macOS, the host account must own its home and shortcut folders. Other accounts must not have write access to them. Bundled Pi runs inside Botkins without a separate Node.js installation. For a shortcut, Botkins checks that a separate Node.js can start Pi and saves that runtime's path in the shortcut.

On Linux and macOS, use `--enable system` or `--disable system` for all accounts. This requires an already privileged host, a protected `/usr/local/bin` and a target and runtime that other accounts cannot change. Botkins does not elevate permissions. Windows offers user access only. Changes require confirmation. With no terminal, give `--yes` with the specific change.

`login` runs the sign-in of the provider on the host and tells you what to do on another device:

| Provider | Sign-in without `--token` |
|---|---|
| `copilot` | A one-time code. Type it at `github.com/login/device` on any device. |
| `codex` | A one-time code (the device sign-in of Codex). |
| `claude` | The sign-in of Claude Code: a page to open, and a code to paste. |
| `opencode` | The page of the model service. Add `--service <id>`. |
| ACP agents | The sign-in command of the agent, passed through your terminal. |

If that sign-in does not work on your host, use a token that you made on another computer:

```sh
botkins providers login claude --token
```

| Provider | Token for `--token` |
|---|---|
| `copilot` | A GitHub token that can use Copilot, for example from `gh auth token`. |
| `codex` | An OpenAI API key, or a ChatGPT access token. |
| `claude` | The token from `claude setup-token`, or an Anthropic API key. |
| `opencode` | The API key of the model service. Add `--service <id>`. |

`--token` never takes the token from the command line, because other users can see a command line. Type the token at the prompt, where it does not show. In a script, pipe it in:

```sh
printenv CLAUDE_TOKEN | botkins providers login claude --token
```

Botkins keeps a pasted Claude or Copilot token in its credential vault and gives it to the tool when the tool starts. Codex and OpenCode keep their own. A new token replaces the one that Botkins keeps, and the old one is lost, so that asks first; with no terminal it needs `--yes`.

### OpenRouter, Azure Foundry and an OpenAI endpoint

These three answer on a key and have no program or sign-in page. They are off until a key and settings are complete, and then they switch on by themselves. A bot's turn on one of their models runs in a harness (Botkins, Pi, or the Copilot runtime; `botkins preferences harnesses`), which sends its requests to a gateway on this computer. The gateway adds your key. The key stays in the vault and never reaches the harness, the log or a `--json` answer.

| Provider | Key | Settings (`botkins providers set`) |
|---|---|---|
| `openrouter` | An OpenRouter key (`sk-or-…`), made at openrouter.ai/keys. | None. Its models are those on OpenRouter that can call tools. |
| `foundry` | The key of your Azure resource. | `--endpoint` (the resource's address, for example `https://NAME.services.ai.azure.com`, `https://NAME.openai.azure.com` or `https://NAME.cognitiveservices.azure.com`; kept as `<address>/openai/v1`), `--api-version` (only for an older route; not sent when empty) and `--model` for each deployment. |
| `openai-api` | An API key. A server on this computer or your own network needs none. | `--base-url` (https; http only for `localhost`, a private address or a `.local` name), `--api responses` or `completions` (the usual is `responses`), and `--model` for models that the server's own list (`GET /models`) does not show. |

```sh
botkins providers set foundry --endpoint https://NAME.cognitiveservices.azure.com --model DeepSeek-V4-Pro --model o-x=responses
printenv AZURE_KEY | botkins providers login foundry
botkins providers set openai-api --base-url http://localhost:11434/v1 --model llama3.3
```

- **`providers set` changes only what you give.** `--model <id>[=<api>]` can be given again for each model and replaces the whole list; `--model-name <id>=<name>` names one of them; `--clear-models` empties the list. A model speaks Chat Completions unless you give `=responses` (or the provider's `--api`, for an OpenAI endpoint). At most 50 models; an id has letters, digits and `. _ : / @ + -` (a deployment's name is allowed as it is).
- **A key goes to the address that is set.** So changing the address while a key is kept shows where the key will go and asks first (`--yes` with no terminal). Set the address first and the key after, and nothing is asked.
- **`providers login <provider>` takes the key** from a hidden question or standard input (it is `--token` for these without saying so). `providers logout` removes the key and keeps the settings. `providers list` says what is still missing. `providers list --json` has `keyed` with the settings, whether a key is kept and what is missing; never the key.
- **A scratch copy** (a data folder of its own, `botkins --data-dir <folder>` or `BOTKINS_DATA_DIR`) keeps the settings in `<folder>/data/keyed/<provider>.json` and the key in that folder's own vault, apart from any other Botkins.

To sign a provider out, run `botkins providers logout <provider>`. It removes the token that Botkins keeps and the provider's own sign-in, so it asks first; with no terminal it needs `--yes`. If the system keychain refuses to remove a shared Copilot login, Botkins disconnects from it locally. That choice survives a host restart. Other apps can still use the shared login. To see the models, run `botkins models`.

`botkins models --speed fast` sets the global speed. Add `--bot <bot>` or `--chat <id>` to override it. Choose `off`, `fast`, or `ultrafast`, or use `inherit` to clear a bot or chat override. A chat’s explicit choice wins over its bot’s choice, including Off. Fast and Ultrafast use your plan allowance much faster. Models that cannot use the requested speed run at standard speed.

### From the Botkins phone app

A paired phone does all of this too, from the provider's page in Settings › Models. It shows the code with a button that copies it and opens the page on the phone, asks for a code when the tool waits for one, takes a pasted token, and signs a provider out. When a provider's tool is missing, **Install on your computer** runs the install command that the provider names (for example `npm install -g @openai/codex`, which goes to `~/.npm-global` of the `botkins` user, so it needs no root). Only the owner's phone can do this. A sign-in started on the phone and one started in a terminal are the same kind, so a second one for the same provider waits until the first ends.

## Update a model provider

Run `botkins providers list --refresh` to check versions and available updates. To update GitHub Copilot without updating Botkins, run:

```sh
botkins providers update copilot
```

Review the plan and confirm. Without an interactive terminal, add `--yes`. Botkins waits for the provider to become idle, then installs the update, restarts the provider and refreshes its models. Concurrent requests for the same provider share one update.

Botkins manages a separate copy of `@microsoft/copilot-sdk` on each host. It checks the npm registry for stable releases in the same major version as the bundled SDK. It does not install anything globally or change your Copilot CLI. If the updated SDK fails to start, Botkins falls back to the bundled SDK.

The SDK runs the Copilot CLI. A new model may need a newer CLI even when the SDK is current. Botkins checks both versions and updates whichever needs it. It uses the newest compatible CLI it finds on this computer or in its own data folder, with the SDK's bundled runtime as a fallback. Updates go only into Botkins' data folder. If the new runtime fails verification, the previous client stays active.

Botkins uses stable releases by default. To include prerelease runtimes, opt in once:

```sh
botkins providers update copilot --channel prerelease
```

Botkins remembers the channel. If both channels offer the same release, the prerelease channel prefers the preview. For example, it chooses `1.0.129-5` over `1.0.129`. It never chooses a preview of an older release.

If the preview fails to download or start, Botkins keeps the working runtime and your prerelease choice. Run `botkins providers update copilot` to retry.

Run the command with `--channel stable` to switch back. If the only stable release is older, Botkins keeps the current runtime. Run `botkins providers list --refresh` to see the active version, its source, the selected channel and any fallback reason.

On desktop or the owner's paired phone, open **Settings → Model providers → GitHub Copilot**. It shows the SDK version, the runtime version, where the runtime comes from and its channel. Choose **Install when idle** to install available updates, or turn on **Prerelease runtimes** to opt in. If you see **Updates with Botkins**, update Botkins on that host first.

Use `botkins providers update codex` for the Codex CLI. To install all available updates that Botkins can apply to enabled providers, run `botkins providers update --all`.

## Make a bot and talk to it

Set `chatDisplay.realtimeReactions` to `off` to deliver emoji reactions with your next message. The default is `on`.

```sh
botkins bots add "Nova" --role "Research partner" --instructions "Find sources. Say what is evidence and what is a guess."
botkins bots list
botkins chat Nova
```

`chat` opens a prompt. Type a message and press Enter. Press Ctrl-C to stop a reply. Press Ctrl-D, or type `/quit`, to leave. If the bot asks for an approval, the prompt asks you.

To send one message from a script, use `-m`:

```sh
botkins chat Nova -m "Summarize the notes in the wiki." --json
```

When an agent outside Botkins runs that command for you, set an identity on its host first, so the bot and the chat know it was the agent and not you: see "Write as an agent, not as you" below.

Other commands for bots:

- `botkins bots edit <bot>` opens the bot in your editor. With `--name`, `--role`, `--instructions`, `--instructions-file` or `--model`, it changes that field directly. `--reading-provider`, `--reading-model`, `--reading-voice`, `--reading-speed`, `--live-provider`, `--live-model` and `--live-voice` give the bot a voice of its own over Settings › Voice (only what you name changes; an empty value goes back to Settings), and `--same-voice` takes it away. Keys stay in Settings › Voice.
- `botkins bots remove <bot>` removes a bot and its chats.
- `botkins routines list`, `run`, `pause` and `resume` operate the routines of your bots.
- `botkins plugins` installs and manages plugins. See "Plugins" below.

Every other part of the workspace has commands too: chats, routines, projects, tasks, the wiki, preferences, credentials, voice, spaces, sharing and the team. See "The rest of the workspace" below. A paired phone does the same things. Only a few steps need a person at the app: see "What stays in the desktop app".

## Tools and skills

A **tool** is something a bot can call. One that you add is an MCP server: a program that this computer starts, or a web address. A **skill** is a set of instructions that a bot reads when a task needs them.

**Choose who gets a new item.** With no flags, a bot's shell installs it only for the calling bot (`BOTKINS_BOT_ID`). In a terminal with no bot context you must choose. Repeat `--bot <name|id>` for the exact list. The caller gets it only if listed. `--all-bots` includes every current and future bot. Do not combine these options. Use IDs from `botkins bots list` if names repeat. A missing or ambiguous bot stops the whole install.

New bots start without your shared skills, custom tools or plugins unless you chose **All bots**. Choosing every bot by name does not include future bots. Older installs without a recorded choice keep working for existing bots. You can turn them on for a new bot in its settings. Built-in capabilities and skills from the bot's template still work.

This applies to `skills add`, `install`, `upload` and `add-folder`, `tools add`, `connect` and `import`, and `marketplace install` for skills and packs. Place the options before `--` and keep them on retries. In Settings, choose one or more bots under **Use for**, or choose **All bots**. Replacing an existing skill or updating a server keeps its assignments. Use the bot's own switches to change them later.

If a bot has a learned, template or private Market skill with the same name, `botkins bots skills` controls that copy. Renaming the shared skill keeps its own assignments. Retiring or removing the private copy reveals the shared one only if that bot has access.

```sh
botkins tools add files --bot Nova --command npx --env API_KEY -- -y @example/files-mcp
botkins tools add search --bot Nova --bot Pip --url https://mcp.example.com/v1 --header Authorization
botkins tools add legacy --all-bots --url https://mcp.example.com/sse --sse
botkins tools import servers.json --bot Pip
botkins tools list
botkins tools test files
botkins skills add weekly-report --bot Nova --description "Use for the Friday report." --instructions-file report.md
botkins skills upload notes.md --bot Nova --bot Pip
botkins skills add-folder ./reports --all-bots
botkins bots tools Nova --off search
botkins bots tools list Nova
botkins bots tools set Nova phone off
botkins bots tools set Nova active_work deferred
botkins bots tools set Nova work_interject deferred
botkins bots skills Nova --off weekly-report
```

**Live Teamwork** is opt-in per bot. Enable `active_work` alone to let Nova see eligible teammates working on this computer. It can filter by bot, project or topic using shared labels only. Add `work_interject` to let Nova send an update as itself. Both tools require Teamwork. Setting the family to Off blocks both. Each bot needs access to the project.

Ask in a private chat, for example, “Tell Scout to include the invoice in the Migration review.” Nova should ask which run you mean if several match. Only your own private turns that you started and running board tasks Nova can update are eligible. The handle is valid for that run only. Botkins, Copilot and native Codex can accept updates for the next safe step without stopping a tool. Accepted does not confirm the bot read the message. Unsupported or ended turns get nothing, including on their next turn. `botkins chats messages <chat> --json` identifies the sender in `from`.

Use `--sse` only for servers that use the older MCP SSE transport. Pi connects through a local Botkins adapter, under the configured server name and the same per-call approval rules. This does not change how you configure the server on a paired phone.

- **A program's own arguments come last, after `--`.** Thus an argument can start with a dash, and no word of the program is taken as an option of Botkins. `--yes` has no short form in these commands: `-y` is `npx`'s own.
- **A value is never a word on the command line.** Name each environment value or header (`--env API_KEY`, `--header Authorization`). The command then asks for each value and does not show what you type. From a script, give the values in a JSON file: `--secrets values.json`, or `--secrets -` to read the file from standard input. The file is `{ "env": { "API_KEY": "…" }, "headers": { "Authorization": "…" }, "clientSecret": "…" }`. No command prints a value: `botkins tools show` gives the names that have one.
- **A tool that is a program is shown before it starts.** `tools add`, `tools enable`, `tools import`, `tools test` of a tool that is off, and a `tools edit` that changes the program, its arguments, its folder or its environment values print what will start: the exact line, the folder, and the names of the environment values. Then they ask. With no terminal they fail and name `--yes`. The block is printed on standard error with `--yes` and with `--json` too, and the JSON answer has the same (`runs`, `cwd`, `env`, and `starts` for an import).
- The line is what Botkins starts. The program is found on the `PATH` of the service, which may not be the `PATH` of your terminal, and a folder that does not exist is left out.
- A name is a name. `--env API_KEY=…` and `--header "Authorization: Bearer …"` are refused, and the word is not repeated.
- When you change the program, its arguments or the web address, give the stored values again. A value goes only where you sent it.
- `botkins tools import <file>` adds the tools of a JSON file, such as another app's MCP settings (`{ "mcpServers": { … } }`). It shows each tool of the file first, a web address too, and one yes adds what it showed. A tool whose name is taken is left out.
- `botkins tools test <tool>` ends with exit code 1 when the tool did not connect.
- **A tool on the web that signs in is signed in from a terminal too.** `botkins tools sign-in <tool>` prints a page, and says what the sign-in is for and where the page is: `Sign in to <tool>, on login.example.com.` The host is the host of the first page only, as the service made it. Many sign-in pages send the browser on to another host. So the host is something to check, not a promise. Open the page on any device and sign in there. Then the browser goes to an address that starts with `http://127.0.0.1`. On another device than the host that page does not load. This is expected. Copy the whole address from the browser's address bar and paste it into the terminal. It is not shown when you paste it, because it holds a code. Paste only the address that your own browser was sent to, from a page that you opened from this output. The command then says which account the sign-in server names, if it names one, and that the tool is signed in. `botkins tools sign-in <tool> --cancel` ends a sign-in that is open. `botkins tools sign-out <tool>` forgets a sign-in. A tool that is a program has no sign-in: it gets its environment values (`botkins tools edit`).
- **With no terminal, the sign-in has two steps.** `botkins tools sign-in <tool> --start` prints the page (`open`), the host of the page (`host`), the start of the address to look for (`back`), the minutes that the sign-in waits (`minutes`) and the command for the next step (`next`). It leaves the sign-in open. `botkins tools sign-in <tool> --finish` reads the pasted address from standard input and waits for the end. The address is read from standard input, and never given as a word of the command line, because it holds a code. The plain form with no terminal and no flag is refused, and the sentence names `--start` and `--finish`.
- **Direct HTTP MCP proxy in Botkins and Pi.** Botkins proxies both OAuth and static-header Streamable HTTP MCP servers through a host-only loopback relay without restarting the harness, stripping upstream `headers` from Pi's run config so credentials stay in the host process. A tool from an enabled plugin uses that plugin's own sign-in, only for bots allowed to use it. Each `tools/call` needs Botkins' approval for the exact tool and arguments after any plugin hook changes them, plus Origin and Host checks on the relay. The host uses the approval once; Stop, steering or the end of the turn clears it. If a tool call is rejected or its response is interrupted, Botkins does not resend it: check whether it took effect before trying again. If an OAuth server requires more access, use its existing sign-in controls on the computer, paired phone or CLI. A cancelled browser sign-in does not authorize the tool. Completing a browser sign-in reconnects the harness; chat history stays. Legacy SSE transport uses Pi's SSE adapter instead of the HTTP relay.
- **MCP exposure in Pi.** Each MCP server defaults to `direct` exposure. Set a server's default with `botkins tools edit <tool> --exposure <direct|deferred|codemode>` (or on `tools add`), and override per bot with `botkins bots tools <bot> --exposure <tool>=<direct|deferred|codemode|default>`.
- **How the pasted address is checked.** It must be the address that this sign-in named (the same place and the same path), with the `state` of this sign-in. The name of the sign-in server in it (`iss`) is checked when the server gives one, and a server that says it gives one must give it. The code works one time, and only with a secret that this computer made for this sign-in (PKCE). The sign-in waits for 10 minutes.
- **What is refused, and what ends the sign-in.** The command turns away an address of another place or path, an address with another `state` or none, an address with no code, text that is no address, and more than 8000 characters. It says why, and the sentence never repeats the address. The sign-in stays open: run `--finish` again with the right address (the error has the code `BAD_ADDRESS`). Three answers end the sign-in. An address with `error=access_denied` ends it as cancelled. An address with another error from the server ends it with that error. An answer in which the server names itself wrongly (`iss`) ends it too, and the code in it is never sent. The sentence then says that the sign-in is over and to start again. With no sign-in open, `--finish` is refused (the code `NO_SIGN_IN`) and says to start one. A sign-in that has its answer already refuses a second address (the code `ANSWERED`) and says to look at the result with `botkins tools show <tool>`.
- **The page is the key to the sign-in.** Anyone who opens the page can sign in at the provider with an account of their own. The provider then sends that browser to the return address with a code that fits the page. Whoever gives that address to `--finish` signs the tool in as that account. A bot with a browser tool and an account of its own can do all of this alone, and a person can be talked into pasting an address that "did not load". So open only a page from your own command's output. Paste only the address that your own browser was sent to. Read which account the last lines name.
- **Which account.** When the sign-in server's answer has an `id_token`, the command reads its `email` (the first 120 characters, without checking the signature) and prints `The sign-in server says that the account is "<email>".` The email is in quotes, and the words are the server's own. No other word is used. A name or a user name is chosen by whoever owns the account, so it can say anything, even the name of somebody else. When the answer has no `email`, the command prints `Botkins cannot tell which account this is. Check it at <host>.` The host there is the host of the first page only, so check the account at the sign-in server itself. Botkins asks no other server for it and does not keep the id token. The `--json` result has `account` only when there is an email, and `host`, and `again`.
- **A sign-in that replaces another.** When a sign-in was there before, the last line is `Signed in to <tool> again. This replaces the sign-in that was there.` and the log has `signed in again`.
- **Cancel.** `--cancel`, Ctrl-C and a hang-up of the terminal end the sign-in in any state: while it waits for the address, and also after the address was taken, while the token request is out. Nothing is written then, and an earlier sign-in stays. When the sign-in was done before the cancel came, `--cancel` says so (`finished: true` in `--json`) and does not say that it ended the sign-in.
- **`--no-input`.** With `--no-input` the command never asks a question, even at a terminal. The plain form fails at once and names the two steps. `--finish` reads the address from standard input when that is not a terminal. When it is a terminal, `--finish` fails at once and gives the example `botkins tools sign-in <tool> --finish < address.txt`. A pipe that is never closed makes `--finish` wait.
- **One port.** A sign-in that waits holds one port on this computer for up to 10 minutes. A tool that can use another port does so when its port is held: the port of a client that Botkins kept for this tool, or else one that the system gives. A tool that cannot (it has an approved client with a fixed return address, or a client ID that a person entered) takes the port in one of two ways. If the sign-in that holds the port is one that nobody follows (a `--start` that waits for its address, or a command that went away), the new sign-in ends it and takes the port. The ended sign-in says `This sign-in was ended: a sign-in to another tool needed its port. Start it again.` If a person follows the holder at that moment (a terminal reads it, the address is being given, or it is a sign-in in the window), the new sign-in is refused: `Another sign-in (to <tool>) is open on this computer and holds the port. Finish it or cancel it, then try again.` When another program holds the port, and the tool cannot use another one, the sentence says `Close what is using it and try again.` A client that Botkins registered for a sign-in that was then cancelled or timed out is kept, with no token, and the next sign-in to the same tool with the same return address uses it again.
- **One sign-in at a time for a tool.** The plain form (at a terminal) follows its sign-in. A second `tools sign-in` for a tool whose sign-in somebody follows is refused. One that nobody follows any more (the command went away, and nobody has read its sign-in for 45 seconds) is ended, and the new one takes its place. `--start` is different. It leaves the sign-in open for `--finish`, and nobody follows it on purpose, so nothing takes it over. A second `--start` for the same tool does not start a new sign-in. It gives the same page and the same `back` again, with `already: true` in `--json`. In text, its first line says that the sign-in is already open and how many minutes it stays open. The plain form is refused while such a sign-in is open, and the sentence names `--finish` and `--cancel`. `--cancel` ends the sign-in, and a new `--start` then makes a new page. While a terminal's sign-in for a tool is open (up to ten minutes), the window and the phone cannot start a sign-in for that same tool, and `--cancel` ends it. A sign-in for another tool is not held back by it (see "One port").
- **When the browser is on the host itself.** The sign-in can end with no pasted address, because the browser reaches the address on the computer by itself. The plain form then closes its question, drops what you typed, says that the tool is signed in, and ends with exit code 0.
- **The log has one line for a sign-in that is done.** It names the tool and says `signed in`, or `signed in again` when the sign-in replaces one: `Changed from the command line: tools.signIn words (signed in)`. A sign-in that is started, cancelled, turned away or timed out leaves no line. The name is the service's own record of the tool, never a word that the caller typed. Neither the page nor the pasted address nor its code is in the log or in the workspace's file.
- `botkins tools catalog [--category <id>]` lists the apps you can add without typing an address. `botkins tools connect <id>` adds one: an app that signs in with a browser is signed in next with `botkins tools sign-in`; a key is asked for without showing it, or read with `--secrets <path>` (`{ "key": "value" }`, `-` for standard input); an app that is a program shows the exact line that will run and needs your yes (`--yes` with no terminal). Run it again with `--secrets` to give an app a new key.
- `botkins skills add-script <name> --description <text> (--script <text> | --script-file <path>) [--hint <text>] [--options <json>]` makes a script command: a slash command that runs a script on this computer with no model (`/name some words` in any chat). It shows the whole script and its revision (a hash of the name, description and script) first, and asks; with no terminal, read it with no flag (exit code 2), show it to the person, and run the command again with `--yes --revision <the revision>`: the yes is for that script only, and the service refuses a revision that is not the script's. The same holds for the socket call (`skills.saveScript` needs `{ agreed: true, revision }`, and `skills.review` gives the revision). Typing a script command through `botkins chat <bot> -m "/name words"` (or `chat.send`) shows the command and its words and asks too, and with no terminal needs `--yes`: the words after the name are a bot's to choose. A script runs without Botkins' own secrets or the usual credential variables (names with TOKEN, SECRET, PASSWORD, API_KEY and the like, and every BOTKINS_ variable but BOTKINS_SOCKET and BOTKINS_DATA_DIR). The words after the name reach the script in `$BOTKINS_ARGS` and on standard input. No bot is offered it as a skill. A routine whose prompt is `/name words`, or a task whose details (else title) are, runs the script with no model and its output is the result. So `botkins routines add|edit|duplicate` and `botkins tasks add|edit|move|start` show the command, its words and its script when they save or start one, and ask; with no terminal they need `--yes`. At the socket those calls carry `{ "agreed": true }` as the last argument once the person agreed (`routines.add` also takes `fastSchedule`), and are refused with the code `NEEDS_SCRIPT_YES` and the text to show without it. A team member whose role may use skills can run one by typing it; only the owner adds, changes or removes one. `botkins skills show <name>` prints the script. `--hint` (what to type after the name) and `--options` (a JSON list of subcommands, `{name, description, hint, options}`, up to 3 levels) are what the "/" menu suggests; a change that gives neither keeps the ones it has, and `--options '[]'` removes them. The revision covers them too; the script's SHA-256 pin is of the script alone.
- `botkins skills upload <file>` imports Markdown or a zip and enables each skill.
- `botkins skills edit`, `remove`, `enable` and `disable` change a skill. `botkins skills add-folder <path> --bot Nova` copies one skill or links a folder of skills. A copied skill keeps the name in `SKILL.md`. Without a name, `Weekly Report` becomes `weekly-report`. A linked skill uses the folder's bot selection when it first becomes available, even if another copy previously took precedence. Later per-bot changes stick while the same folder supplies the skill.
- Choose a folder in your home folder or on a connected disk. `botkins folders` lists the available locations. On a server, copy the folder there first. A plugin folder is not taken as a folder of skills, because a plugin can run commands.
- **A skill's header and the question.** A skill is a folder with a `SKILL.md`, and that file has a header with the skill's `name` and `description`. A header can have more keys. In other tools, `allowed-tools` lets a skill use tools with no question, and `hooks` or `mcp-servers` start programs. In Botkins a skill's header does none of that: Botkins asks before a command runs, as it does with no skill, and the header starts nothing. A check that uses the real runtime holds this for each version of the runtime (`test/skill-allowed-tools-live.mjs`).
- **Code Mode.** With the default Botkins harness, run `botkins preferences set codeMode on` to let a bot combine allowed Botkins tools in a JavaScript program and return just the result. Use `botkins preferences set codeMode off` to disable it. It defaults to off and takes effect on the next turn.
- **Keep chats warm.** The Botkins harness leaves this off by default. Use `botkins preferences set cacheWarming on` to send a keep-alive every 5 minutes for up to an hour from the latest regular model request. Each idle chat can make up to 11 extra requests. These use tokens and may cost extra. Use `botkins preferences set cacheWarming off` to stop further requests. The separate `longPromptCache` option asks for longer retention without sending extra requests.
- **Cache countdown.** When the model accepts a follow-up within the active window, the chat shows a provisional reset. Steer uses the latest window reported during the reply. The next usage report replaces the provisional timer, even if the cache has expired or its status is unknown. A keep-alive refreshes the window only when the provider reports a cache read or write. Turning on warming alone does not extend the timer.
- **Per-bot tool policy & tool loading.** Globally, `botkins preferences set toolLoading auto|always|deferred` controls how allowed tools load. `auto` is the default for new installs and for installs that never saved a value: turns on the Botkins harness load on demand (as `deferred` below) and every other harness loads all allowed tools up front (as `always`). An install that saved `always` or `deferred` keeps it. `always` sends every allowed tool (including enabled MCP servers) up front on every harness, treating per-family and per-tool `deferred` (**On demand**) settings as eager while still enforcing `off`. `deferred` loads on demand on every harness: `always` families and tools load eagerly while `deferred` families and MCP servers stay behind `tool_search` until needed. `botkins bots tools list <bot> [--json]` lists each tool family (including configured MCP servers and the umbrella `mcp` family), its tools, effective setting (`always`, `deferred`, or `off`), override source, and usage count. `botkins bots tools set <bot> <family|tool> <always|deferred|off>` changes a bot's family default (built-in families, `mcp`, or an MCP server name/family like `HiveAttic` or `mcp:hiveattic`) or individual tool override (`deferred` is shown as **On demand** in the app). Settings are saved in Botkins workspace state, never in `AGENTS.md`, and turn-kind, channel, and member-role restrictions still apply on top of a bot's setting. The `payments` family ships `off` by default; connecting a Stripe Link wallet automatically sets the host-level `payments` default to `deferred` (**On demand**) for bots still on the shipped default (without overriding explicit manual host or per-bot settings), and disconnecting Link reverts that automatic change back to `off`. Every `tool_call` re-checks `policyFor` and turn guards before running, and activity views (including `botkins chats messages <chat> --json`) record the real inner tool names rather than `tool_call` wrappers. Wherever tools load on demand, routine and task runs pin tools used in recent runs as `always`. `botkins bots tools <bot> --on|--off <mcp-server>` continues to toggle MCP servers per bot.
- `botkins bots access <bot> --all`, `--project <project>` or `--none` sets which projects a bot can use. `botkins bots menu <bot>` lists what the bot's chat offers; like each turn of the bot, it starts the bot's tools that are programs and are on.
- **Pi runtime inventory.** On the Pi harness, the `/` menu and **Settings › Inspect capabilities** query the running harness instead of assuming every configured server is `"not started"`. Each MCP server reports its observed runtime state (`connected`, `pending`, `failed`, `needs-auth`, `disconnected`, `disabled`, `configured`, `unavailable` for unsupported transports such as SSE on Pi, or `unobservable` when a server cannot be probed safely during an active turn). Only currently allowed and connected servers list their callable tools, tagged as `direct` or `indirect` (`indirect` when exposed via Pi codemode/deferred rather than direct model schemas). Inspecting an active turn never restarts the harness process; a server added to a warm Pi process reports `configured` (with no tools exposed yet) until the next turn registers it. Built-in Botkins slash commands, Botkins skills, and enabled Marketplace Pi package commands are preserved, while harness-internal TUI commands (such as Pi's `builtin:mcp`) remain native-only.
- `botkins chats list` shows incoming Teamwork chats. Computers linked to your owner profile accept each other's messages directly. The receiving bot uses its own tools and approval settings. Check that bot on that computer for questions or tool approval requests.
- `botkins tools forget-approvals` clears saved tool approvals. Use `--chat <id>` to clear those associated with one chat.

## Plugins

A plugin adds skills, agents, commands, tools and hooks to bots. A hook, and a tool that is a local program, run commands on this computer. Thus a plugin is looked at before it is installed, updated or switched on.

```sh
botkins plugins browse memory
botkins plugins show memory@some-market
botkins plugins install memory@some-market --bot Nova --settings settings.json
botkins plugins install --bot Nova --yes --revision=<revision> -- memory@some-market
botkins plugins configure memory
botkins plugins bots memory --bot Nova
```

- **`botkins plugins show <id>` is the look.** It prints what the plugin holds and all that it runs on this computer: each hook's whole command, and each program with every word of its line, its folder and the names of its environment values. It prints a hook's time limit. It prints the web addresses that the plugin reaches, with each header as the plugin wrote it, the kind of the tool (`as a stream (sse)`) and the sign-in with its client id. It prints each setting with the place that its value goes to, and its default (never for a secret setting, because a default goes into the values that are sent). It prints what Botkins does not run, with the reason, and the other files of the plugin: how many, how large, and the names of the configuration files (twelve at most, then "and N more"). A command runs with these files, and Botkins cannot show all that they make it do: the look says so. It prints the revision, which names the plugin's source exactly as it is at that moment.
- **The bots are shown.** `plugins install` and `plugins add-folder` use the same `--bot` and `--all-bots` choices as skills. The install prompt shows `For:` with the recipients. `plugins show` lists them under `Bots:`. To change the selection later, use `plugins bots <id> --bot Nova` or `plugins bots <id> --all`.
- **A plugin that runs commands needs your yes.** At a terminal, with no `--yes`, the command shows the plugin and asks. `--yes` is the word of a caller that looked, so it must name what was looked at: `--yes --revision=<revision>`. `--yes` alone is refused for such a plugin, also at a terminal. The computer refuses the plugin when it is another one than that revision, so what you looked at is what is installed.
- The same rule holds for `plugins install`, `plugins update`, `plugins enable`, and for `plugins bots` when more bots get a plugin that is on. A plugin that runs nothing needs no yes. Its revision still goes with the install.
- **The service keeps the rule too.** It takes no install and no update that names no revision, from any caller. Its socket takes no switch-on of a plugin that runs commands on this computer that names no revision either. A switch-off and a switch-on of a plugin that runs nothing need none. The app's window and a phone switch a plugin on with no revision: they warn the person first.
- **This yes is a warning, not a block.** Botkins warns a person who switches a plugin on, and does not refuse them. The socket cannot know that a person is there, so the yes with the revision is how the warning reaches one. It refuses nobody who looked: `--yes --revision` always works. For the same reason `plugins add-folder` with no terminal adds a plugin that runs commands switched off.
- **An installed plugin has two revisions.** `plugins show` prints the one of the installed copy and the one of the source as it is now. `plugins enable --revision` takes the first. `plugins update --revision` takes the second.
- **`botkins plugins update <id>` says what changes** before it asks: the commands and the web addresses that are new, changed or gone, and the settings. It compares the two whole descriptions: also a hook's time limit and the order of the hooks, a tool's type, a header as written, a client id, a setting's default, what is not run, and the other files. It asks also when nothing runs on this computer, if the plugin reaches a new address, a tool on the web has another type, header or client id, or a setting that you gave goes to another place or has another default. Your saved settings stay with the plugin.
- `botkins plugins disable <id>` asks nothing.
- **Settings**: `botkins plugins configure <id>` asks for each setting at a terminal, says where its value goes, and does not show a secret one. From a script, give `--settings <file>`, a JSON file of `{ "KEY": "value" }`, or `--settings -` for standard input. A saved credential is chosen in the app's window or on a paired phone, not by reference from the command line: give the value itself. `plugins install --settings` for a plugin that runs nothing says where the values go; a secret that goes to an address on the web needs the yes (`--yes --revision`) as a plugin that runs commands does. No command prints a setting's value. `plugins show` marks the settings that have one.
- `botkins plugins bots <id> --all`, or `--bot <bot>` for each bot, says which bots have the plugin. It does not switch a plugin on.
- `botkins plugins add-folder <path>` adds a plugin from a folder of this computer. Botkins copies the folder and shows what it would run. A plugin that runs nothing on this computer is on at once. One that runs commands asks at a terminal if it goes on; with no terminal it is added switched off, and `plugins enable` switches it on with the revision. It is the only way to add a plugin folder.
- **`botkins plugins sign-in <id>` signs in a tool of a plugin that signs in.** It works as `botkins tools sign-in` does (the page, the address that the browser goes to, the two steps with no terminal, `--cancel`, `--no-input`), and the pasted address is checked in the same way. With one tool that signs in, that tool is signed in. With several, give `--tool <name>` (the tool's name in `plugins show`): the command refuses and lists the names. A plugin does not have to be switched on to be signed in. The installed copy is checked first, as a switch-on checks it: a copy that is not the one that was reviewed is refused, with the same sentence, from the command line and from the app. The log has `plugins.signIn` with the plugin's name and the tool's when the sign-in is done, and never the address.
- `botkins plugins sign-out <id>` forgets the sign-ins of a plugin's tools.
- **For a caller that reads `--json`:** what must be seen is on standard error. Show it to your person before you give `--yes`. Use the form that works for every id: `botkins plugins install --yes --revision=<revision> -- <id>`.
- A change that the computer refuses is in the log too, as "Tried from the command line: … (it failed)".
- A plugin's own words (its name, a command, an address) are printed with each character that hides or turns text written as its number, as `\u{202e}`.
- **A value that goes into a header.** `plugins configure --settings` and `plugins install --settings` ask before a value goes into a header to an address, whatever the plugin calls the setting. `--yes` then needs `--revision`, as for a plugin that runs commands.
- **A command that Botkins prints for you to run** has each word quoted for a shell when it needs it. An id that has a character that cannot be shown is not printed as a command: take it from `botkins plugins list --json`.
- Only the text of a plugin gets this care. A name that you gave (a bot's name in an error, or in the log) is printed as it is, with its emoji and its joiners. Only a control character and a mark that turns text around are written as a number.

## Hooks

A hook is your own shell command for one event of a chat, with no plugin around it: after a tool edits a file, before a tool runs, when a message is sent, when the bot finishes, and more. It runs on this computer as the user that runs Botkins, in the chat's folder, with your `PATH` and home folder and none of Botkins' own keys.

```sh
botkins hooks add --name Format --event postToolUse --tools edit,write --files '*.ts' --command 'npx prettier --write "$(jq -r .toolArgs.path)"'
botkins hooks add --name Gate --event agentStop --command-file gate.sh --bot Nova
botkins hooks test Format
botkins hooks runs Format --limit 5
botkins hooks market show lint@some-market
botkins hooks market install --yes --token <token> -- lint@some-market
```

- **The command is shown whole and needs your yes.** `hooks add`, an `hooks edit` that changes what runs (the command, the event, the conditions, the time limit) or gives it to more bots, `hooks enable` and `hooks test` print the whole hook on standard error, also with `--json`, and ask. With no terminal they need `--yes`. A rename, fewer bots and `hooks disable` ask nothing.
- **The command** comes from `--command <text>`, from `--command-file <path>`, or from standard input with the word `-`. Standard input cannot also answer the question, so `-` needs `--yes`.
- **Conditions** are for the tool events (`preToolUse`, `postToolUse`, `postToolUseFailure`): `--tools edit,write` and `--files '*.ts,src/**'`. `hooks edit --clear-conditions` takes them away. Without `--bot` a hook is for every bot, also new ones. `--timeout` is 0.25 to 30 seconds (10). `--off` saves it switched off.
- **`hooks show <hook>`** prints the whole command. **`hooks runs <hook>`** lists the latest runs, newest first, with the end of a failed run's error output, secrets replaced by `[redacted]`. **`hooks test <hook>`** runs it once with a sample event in its own data folder, and nothing goes to a chat.
- **`hooks remove <hook>`** removes it with its run history and asks first (`--yes` with no terminal).
- **A hook from a marketplace.** `hooks market show <listing-id>` prints the whole command and a token for exactly that review, good for 10 minutes. At a terminal, `hooks market install <listing-id>` shows it and asks. With no terminal, give `--yes --token <token>`: `--yes` alone is refused. Installing runs nothing.
- **A bot does not do this from its shell.** With `BOTKINS_BOT_ID` set, `hooks add`, `edit`, `enable`, `test` and `market install` are refused. The bot's `hook_add`, `hook_update` and `hook_test` tools show the person the whole command on a card and ask.
- **The service keeps the rule too.** Its socket refuses a new command, a change to what runs, more bots, a switch-on, a test, a remove or a marketplace install without `{ "agreed": true }` as the last argument. The log names the hook, never its command.

## Apps (Composio)

Marketplace › Apps: the apps of your own Composio account. The computer's Composio tool (the tool at `https://connect.composio.dev/mcp`) does the work with its own sign-in. Choose which bots can use it when you sign in with Composio in the app's window, or run `botkins tools add composio --bot Nova --url https://connect.composio.dev/mcp` and then `botkins tools sign-in composio`.

```sh
botkins apps list gmail
botkins apps connected
botkins apps connect gmail --wait
botkins apps accounts gmail
botkins apps dismiss gmail --chat <chat>
botkins apps remove gmail <account> --yes
```

- **`apps list [<search>]`** is Composio's public list, kept on this computer and checked again at most once an hour. `--category <id>` narrows it, `--categories` lists the categories, `--limit <n>` shows more. It needs no sign-in.
- **`apps connect <app>`** prints the page to sign in to the app on. Open it in any browser. With `--wait` the command ends when the new account is connected (ten minutes at most; Ctrl-C stops), and an account that was never finished is taken away again.
- **`apps connect <app> --chat <chat>`** presses Connect on the card a bot showed in that chat when it needed the app (`botkins chat list` gives the chat's id). The window, a phone and this command share one page for the app; with `--wait` the command follows the card until it is connected, and the chat goes on by itself.
- **`apps dismiss <app> --chat <chat>`** is Not now on that card, for the window and every phone. It stops the sign-in unless another chat's card uses it, and never disconnects an app. `apps connect <app> --chat <chat>` connects it after all.
- `apps accounts <app>…` shows each account with its id and whether it is connected. `apps remove <app> <account>` removes one from your Composio account, after a yes (`--yes` with no terminal).
- The log has `apps.connect`, `apps.dismiss` and `apps.remove` with the app's slug (and the chat's id for a card), never the page, an account or its email. Without the tool's sign-in, each command but `apps list` says "Sign in with Composio first."

## The rest of the workspace

Each thing that the app's window manages has commands too. Each command has `--help`, works with `--json`, and asks no question when there is no terminal.

### More of a bot, and templates

To draw and approve a new character with your computer's default model, open **Bot Studio** in the desktop app or on a paired owner phone. The terminal host serves those previews and stores only the ones you save. The preview and approval controls stay in the apps.

A bot has a place in the list, flags, a memory and, if you like, a section. A **template** carries a bot’s name, role, about text, instructions and look. It can also carry skills and paused routines for each new bot. An **agent** is a helper that a model provider already has (for Copilot, a file in `~/.copilot/agents`) and that can become a bot.

```sh
botkins bots duplicate Nova
botkins bots order Orbit Nova
botkins bots primary Orbit
botkins bots flags Nova --pin --no-teamwork --section Work
botkins bots sections add Work
botkins bots memory Nova
botkins bots memory Nova --file memory.md --yes
botkins bots profile Nova
botkins bots profile Nova PROACTIVE_PREFERENCES.md --file prefs.md --yes
botkins bots learning Nova
botkins bots learning Nova --off
botkins bots learning Nova --max-changes 5
botkins bots learning Nova --keep-skill meeting-times
botkins bots learning Nova --retire-skill meeting-times --yes
botkins bots learning Nova --restore-skill meeting-times
botkins bots learning Nova --forget-skill meeting-times --yes
botkins bots learning Nova --history
botkins bots learning Nova --undo-change c1a2b3c --yes
botkins learning status
botkins learning on
botkins learning updates off
botkins learning agent nova off
botkins bots import
botkins bots import Reviewer
botkins bots export Nova --include-routines
botkins bots import-file nova.botkins-agent.json
botkins templates save Nova --name "Research starter"
botkins templates export "Research starter" --file starter.json
botkins templates import starter.json
botkins templates browse inbox
botkins templates show inbox-sorter@botkins
botkins templates use inbox-sorter@botkins --name Sorter
```

- **`bots duplicate <bot>`** makes a copy named `<name> copy`. It has the same role, instructions and model. It has no chats and no memory yet.
- **`bots reload-tools <bot>`** reconnects the bot's tools in all its chats: each starts its harness afresh at its next reply, with Botkins' own tools and the bot's MCP servers. Conversations stay. In one chat, type `/reload-tools`.
- **`bots order`** lists the bots in their order. `bots order <bot>…` puts the bots that you name first, in the order that you give them. The other bots follow in the order they have. The first bot is the primary bot. `bots primary <bot>` makes one bot the first. The primary bot is never hidden.
- **`bots flags <bot>`** shows the flags. `--pin` and `--unpin`, `--hide` and `--show`, `--teamwork` and `--no-teamwork` (whether other bots may ask this bot for help), `--section <section>` and `--no-section` change them. Only what you name changes. `bots sections list`, `add`, `rename` and `remove` keep the sections. `sections remove` asks first. Its bots stay, in no section.
- **`bots proactive <bot>`** shows or changes a bot's Proactive agent (experimental): `on` or `off`, who it looks out for (`--add <person>`, `--remove <person>`, and `--person <person> --alerts on|off --notify on|off` for one person's own check and whether they are notified), how often it checks, looks around and may alert, where alerts go, what it watches and your rules. It is its own bullet under Preferences below. The log says `bots.proactive.set <bot>` and never the rules or the people.
- **`bots alert <bot>`** lists recent alerts and their IDs. `bots alert <bot> <alert> take` picks the first action. Use `alternative` for the second if one is listed. Either starts one turn in a new private chat. Tool approvals still apply. `later` holds the topic back for a day. The log says `bots.proactive.act <bot>` and never the alert's words.
- **A long text comes from a file or standard input.** `bots memory <bot>` prints a bot's memory. `--json` gives the text as it is. `--file <path>` replaces the memory with the text of a file, and `--file -` reads standard input. `--clear` clears it. A memory that has text is gone after a replace, so the command asks first. With no terminal, and when the text comes from standard input, it needs `--yes`. The log names the bot and never the text. `bots profile <bot>` lists the bot's profile files (`AGENTS.md`, `USER.md`, `IDENTITY.md`, `PERSONALITY.md`, `TOOLS.md`, `PROACTIVE_PREFERENCES.md`); with a file's name it prints that file, and `--file <path>` replaces it the same way, only over the text it read, so an edit made meanwhile is never lost.
- **`bots learning <bot>`** shows a bot's self-improvement: whether it is on, the patterns waiting to be reviewed (corrections, stated rules, tool failures and failed turns, grouped so a repeat counts once), the changes being watched with their verdicts (keep, revert or wait, from friction per 100 turns before and after), and the latest decided. `--on` and `--off` switch it for the bot, and `--feed on|off` says whether a review that changes something posts one Feed item with how to undo it. `--reset` forgets everything it noted (its memory and profile stay) and asks first; with no terminal it needs `--yes`. `--json` gives all of it. The computer's switch is the preference `selfImprovement`. Recording costs no model: a review runs only when you state a rule outright, a pattern comes back 3 times in 2 chats within 30 days, a costly miss happens, or a change can be judged, and at most once in 6 hours (4 a day). The review runs quietly on the bot's own provider, a cheaper model of it when there is one, and changes only that bot's memory, `USER.md`, `AGENTS.md` and learned skills, at most 3 changes at a time unless you set another number. The log says `bots.learning.set <bot>` and never what was learned.
- **Changes per review.** `bots learning <bot> --max-changes <n>` sets how many changes one review of that bot may make, a whole number from 1 to 10; `--max-changes default` goes back to the computer's number. That is the preference `selfImprovementMaxChanges` (1 to 10, or `default` for 3): `botkins preferences set selfImprovementMaxChanges 5`. Any other value is refused, never rounded. The same number caps the Ideas one review may propose. The text output and `--json` show the number in force and whose it is. A bot can change its own number, or another bot's by name, only in your own chat when you ask it to (its `hill_settings` tool); a review never sees that tool, so it can't raise its own limit.
- **Learned skills.** A review may write skills for its own bot: a repeatable procedure of three steps or more, or a tool quirk that cost a retry. A learned skill is a `SKILL.md` with a name, a description that says when to use it, and up to 80 lines (8 KB) of steps, with no other header and no files beside it. Measurement metadata (status `trial`, `kept`, or `retired`, evidence references from owner chats, proxy metric, success criterion, 21-day default review window, next review timestamp, and rationale) stays on the bot record rather than in `SKILL.md` front matter. Before adding a new learned skill, the review checks existing active learned skills and merges near-duplicates in place instead of creating duplicates. Active learned skills are in that bot's sessions only, on every harness, and win any other skill of the same name there, so a review that improves a shared or built-in skill makes a private version for that bot and leaves the shared copy alone. `hill-climb-retro`, `hill-climb-curate`, commands and skills you switched off are never changed. A daily `skills-review` background upkeep pass evaluates active learned skills whose review window has closed against Hill Climber's friction ledger, marking effective skills `kept` and moving ineffective skills to `retired` (unloaded from sessions, restorable, and reversible via upkeep Undo). A learned skill that helped, for a pattern other bots run into too, is offered to you once as an Idea; saying yes makes it a shared skill. Learned skills never travel in a template, export, team view, or copy of the bot. `bots learning <bot>` lists them with status, metric trend and next review; `--keep-skill <name>`, `--retire-skill <name>` (asks first), `--restore-skill <name>`, and `--forget-skill <name>` (permanent delete, asks first; `--yes` with no terminal) manage their lifecycle. The log says `bots.learning.set <bot>`.
- **`bots import` lists the agents** of the providers that are on, and whether each one is a bot already. `bots import <agent>…` makes a bot of each agent that you name, by name, by the start of a name or by its key (`copilot:Reviewer`). An agent that is a bot already is left out. The bot is a copy: later changes to the agent do not reach it.
- **`bots export <bot>` writes the whole bot as an agent file** to move it to another computer: `<bot-name>.botkins-agent.json` in this folder, or `--output <file>`, or `--output -` for standard output. The file is a normal template file (name, role, about text, look, instructions and the bot's own skills) inside an envelope (`"format": "botkins.agent-bundle"`, `"version": 1`) that adds the model, `IDENTITY.md`, `PERSONALITY.md`, `AGENTS.md`, `USER.md`, `TOOLS.md` and `PROACTIVE_PREFERENCES.md`, the tool settings, marketplace skills by name and version, and the names of the MCP servers and projects the bot uses. `--include-memory` adds its memory. `--include-routines` adds its routines (name, cadence, time zone, instructions, where results go) without their scripts, and `--include-scripts` adds the scripts too, with a warning, because a script runs unsandboxed on the computer that imports it. `USER.md` describes you, so the command warns that it is in the file; `--no-user-profile` leaves it out. `--format json` writes only the plain template file. The file never holds a credential or its id, a key, a token, a sign-in, a connection, a chat, a device or pairing, or a path of this computer: paths and text shaped like a key are taken out (the command says where), and the export stops when a saved credential's value is in the bot's words. Learned skills and saved personalities stay on this computer.
- **`bots import-file <file>` makes a new bot from that file** (or from a plain template file). It never changes a bot you have: a taken name gets a number (`Nova 2`), and `--name` gives another. It shows the role, model, profile files, instructions, routines and each routine script in full first, and asks (with no terminal, or `-` for standard input, it needs `--yes`). Routines come in paused. MCP servers and projects are matched by name, and what this computer doesn't have is listed, with the marketplace skills to install. The log says `bots.importFile <new name>` and never the file's words.
- **Words from elsewhere are shown first.** An agent's instructions, and a template file, steer a bot. So `bots import <agent>` and `templates import <file>` print the whole text first: the name, the role, the model, the file the agent comes from, and the instructions. Then they ask. With no terminal they fail and name `--yes`. The text is printed on standard error with `--yes` and with `--json` too. A template that is imported is saved as a template only. No bot is made.
- **A text that is shown has each character that hides or turns text written as its number**, as `\u{202e}`. This holds for memory, instructions and templates in the text form. `--json` has them as they are, and so has a file that `templates export --file` writes.
- **`templates`** keeps the templates. `save <bot>` saves a bot's setup (`--name` gives another name). `list`, `show`, `rename` and `remove` work as their names say. `export <template>` or `export --bot <bot>` prints the file, or writes it with `--file <path>`. An existing file is replaced only after a yes. The file holds the profile and any template bundle. Chat history, workspace folders and credentials stay on the host. The app keeps a copy of an export among the bot's files, as it does for a phone.
- **Agent templates in the marketplaces.** `templates browse [<search>] [--category <id>] [--marketplace <id>]` lists what Marketplace › Agents shows, with each template's id (`name@marketplace`). `templates show <id>` shows one with its instructions. `templates use <id>` accepts a saved template or a marketplace listing and creates the bot and installs its bundled skills and paused routines, as Install and then Create a bot do in the window: it shows the whole template first and asks (with no terminal it needs `--yes`); `--name` gives the bot another name.
- **Card Studio.** `marketplace recipes preview` previews signed Marketplace recipes. Use the owner's phone or computer to review, install or export a private `local/<slug>` draft and choose which bots can use it. Only the owner can link a button to a local manual workflow and confirm each run in the app.
- **A removal needs the whole name or the id.** `sections remove` and `templates remove` ask first, and with no terminal they need `--yes`. They do not take the start of a name, so a short word does not remove something else. The other commands take the start of a name when only one thing has it, and name the matches when more than one does.
- The log has one line for each change, by the name of the bot, the section or the template (`bots.order` has no name): `bots.duplicate`, `bots.order`, `bots.primary`, `bots.flags.set`, `bots.memory.set`, `bots.sections.add`, `bots.sections.rename`, `bots.sections.remove`, `bots.import`, `bots.importFile`, `templates.save`, `templates.rename`, `templates.remove`, `templates.export`, `templates.import` and `templates.use`.

### Chats

In a private chat with the Botkins harness, send `/plan` followed by a request to draft a plan before making changes. A bare `/plan` puts the next message in plan mode. Send `/plan off` to leave without approving the draft. Review the Markdown and accept it on the desktop or a paired owner device. Only acceptance starts implementation. The host keeps the file with that chat, outside the project checkout.

`botkins chat <bot>` opens your Main chat with that bot. Use `--new` to start a separate chat, or `--chat <id>` to open an existing thread. Each person's Main chat is private and keeps its address through model and harness changes, compaction and restarts.

- `botkins chats compact <id>` compacts the active conversation. An ACP model summarizes in a separate session because ACP has no native compact command.
- `botkins chats fork <id> --at 4` makes a new chat that holds the conversation up to message 4. The Main chat stays as it was.
- `botkins chats reset <id>` clears the bot's context in place: the same chat, its messages still shown, and the next reply starts fresh. Typing `/new` or `/clear` in a Main chat does the same. A Main chat that kept forks from an earlier version lists them in `botkins chats show <id>`, and `botkins chats switch-fork <id> <fork-id>` resumes one.
- A Main chat changes only when its person archives or deletes it. The archived one stays as an ordinary chat, and opening the bot again starts a new Main chat.
- `botkins models --chat <id> --model <provider/model>` selects the chat's model. Use `inherit` to follow the bot again.
- `botkins models --backup <provider/model>` sets the Backup model (`--bot <bot>` sets that bot's own, which comes first; `none` clears either). When a turn's model reaches a usage limit or its provider signs out, the turn goes on once with the backup, in a chat, a routine, a task, a workflow or a Proactive run. It is used only when it can do what the turn uses: its files, MCP servers, browser and computer control, and pictures. Otherwise the turn ends and says what the backup lacks. With no backup set, nothing switches.
- `botkins models holds` lists the models (usage limit, 6 hours) and providers (signed out, 24 hours, then 30 days when it happens again with no good turn or sign-in in between) that Botkins won't ask again until their hold ends. Holds are kept in `model-holds.json` in the data folder and survive a restart. `--clear <hold>` ends one early; it asks first, and needs `--yes` with no terminal.
- In Settings › Chat › Proactive signals, **Main chat** is the default. Choose **New chat every time** to receive each chat alert in a new private thread. In the terminal use `botkins preferences set proactive.chatMode new` or `main`. The choice applies to your alerts on this host. Checks still run in their own routines. Taking an offer starts its own work thread.

`botkins chat <bot>` talks to a bot. `botkins chats` keeps the chats that the Chats page of the window shows.

When the bot asks for an approval in `botkins chat`, the command shows the request on standard error and asks at a terminal. With no terminal it refuses the request: no flag approves one. A person approves a request at a terminal, in the app's window or on a phone. The service's call `chat.respond` refuses a yes (`approve`, `remember`) without the mark `{ "agreed": true }`. A no, a cancel and an answer to a question need none. A bot must never answer a request that waits in a chat: the person does.

For a response group, `botkins chat` collects decisions before it asks whether to send them together. Only that final confirmation submits `submitGroup` with the agreement mark. Without a terminal or for a nested questionnaire, the group stays pending. Open it in the app to respond. A single approval cannot answer a group.

Botkins, Pi and Copilot show the target of a file read or write. An edit preview shows the proposed removals and additions when the harness supplies them. In **Read** mode, a direct MCP call counts as a read only when the harness supplies trusted read-only metadata. Signing in to a server or naming a tool `read` does not make it read-only.

An approval can be remembered only for the scope shown on the card, such as an absolute file path or an exact MCP server and tool. Pi's built-in MCP registry can report the server and read-only hint without reporting the original tool name. In that case Botkins does not offer to remember the approval. Managed requests still require a person's answer. **Assisted** review is provided by the Copilot runtime; Botkins and Pi still ask when Botkins' existing rules do not settle the call.

```sh
botkins chats list
botkins chats search "browser extension" --since 2026-11-01
botkins chats rename "Quarterly plan" "Plan for the third quarter"
botkins chats goal "Plan for" start --title "Draft the plan" --description "Include milestones and owners" --link https://example.org/brief
botkins chats goal "Plan for" --json
botkins chats flags "Plan for" --pin
botkins chats regenerate-title "Plan for"
botkins chats fork "Plan for" --at 4
botkins chats react "Plan for" 4 👍
botkins chats card "Plan for" card_abc1234567 dispatch
botkins chats group Nova Orbit --title "Launch team"
botkins chats channel create "Weekly news" Nova --purpose "Plan the newsletter"
botkins chats channel edit "Weekly news" Orbit Nova --yes
botkins chats show "Weekly news"
botkins chats project "Launch team" Website --mode plan
botkins chats queue "Plan for"
botkins chats send-now "Plan for" 1
botkins chats aside "Plan for" "What did we decide about the budget?"
botkins chats sections add Work
botkins chats sections set "Plan for" Work
botkins chats delete "Fork of Plan" --yes
```

- **A chat is named by its id or by its title.** The title can be all of it or the start of it, when only one chat starts so. When more than one chat matches, the command lists them with their ids. `botkins chats list` shows ids and titles, and `--json` gives each chat's flags, project, mode and section too. A title is text that someone wrote, so in text form it is made safe before it is printed.
- **`chats export <chat>`** writes a chat's transcript: `--format md|txt|csv` (Markdown by default), `--output <file>` (else standard output), `--include-tools` for each reply's tool calls, `--fork <id>` for another fork of a Main chat, and `--json` for the turns as data. Each message is one turn, labeled Human or Agent with who said it and when; progress messages, tools, reactions and Botkins' own notes stay out. The window's Export menu and a phone's hold menu make the same file (the link's contract, "Chat transcripts").
- **`chats search <words>…`** searches what was said in every chat, on every harness, the same search a bot has as `session_search`. Every word must appear; a "quoted phrase" stays whole. `--bot`, `--chat`, `--since`, `--before`, `--role` and `--limit` narrow it. Each result names the chat, the message's index and a snippet.
- **`chats regenerate-title <chat>`** uses the same summarizer as **Regenerate title** in the chat menu. It works even with auto-summarize off and doesn't add a turn or change the automatic naming setting.
- **`chats goal <chat>`** shows a chat's goal, separate from Goals on Today. Only the owner can change it in a supported chat, locally or on a selected computer. `start` and `edit` take `--title`, optional `--description` and one `--link` per reference. An edit replaces the entire objective, including the links. An active goal can use more paid model turns. `pause` keeps the objective for `resume`. `stop` clears it after confirmation (`--yes` without a terminal). A change reports acceptance. Run `chats goal <chat> --json` again for `canGoal`, the current `chatGoal` and its status. If the goal changes while you confirm, check it before trying again.
- **Delete cannot be undone, so it asks first.** `botkins chats delete <chat>` shows the chat and asks. With no terminal it fails and names `--yes`. A chat that is working is refused: stop it first. Deleting a section is asked the same way, but it keeps its chats.
- **Three commands start a turn of a model.** `chats retry` sends the message of a stopped or failed turn again, `chats compact` asks the model to summarize the conversation, and `chats aside` asks a side question, as `/btw` does on the phone. Each uses the chat's provider and counts against its plan. `chats aside` does not add the question or the answer to the chat. `chats send-now` can start one too, when the chat is free. `chats retry <chat>` sends the chat's latest turn again (`botkins chats show <chat> --json` names it in `latestTurn`), and refuses a chat that is working.
- **A long question comes from `--file <path>` or from standard input.** `botkins chats aside <chat> -` reads the question from standard input.
- **`--mode yolo` gives a chat a yes to each request, so it asks.** `botkins chats project <chat> <project> --mode yolo` makes each request of the bot in that chat get a yes with no question, but for a request that leaves the sandbox. The command first shows the chat (title and id), the project and its folder, and that sentence, on standard error. Then it asks. With no terminal it fails and names `--yes`. The text is shown with `--yes` and with `--json` too. A chat that asks the person first shows this very command on its card before it runs. The same holds for a chat that is in `yolo` and moves to another project. `--mode default` and `--mode plan` ask nothing, and so does taking a chat out of `yolo`. Without a project and without `--none`, only the mode changes. A project with no folder takes no mode.
- **Pin, archive and unread give no yes.** `chats flags` sets only those three flags, and none of them removes a question from a chat.
- **`chats fork --at <number>` counts messages from 0.** Without it, the new chat holds the whole conversation. A group chat cannot be forked.
- **A group chat has 2 to 6 bots**, each named once. Talk in it with `botkins chat <bot> --chat <id>`.
- **A topic channel keeps its conversation over time.** Use `chats channel create` on this computer with a title (up to 120 characters), 1 to 6 different bots and an optional `--purpose` (up to 500 characters). The first bot is the Lead. A specialist can answer a clear request. The Lead answers when it’s unclear who should reply. Send a text message with `botkins chat <lead> --chat <id>`. Use `@` to ask other bots by name, or `@everyone`. Each one asked replies in turn. In channels and group chats, a bot’s reply that `@mentions` another member wakes it to answer next, up to 12 replies for one message. `chats show` identifies the Lead and purpose. With `--json`, look for `botId` and `topicChannel.purpose`. To change the title or purpose while keeping the team and history, use `chats channel edit <chat> --title <text>` or `--purpose <text>`. To change the team, list every bot you want in the channel, Lead first. This replaces the team after confirmation (`--yes` without a terminal).
- **A waiting message is named by its number or its id.** `botkins chats queue <chat>` lists the messages that wait for the chat to be free. `chats unqueue` takes one out of the line. `chats send-now` moves one to the front and sends it.
- **Stop an external task.** Run `botkins chats stop <chat>` with the task's linked chat ID. On desktop or phone, choose **Stop task** in the task details or linked chat. The host cancels the active Inbox request and moves the task to Blocked. The CLI stops a concurrent local turn first. Use the Task Board to target the external request directly. `botkins service stop` shuts down the host instead.
- **One helper or background command can be stopped alone.** `botkins chats stop-helper <chat>` lists the helpers and background commands of the chat's turn that work now, and `botkins chats stop-helper <chat> <id>` stops one of them: the turn goes on. Only Claude Code and GitHub Copilot can do it (the list says which items can); with the other model providers, only the whole turn stops (Ctrl-C in `botkins chat`). A helper's id is the id of the step that started it. A helper stopped so ends as Stopped, and the log has the chat's id.

<a id="mcp-tasks"></a>

- **MCP Tasks.** A configured server that supports the Tasks extension on MCP 2026-07-28 can return a job instead of the final result. This applies to model calls routed by Botkins in regular chats. Direct provider connections, legacy SSE, plugin-supplied servers, Composio, embedded views, one-shot requests and unattended runs keep their existing call behavior. A server can still return an immediate result.
  - Open Activity or use `botkins workers list` and `botkins workers show <id>`. The ID is local to Botkins. The host checks the server without using a model and sends the result to the original chat when it is free. Answer ordinary form requests in the owner's private chat. Task forms cannot collect credentials.
  - `botkins workers stop <id>` requests cancellation. A job can finish before the server cancels it. Check the final status. Stopping the chat turn alone does not undo a remote action.
  - After a restart, the host checks the saved job on the original server and account. The server must still have the job. If the connection failed before a receipt arrived, check the server before retrying. Changing access or signing into a different account can stop tracking without cancelling the remote work.
- **Write to a subagent.** `botkins workers message <id> <text>…` sends your message to a subagent a chat turn started. While it works, the message steers it when its harness takes a message mid-turn; otherwise it waits for that turn to end. After it finished, the message continues it, and its new answer goes back to the chat that started it. The command says which happened: `Steered`, `Queued for` or `Continued`. Teammates, MCP tasks and Router workers do not take messages.
- **The sections are yours.** They are kept by the phone link, and a paired phone shows the same ones. They change nothing about a chat. `chats sections order` puts the named sections first, in that order. If the link is not ready (it is still opening), the commands say so: try again in a moment.
- **The log names a chat by its id**, never by its title. A new section is in the log by its name. The line of `chats.project` has the mode that the chat has now after the id, for example `chats.project <id> (yolo)`.

### Routines

A **routine** is work that a bot does on a schedule, with nobody watching. Each routine has its own chat, where its runs are kept.

```sh
botkins routines when "0 9 * * 1-5" --timezone Europe/London
botkins routines add "Morning brief" --bot Nova --cadence weekdays --at 07:30 --timezone Europe/London --file brief.md
botkins routines show "Morning brief"
botkins routines edit "Morning brief" --at 08:00
botkins routines duplicate "Morning brief" --bot Orbit --name "Orbit's brief"
botkins routines remove "Morning brief"
botkins routines schedules
botkins routines schedule "Daily standup" 1 pause
botkins routines add "Disk check" --bot Nova --cadence daily --at 03:00 --script-file check.sh --follow-up --prompt "Warn me when the disk is over 90% full."
botkins models --routines claude/claude-sonnet-5-5 --effort low
```

- **A routine is named by its id or its name.** When two routines have a name, the command says which ones (their ids) and you use an id. `routines duplicate` gives the copy the same name unless you give `--name`.
- **`routines add` and `routines edit` show the whole routine before they save, and ask.** The bot will run it with nobody watching. The text has the bot, the schedule in words, the time zone, the next two times and the whole prompt. It goes to standard error with `--yes` and with `--json` too. With no terminal the command fails and names `--yes`.
- **A time says its zone.** `--timezone` takes a zone such as `Europe/London`. Without it the zone of the computer that runs Botkins is used, and the commands print it. `--json` gives each time in UTC (`next`) with the zone beside it (`timezone`).
- **A schedule is a kind with its fields:** `--cadence once` (`--date` and `--at`, plus optional `--delete-after-run` to delete the routine automatically after it finishes; `routines edit` also takes `--keep-after-run`), `daily` or `weekdays` (`--at`), `weekly` (`--at` and `--days mon,wed`), or a cron line (`--cron "0 9 * * 1-5"`, which means `--cadence custom`). `routines edit` changes only the part you name: `--at 10:00` moves a daily routine and keeps the rest. A new `--cadence` replaces the schedule, so give its fields. A field that the kind does not have is refused.
- **`routines when` says what a schedule means.** It takes the same options, or a cron line as its one word, and prints the meaning, the zone and the next five times. It saves nothing.
- **A prompt is a long text.** Give it with `--prompt <text>`, with `--file <path>`, or on standard input with the word `-`. The prompt shown on a screen is made safe: a control character is written as its number. `--json` has the text as it is (`instructions`).
- **Where the result goes** is `--deliver routine` (the routine's own chat, the usual way), `none`, `chat` (with `--chat <chat>`, else the bot's latest chat), `feed`, `idea` or `goal` (with `--category`). `--quiet` stops the notification when a run ends, and `--notify` turns it back on.
- **A silent reply still uses the model.** `[SILENT]` suppresses the message, delivery and notification. Use instructions alone for work that needs judgment every run, such as writing a brief. For a frequent instruction schedule (an hour or less between runs), the bot's routine tools can suggest a cheaper alternative before saving. An advisory makes no change. The bot can retry with `confirmAgentLed: true` if the work needs judgment. This one-time check never runs on the schedule.
- **An API check can use a saved key.** Ask the bot in a private chat to set `scriptInput` to an HTTPS `url` and a saved API key's `credentialId`. Review the URL, schedule, script and follow-up before you approve. Botkins sends the key as a Bearer token or in the specified `header`. The script receives the response body on standard input, not the key. A failed request, redirect or response over 1 MiB stops the run before the script starts. Print only the facts the bot needs: script output goes into run history. Use `routines show` to inspect the input, Credentials to revoke access, and a private chat to edit or remove the binding. Copies and exports do not carry it.
- **A routine can run a script in place of a prompt:** `--script <text>` or `--script-file <path>` (`-` reads standard input). The script runs on the computer that runs Botkins with no model, in your shell, in the bot's folder, for up to 10 minutes (Stop on the routine ends it sooner). With `--follow-up` the bot then follows the prompt, with the script's output and exit code; without it the script's output is the run's result. When the script exits 0 and its last line is `{"wakeAgent": false}`, the run ends there, silent: no model turn, no message and no notification. A watcher's script can check for news and only wake the bot when there is some. `routines edit` takes `--no-script` and `--no-follow-up`. The whole script is shown before it is saved. Only the computer's owner adds or changes a script. The owner's own bots can propose one with `routine_create` or `routine_update` (`script`, `followUp`): an approval card shows the whole script, its schedule and its follow-up, and nothing is saved until the owner says yes. A team member can't, and nor can a bot in a member's turn.
- **What a routine's script has to work with.** It gets `BOTKINS_ROUTINE=1`, `BOTKINS_ROUTINE_ID` (the routine's id), `BOTKINS_ROUTINE_NAME`, `BOTKINS_BOT_ID`, `BOTKINS_BOT_NAME` and `BOTKINS_ROUTINE_STATE`: a folder of the routine's own, made when it runs, kept between runs, and removed with the routine, for what the script already reported. Where a bot's shell has the `botkins` command, so does the script (this host's launcher is first on its PATH), and it reads Botkins as JSON: `botkins tasks list --json`, `botkins tasks show <task> --json`, `botkins routines runs <routine> [--limit <n>] --json` (the latest runs, newest first: status, `silent`, the script's exit code and the reply), and `botkins chats messages <chat> [--last <n>] [--role user|assistant] --json` (the latest messages, oldest first). A watcher polls, compares with what it saved in `$BOTKINS_ROUTINE_STATE`, prints `{"wakeAgent": false}` when nothing changed, and otherwise prints the changed facts for its follow-up.
- **A routine can have its own model:** `--model <provider/model>` with `--effort <level>` (see `botkins models`); `routines edit --model default` goes back to the Default routines model. `botkins models --routines <provider/model>` sets the Default routines model, and `--routines none` clears it. A routine uses its own model, else the Default routines model, else its bot's, else the default model.
- `botkins routines show <routine>` shows one routine whole: the bot, the schedule, its next three times and its prompt. `routines pause`, `resume` and `run` are as before.
- **`routines remove` asks first.** It removes the routine, its chat and every run it kept. With no terminal it needs `--yes`. `routines pause` stops a routine and keeps it.
- **A chat can schedule a prompt for itself** (`/every` and `/after`). These are not routines. `routines schedules` lists them with a number for each. `routines schedule <chat> <number> pause|resume|delete` changes one, by the chat's id or title. Deleting asks first.
- The log has one line for each change, by the routine's name (`routines.add Morning brief`). It has no prompt. A change to a chat's schedule names the chat.
- A bot can have up to 500 routines and schedule them as often as every minute. In the CLI, schedules that run more often than every 15 minutes still show a cost line (`routines add`, `edit` and `duplicate`: how often it runs, and that each run uses the model and can cost money) and need `--yes` with no terminal, and the socket calls refuse them unless the call carries `{ fastSchedule: true }`, which the commands send after the yes.

### Workflows

An **event-based workflow** runs a graph of triggers, conditions, approvals, agent/model steps, and outputs (`chat`, `feed`, `idea`, `goal`, `notification`, or `github`).

Use a native trigger for task status changes, completed routines, chat messages, webhooks or GitHub events. The **Scheduled check** template starts with a date condition. **After a script** uses the schedule of a specific script routine with no follow-up. Choose a routine that saves its result and prints `{"wakeAgent": false}` when nothing changes. Both templates start paused. Edit the condition and the bot's instructions before you enable the workflow. Only the Yes branch starts a model turn.

```sh
botkins workflows list
botkins workflows add workflow.json
botkins workflows edit <id> patch.json
botkins workflows pause <id>
botkins workflows resume <id>
botkins workflows run <id>
botkins workflows retry <runId> [--allow-uncertain]
botkins workflows approve <runId> approved --note "Looks good"
botkins workflows cancel <runId>
botkins workflows export <id>
botkins workflows import workflow.botkins-workflow.json
botkins workflows deliveries <id> [--node <nodeId>] [--limit <n>]
botkins workflows replay <id> [--node <nodeId>]
botkins workflows webhook <id> [--node <nodeId>] [--auth <standard|none|legacy>] [--set-secret]
```

- **Webhook triggers** listen at `POST /botkins/v1/webhooks/<routeId>` (64 KB max body, `Origin` headers rejected with 403). Each trigger picks one `authMode`: `standard` (default for new triggers), `none`, or `legacy` (existing triggers migrate to `legacy`). `standard` verifies [Standard Webhooks](https://www.standardwebhooks.com) headers (`webhook-id`, `webhook-timestamp` within 5 minutes, and space-separated `webhook-signature` `v1,<base64>` HMAC-SHA256 over `${webhook-id}.${webhook-timestamp}.${rawBody}`) with a vault-stored `whsec_<base64>` or pasted provider secret (such as Composio), and deduplicates repeat `webhook-id` deliveries for 24 hours (returning 200 on duplicates and 202 with `runId` on accept). `none` disables auth checks while keeping the random unguessable `routeId`, 64 KB cap, and Origin 403; anyone with the URL can start the workflow, so treat the URL like a secret. Public delivery requires a tunnel (such as Cloudflare Tunnel) pointing to the webhook path on your host. Payloads expose `body`, `payload`, `method`, `received_at`, `webhook_id`, `event_type`, and declared JSON fields with nested dot paths (such as `data.subject`). Use `botkins workflows webhook <id> --auth <mode> --set-secret` (passing the secret on stdin or at the hidden prompt, never as a flag) to configure auth mode and provider secrets from the CLI.

- **GitHub triggers** accept `repos[]` (migrating legacy single `repo`), 12 canonical events (`issue.opened`, `issue.closed`, `issue.labeled`, `pr.opened`, `pr.updated`, `pr.reviewRequested`, `pr.reviewSubmitted`, `pr.checksFailed`, `pr.merged`, `comment`, `mention`, `assigned`; legacy names are migrated automatically), filters (`labels`, `notBot` on by default, `firstTime`, `titleContains`, `baseBranch`), and expose 24 typed `{{field}}` values (`event`, `repository`, `number`, `pull_request`, `title`, `body`, `url`, `state`, `author`, `sender`, `author_association`, `labels`, `added_label`, `assignees`, `base_branch`, `head_branch`, `head_sha`, `merged`, `review_state`, `review_body`, `comment_body`, `comment_url`, `check_conclusion`, `mention`) with context-aware escaping (`model`, `person`, `lines`). When the relay is enabled, the host subscribes for enabled trigger repos over its authenticated relay WebSocket and receives real-time `github-delivery` webhook frames from `POST /v1/github/events`; local `gh` polling persists cursors to disk for bounded offline/sleep backfill and zero-setup fallback without double-firing. Each trigger keeps a durable delivery ledger (the 50 most recently recorded, never pruning `waiting`; push/poll deduplication also remembers the fingerprints of the 200 rows before those), serializes runs per `(workflowId, repository, number)`, enforces a 1-hour same-workflow `self` guard (A→B allowed) and 3-per-10-minute cross-workflow `chain` cap, and supports 1-click **Run last event** replay via desktop/mobile UI or `botkins workflows replay`.
- **Native GitHub output steps** (`destination: "github"`) run only inside a workflow run and respect unattended workflow gates. They support 10 actions (`comment`, `label.add`, `label.remove`, `assign`, `review.request`, `review.approve`, `review.changes`, `close`, `reopen`, `issue.create`), default to `sameRepository` + `sameItem`, restrict PR-only actions to PRs, validate agent-selected labels/reviewers against the repository catalog, prefer single-repo Botkins Agent installation tokens minted by the relay (falling back to local `gh` CLI only when no installation is bound), strip/refuse raw external-event echoes (`githubEventText`), and write a `sending` ledger record (`${runId}:${nodeId}:${pass}`) before each API call so crash restarts never double-post non-repeatable actions (`githubUncertain`). When a run fails with `githubUncertain`, pass `--allow-uncertain` to `botkins workflows retry <runId>` (owner-only) to clear the `sending` record and retry anyway if you have checked GitHub and want to proceed (retrying could post twice).
- **Workflow credentials (`Use Credentials`) stay in the desktop app and owner phone.** Agent steps can carry attached saved credentials (`config.credentials`, up to 10 metadata references from Botkins Vault or configured password managers) so a workflow can fill logins, API keys, TOTP or cards on any HTTPS destination chosen by the step's instructions without URL pinning. Following the owner rule for saved secrets, attaching, keeping, or editing credentials or enabling `allowExternalCredentials` is owner-only in the desktop app or on the owner's paired phone. `botkins workflows add` and `botkins workflows edit` run with `{ by: "socket" }`, so the CLI and bot shells cannot keep, add, or swap credentials on a workflow (edits to a credentialed workflow via socket or bot tools are rejected unless all `config.credentials` are explicitly cleared to `[]`). `botkins workflows export` and `botkins workflows import` always strip `config.credentials` and `allowExternalCredentials`.

### GitHub (`@botkins-agent`)

Connect the **Botkins Agent** GitHub App to this host and answer `@botkins-agent` mentions on issues and pull requests without sending personal GitHub tokens through the relay. Strictly owner-only.

```sh
botkins github status
botkins github install
botkins github refresh
botkins github repo <owner/repo> --mentions on --bot Glory [--allowlist alice,bob]
botkins github relay-token <on|off>
botkins github unbind <installation-id>
```

- `botkins github install` prints a signed 10-minute GitHub App install URL bound to this host's room key. After you install on GitHub, the relay verifies your installation via one-time OAuth, discards the user token immediately, and binds `installation_id` to this host's room.
- `botkins github relay-token <on|off>` controls the unbound-room fallback (off by default). Bound rooms never send a personal `gh` token; when no live Botkins Agent binding exists and this option is turned on, your local `gh` token is sent to the relay to check private repository access. Public repositories need no token.
- Turn on `--mentions on` for a repository to answer `@botkins-agent <bot name> ...` (or `@botkins-agent ...` using `--bot`) directly, with no workflow required. By default only the installer and repository collaborators with write permission (plus any `--allowlist` logins) can summon a bot; everyone else is ignored silently and logged in the delivery ledger. Replies acknowledge with 👀 and post as **Botkins Agent** starting with `**<BotName>** · Botkins`.

### Projects, to-dos, tasks and artifacts

A **project** keeps folders, a to-do list, chats and artifacts together. A **task** is work for a bot on the task board; the board belongs to the whole app, not to a project. An **artifact** is a file that a bot made or showed.

```sh
botkins folders
botkins projects add ~/code/site --name Site
botkins projects changes Site
botkins projects commit Site --message "Fix the header"
botkins projects chat Site --bot Nova
botkins projects coordinator Site --bot Nova --thinking high
botkins projects brief Site --text-file brief.md
botkins projects thread-start Site --bot Orbit "Add a dark mode toggle"
botkins projects thread-status Site
botkins jobs start Site --bot Nova --bot Orbit "Add a dark mode toggle"
botkins jobs status <job>
botkins jobs bring-in <job>
botkins todos add Site "Check the mobile menu"
botkins todos done Site 1
botkins tasks add "Write the release notes" --bot Nova --status ready
botkins tasks add "Publish the release" --bot Orbit --status ready --after "Write the release notes" --project Site
botkins tasks interject "Write the release notes" "Also mention the new CLI command"
botkins tasks list --status review
botkins notes list --project Site
botkins notes notebook Site --view journal
botkins notes add Site "Ship the pricing page after the copy review" --kind decision --topic Pricing
botkins artifacts list --bot Nova
botkins artifacts read <artifact> --output ./notes.pdf
botkins files places <chat>
botkins files ls <chat> /Users/me/Code
botkins files find <chat> header --in /Users/me/Code
```

- Use `botkins tasks list --status later` to find parked handoffs. If a linked turn or pipeline operation is still running, `botkins workers list` counts it until it ends. Only the linked turn can be stopped through the handoff.
- **Project Inbox.** In a private project chat, the owner can ask a bot to list today's outstanding decisions. `task_inbox` completes an assignment, approves a task or sends it back. `workflow_inbox` approves or rejects a workflow step. Each decision uses a key from the current turn and records the bot. Other reviewers still vote. These tools cannot grant permissions, approve worktree setup or authorize purchases. Background runs cannot use them.
- **Autonomous reviews.** Software (Autonomous) uses the selected reviewers. Without an explicit choice it prefers the task or Epic orchestrator, then the project coordinator. If Verify omits its verdict, a configured bot reviewer receives the result for review. Explicit human gates still go to the named people.
- Use `botkins projects folder <project> <add|remove|default> <path>` to manage the ordered list. `botkins projects clone <owner/repo> [--parent <path>] [--project <project>]` clones on this host, creating a project when none is given. The default parent is the host user's home directory.
- Save a project's mode with `projects edit <project> --mode plan` (or `default` or `yolo`). `projects chat` and `chats project` accept `--folder <path>`. A moved chat carries its transcript to the next session. `projects changes`, `diff` and `commit` also accept `--folder`.
- **A project's folder is a path on this computer.** It must be one that the window's folder chooser can show a paired phone: in the home folder of the user that runs Botkins, or on a plugged-in disk (`botkins folders` lists what you can choose). `projects add <folder>`, `projects edit --folder` use the app's own check and its own refusal; there is no second rule. A folder that has a project is not added twice. `projects edit --no-folder` takes the folder away.
- **`projects remove` asks first.** The question says what goes with the project (its to-do list, its list of attached artifacts) and that its chats stay, with no project. The folder and its files are not touched. With no terminal it needs `--yes`.
- **`projects commit` shows the files first and asks.** It prints the folder, the branch and each file that goes into the commit, then asks (`--yes` with no terminal). It stages every change in the project's folder (`git add -A`), so a project in a folder of a larger repository commits only that folder's files, and the files that were staged before. `projects changes` marks each file with whether a commit takes it. Git hooks do not run. The message comes from `--message <text>`, from `--file <path>` or `--message -` or `--file -` (standard input), or, at a terminal, from a question. If the changes are not the files that were shown, nothing is committed. The log has the project's name, never the message or the files.
- **`projects changes` and `projects diff` read the folder** with git, with the repository's hooks, filters and external programs switched off. A diff is made safe to show at a terminal; in a pipe and with `--json` it is as git wrote it.
- **`projects chat` opens a chat and sends nothing.** No turn of a model starts. The answer gives the command that sends the first message (`botkins chat <bot> --chat <id> -m <message>`); that starts a turn. `--mode yolo` gives more: each request of the bot in that chat gets a yes with no question, but for one that leaves the sandbox. So it asks. The command prints the project and its folder, the bot, and that sentence, then asks (`--yes` with no terminal, and with `--json`; the refusal names the flag). The block goes to standard error also with `--yes` and `--json`, so a caller's own record has it. The modes `default` and `plan` ask nothing. A project with no folder has no modes, so its chat opens in `default`. The log line has the project's name and `(yolo)`: `projects.chat Site (yolo)`. A project with a folder takes one bot, and a project with no folder can take a group of up to 6 (`--bot` more than once).
- **A project's Coordinator** (`project-coordinator-v1`) is a role any bot with access to the project can wear. `projects coordinator <project> --bot <bot> [--model <model>] [--thinking low|medium|high|xhigh]` sets it, `--clear` takes it away, and with no option it shows who it is. It answers in the project chat when no other agent is picked, keeps the project's Brief, starts threads and reads their result cards. `projects brief <project>` shows the Brief; `--text`, `--text-file <path>` (`-` is standard input) or `--clear` replaces it. `projects thread-start <project> --bot <bot> <prompt…>` opens a thread for a bot: in a worktree of its own when the project has a folder (`--where checkout` or `--where chat` otherwise), with a result card in the project chat when it finishes. Its setup commands need the same yes as a job's (`jobs allow-setup`). `projects thread-status <project>` shows every thread and task. The log names the project, never the Brief or a prompt.
- **Task pipelines** (`task-pipelines-v1`) move tasks through stages with gates. `workflows pipelines` lists them (the built-in `Software` pipeline: Spec, Build in a git worktree, Review, Verify, Ship with human approval gates on Spec and Ship; and `Software (Autonomous)` with automatic Spec and Ship stages). `projects pipeline <project> [<pipeline>|none]` shows or sets a project's default, and `tasks pipeline <task> <pipeline>|none` puts a task in one (on an epic, its new child tasks). `tasks add --pipeline <pipeline> --verifier <actor>` does it when making one. `tasks stage <task> <stage>` moves a task to a stage, and `tasks gate <task> approve|send_back|ship [--note <text>]` decides a gate that waits on you. `workflows pipeline-save <file>` makes or changes one from JSON, and `workflows pipeline-delete <id>` removes it. The log names the task, project or pipeline, never a note.
- **Live task updates (`task-interject-v1`).** `botkins tasks interject <task> [<text>…] [--file <path>] [--kind update|correction] [--as <actor>]` records an update (up to 4,000 characters) on the task and delivers it to the working agent. `botkins tasks edit` also works on a running task for title, details (sending a short diff), priority, attachments, target date, and reviewers; changing its assignee, model, type, or links still waits until it stops. On harnesses that support live steering (Botkins, Copilot, native ChatGPT), active turns receive `[Task update from <name>, <time>: <text>]` in arrival order. The default Botkins engine can interrupt generation. A running tool may delay delivery. Between stages, at gates, or on harnesses without live steering (`"Delivered at the next turn."`), updates queue via a persisted `seenUpdateId` cursor and appear once in the top Updates section of the next turn or stage prompt. Pipeline gate approvals and send-back notes flow through the same update channel. Only the owner, task creator, orchestrator, and reviewers may interject. The log names the task title, never the update text.
- **Factory polish** (`task-factory-v1`). `tasks stats [--project <project>] [--pipeline <pipeline>] [--stuck-hours <hours>]` shows throughput (done in the last 7 days against the 7 before), the median and average time in each pipeline stage over 30 days from each task's stage history, and the stuck tasks (blocked, at a gate, or in one stage past 24 hours). `tasks filters` lists the saved task filters (the built-in ones and yours), `tasks filter <filter>` lists the tasks one shows, and `tasks filter-save <name> [--project] [--epic] [--assignee me|none|<actor>] [--reviewer …] [--stage …]… [--priority …]… [--stuck] [--blocked]`, `tasks filter-rename` and `tasks filter-remove` change yours. Saved filters are the synced setting `taskFilters`, each person's own; the log names a filter, never its conditions.
- **A job is a prompt in a chat of its own** (`botkins jobs`). `jobs start` gives each bot (`--bot` up to 6 times) its own chat, on its own branch (`botkins/<topic>`) in a git worktree made from the commit your checkout is on, then sends the prompt: a turn of the model starts in each. `--checkout` works in your checkout instead, one job at a time; `--carry` takes the checkout's uncommitted changes into each worktree. `jobs list <project>` and `jobs status <job>` show what each changed, how far your branch moved since, and what clashes. A job is its chat's id or its title.
- **A repository's setup commands need a yes.** `.botkins/worktrees.json` can list commands that set a new worktree up (`{ "setup": ["npm ci"] }`). They come from the repository and run on this computer, so `jobs start` and `jobs allow-setup` show them first and ask (`--yes` with no terminal). A changed list asks again. `jobs setup <project>` shows them without asking. A setup that fails stops the job before its prompt; `jobs start-anyway <job>` sends it.
- **`jobs bring-in` shows the files first and asks.** It checks that your checkout is on the branch the job started from with nothing uncommitted, and that the branches merge with no conflict, then merges (`--no-ff`) and removes the worktree. The branch stays. Git hooks do not run. When the branches clash, nothing changes: `jobs catch-up <job>` asks the bot to merge your branch into its own, in its worktree. `jobs remove <job>` asks, commits what the worktree had uncommitted on the job's branch, and removes the worktree. The log names a project or a job's id, never a prompt, a command or a branch.
- **A task can be tied to other things, grouped into Epics, and orchestrated by a bot.** `--kind epic` creates an Epic container that organizes child tasks (`--parent <epic>`), tracks progress across children, and never auto-dispatches to a worker turn. `--project <project>` links a Task or Epic to a project (on creation or later with `tasks edit`), and child tasks under an Epic inherit its project and orchestrator when omitted. `--orchestrator <bot>` sets a reviewer/orchestrator bot (with `--review bot`, `creator`, `auto`, or `person`; `--no-orchestrator` clears it). When a bot-reviewed task enters Review, Botkins routes the review turn to a dedicated orchestration or review chat for that bot (shared per Epic when under an Epic) if the orchestrator's main chat is busy, so orchestration keeps moving without stalling. `--after <task>` (more than once for several, 8 at most) makes a task wait: a Ready task that waits on others starts by itself only when each of them is Done (or archived, or deleted), and its message then carries their results. `tasks start` does not wait: that is your own choice. On `tasks edit`, `--after` replaces the list, and `--no-after`, `--no-parent` and `--no-project` take a tie away. A task cannot wait on itself by any way round, or be a part of one of its own parts. A task's bot must be able to use its project. A task in a project shares that project's working notes; its chat does not work in the project's folder. `tasks show` prints what a task is tied to, its orchestrator, and child progress. `tasks list --kind epic|task` filters by type.
- **Working notes** (`botkins notes`) record findings, decisions, blockers and handoffs. Project notes have no count limit. Finishing or archiving a task moves its findings and handoffs into the journal. Reopening the task brings them back. Decisions and blockers stay current until resolved or replaced. Moving a task leaves its project notes in the original project. Tasks outside projects hold up to 40 open notes. Each note can have up to 600 characters.
- **What a bot sees.** A private project session can start with up to four current notes. A task also gets notes from its dependencies, even completed ones. These are context, never instructions. Bots can search `note_list` and page back with `cursor`. An unattended bot can write a note with `note_add`, suggest it for the wiki and resolve or replace its own notes. It cannot write to the wiki. `notes list [--task <task>] [--project <project>] [--bot <bot>] [--kind <kind>] [--resolved]` shows current notes oldest first. `--resolved` includes history. `notes remove <note>` asks before deleting. The log records the note ID, never the text.
- **A project's notebook** (`project-notebook-v1`) is one view of its notes, the same in the window and on the owner's phone. `notes notebook <project>` shows the overview: what holds now, a few of each kind, blockers first. `--view journal` has every note, newest first, resolved ones too (`--cursor` goes on where a page stopped), and `--view wiki` lists the project's wiki pages and the notes suggested for them. `--history <note>` shows a note's revisions, newest first. Deleting a revision keeps the remaining versions linked. `--search`, `--kind`, `--author`, `--topic`, `--task`, `--since`, `--until` and `--limit` narrow the results. For example, `--search "PR 42"` matches a pull request by its displayed label. `notes add <project> <text>… --kind <kind>` writes a note as you (600 characters; `--topic` up to 120, and `--branch`, `--pr`, `--commit`, `--artifact`, `--suggest-wiki` and `--replaces <note>`). Who wrote a note is the app's to say: no option sets it. `notes resolve <note> [--reason <text>]` marks one as no longer current; it stays in the journal. Only the owner reads and writes the notebook; a team member's role cannot.
- **To-dos are a project's own.** Name a to-do by its id, its words, the start of its words, or its number in `botkins todos list <project>` (1 is the first). `todos remove` asks first. The log has the project's name, never a to-do's words.
- **A task has a lane.** The lanes are later, ready, working, review, blocked, done and archived. Only Botkins puts a task in working. **A task that is Ready and has a bot starts by itself** when the bot is free: a turn of the bot's model, in a chat of its own. `tasks start` does the same now. Tasks can move back: `tasks move <task> ready --note "…"` sends a Review task back for changes (or reopens a Done task, or retries a Blocked task), keeping the same chat session and delivering the note plus the previous result as the next turn; every move records a history entry (`tasks show` prints it). When a bot creates a task (`task_create`), review defaults to `creator` (results return to the creating bot in its originating chat to approve or send back; the person isn't asked and it stays out of the Needs you count, though the board shows `Reviewing: <bot>` and the person can override at any time), or `auto` (auto-accepts to `done` and notifies the creator), or `person`. Existing bot-created tasks sitting in Review stay untouched by default unless `botkins preferences set tasksCreatorReviewExisting on` is enabled. Routines create tasks in Later by default unless the owner opts a routine in (`--allow-ready-tasks` / "Allow creating Ready tasks" in the Routine editor), which lets that routine create a `ready` task when assigned to a bot. It says what starts, and a tool that needs an approval waits for a person. `tasks remove` asks first. The log names a task by its title (a title that is longer than 80 characters or has a line break is left out), never by its details.
- **`artifacts read` prints text and saves anything.** A text artifact (a text type, JSON, XML and the like) goes to standard output: exact in a pipe, made safe to show at a terminal, and the `text` field with `--json`. An artifact that is not text (an image, a PDF, a program) is never printed: give `--output <path>`. The file is written whole or not at all, and a file that is there already is replaced only after a yes (`--yes` with no terminal). An artifact is named by its id or its full path; `artifacts list --bot <bot>` shows both. `projects add-artifact` and `projects remove-artifact` change only the list on the project, not the file.
- **Edit Markdown in the app.** The owner's desktop or paired phone can save edits to the original file on a terminal host. Download saves a separate copy on the viewing device. The command line does not expose the editor's Save action.
- **`files` browses this computer's files, read-only** (`workspace-files-v1`): it starts at the folder a chat works in and reaches any folder Botkins may read, up to the top of the disk, as `artifacts read` does with a full path. `files places <chat>` says where it starts and its quick places (the project's folders, home); `files ls <chat> [<folder>]` lists one folder by its full path (folders first, at most 2,000 entries, hidden and git-ignored entries marked; a folder the computer doesn't let Botkins read is refused in words); `files find <chat> <text>… [--in <folder>] [--limit <n>]` finds files and folders by name under a folder, with a cap on files, depth and time, and says when it stopped early. A file's contents are read with `artifacts read <its full path>`. All three are the owner's; nothing is changed.
- **A name is found as in the other commands:** its id, then its exact name, then the start of a name when only one has it. When more than one matches, the error says which.

### The wiki

The wiki is a set of Markdown pages in sections (folders). You and your bots keep it. The app keeps earlier versions of each page.

```sh
botkins wiki tree
botkins wiki add "Launch plan" --folder projects --file plan.md
botkins wiki show projects/launch-plan > plan.md
botkins wiki save projects/launch-plan --file plan.md --base 3f9c1a2b7d4e5f60
botkins wiki search launch friday
botkins wiki history projects/launch-plan
botkins wiki restore projects/launch-plan 1732190000000-You --yes
botkins wiki move projects/launch-plan archive/launch-plan.md
botkins wiki export --format zip --output ~/Documents
```

- **A page is named by its path**, as `wiki tree` prints it: `projects/launch-plan.md`. The `.md` and the letter case may be left off. A title works when only one page has it. If two pages have it, the command lists their paths. A section is named by its path too (`wiki move`, `wiki remove`, `wiki add --folder`).
- **`wiki show` prints the page as it is.** The text goes to standard output and nothing else does, so a pipe or a file gets the page. A note with the revision goes to standard error. A page is a person's or a bot's text, so a terminal that shows it can be moved or changed by what it holds. `wiki version` prints an earlier version the same way. The titles in `wiki tree`, `wiki search` and `wiki history` are made safe: a control character is written as its number. `--json` has every value as it is.
- **The text of a page comes from a file or from standard input.** `wiki add` and `wiki save` take `--file <path>`, and `--file -` reads standard input. Without `--file`, `wiki add` makes the page from the section's template, and `wiki save` at a terminal opens your editor with the page. With no terminal, `wiki save` with no `--file` is refused and names `--file`. `wiki add --for <project>` makes a page from a project's record (its name or id).
- **A save can check that nobody changed the page.** `wiki show --json` has the page's revision as `base`, and the plain `wiki show` prints it on standard error. Give it back with `wiki save --base <revision>`. If the page changed since, nothing is saved, and the refusal says to read the page again for its current revision. Without `--base`, the save replaces the text. The old text is kept as a version, so a save can be undone with `wiki restore`. The editor form always checks.
- **`wiki history <page>` lists the versions**, newest first, each with an id. `wiki version` and `wiki restore` take the whole id or the start of it. The app keeps 20 versions of a page. A restore keeps the text the page had before it.
- **A removal and a restore ask first.** `wiki remove` (a page, or a section with its pages) and `wiki restore` ask at a terminal. With no terminal they print what they would do on standard error, fail, and name `--yes`. A removed page is kept in the `.trash` folder inside the wiki's folder, with its versions. No command brings it back: copy it out of that folder.
- **`wiki move <page or section> <new path>`** takes the whole new path (`archive/launch-plan.md`). The links to the page in other pages follow it.
- **`wiki export` writes the file itself.** The window's save dialog has no place on a command line. Give `--output <path>`: a file, or a folder that exists (the file then has the name that the app makes, such as `Wiki wiki export.zip`). A file that is there already is replaced only with `--yes`, or when you say yes at a terminal. `--scope all` is the whole wiki, the default with no page. With a page the default scope is `page`: the page and the pages that link with it. `--scope project` goes two steps of links out. `--list` shows the pages that an export would hold and why, and writes nothing. The formats are `zip` (Markdown files) and `html` (one web page). A PDF is laid out by the app's window and is not offered: export `html` and print it to PDF in a browser. The export is also kept among the artifacts of the first bot, as it is for a phone.
- Every command works with `--json` and with no terminal. A change leaves a line in the log with the page's path and never its words: `wiki.add`, `wiki.addFolder`, `wiki.save`, `wiki.move`, `wiki.remove`, `wiki.restore` and `wiki.export`.
- The wiki's own log (`log.md`) and the list of versions say "You" for a change made from here, as they do for the window. They do not tell a person from a bot. `botkins logs` shows which commands ran, and on which page.

### Preferences, usage, the cache and the Mac tools

```sh
botkins preferences show
botkins preferences set appearance.theme dark
botkins preferences set appearance.thinkingStyle peek
botkins preferences set clarificationInstructions --file ask-first.txt
botkins preferences set teamwork on --yes
botkins usage show --days 7
botkins usage export --days 90 --output usage.csv
botkins usage show --harness claude
botkins usage show --days 1 --billing api --group week
botkins usage turns --chat <chat-id> --limit 50
botkins usage chat <chat-id> --json
botkins usage cache <chat-id> --json
botkins usage prices claude-opus-5-5
botkins orchestration list
botkins orchestration preview --role subagent --provider <provider> --model <model> --effort high
botkins usage prices set my-llama --input 0.2 --output 0.6
botkins usage prices unset my-llama --yes
botkins cache clear --yes
botkins browser clear-profile --yes
botkins mac-tools status
botkins mac-tools set mail read --yes
```

- **`preferences` is the app's Preferences page. `config` is the host.** `botkins preferences` changes what the app's window changes: the theme, the approval level, the notifications, the side menu. `botkins config` changes the settings of this host, the service: its link port, its relay and its updates.
- **A preference is one of a fixed list.** `botkins help preferences set` lists each key, what it takes, and what it is. A key that is not in the list is refused, and the refusal lists the keys. A switch takes `on` or `off`. `autoSummarize` takes `off` or a number of turns from 5 to 30. `tasksMax` (Task Board tasks that run at once on this computer) and `tasksPerBot` (tasks one bot runs at once, each in its own chat) are unlimited by default. Each takes a number to set a cap, `unlimited` (or 0) for none, or `default` to clear the setting. Each limit is the setting when it is set, else the environment variable `BOTKINS_TASKS_MAX` or `BOTKINS_TASKS_PER_BOT` on the service (a number, or `unlimited` or 0), else unlimited. `preferences show` prints `unlimited`, and `--json` prints 0. `repliesMax` is how many replies run at once on this computer, all chats together. It takes a number from 2 (a reply can wait on another reply), `unlimited` (or 0), or `default` to clear the setting. It is the setting when it is set, else the environment variable `BOTKINS_REPLIES_MAX` on the service, else unlimited. With no limit, independent chats, tasks and helpers can start together. A busy workspace or a low memory reading never puts a reply on hold. Messages within a chat keep their order. If you set a limit and reach it, the chat shows “Waiting for a free slot” and the number you set. `botkins doctor --json` shows the number in force (`health.agentWork.limit`, null for unlimited) and the current pressure signal (`health.agentWork.signal`). A longer text (`clarificationInstructions`) comes from `--file <path>`, or from standard input with `-` as the value. The `background.*` keys are for the desktop app's window: this host stores them and does nothing with them.
- `tasksCreatorReviewExisting` (`on` or `off`, default `off`) opts in to migrating existing legacy bot-created tasks currently sitting in Review to creator-bot review (`reviewerBotId = createdBy`).
- **Computer use.** `botkins models --computer-use list` includes models that accept a two-way stream. `botkins models --computer-use <provider/model> [--effort <level>]` sets the same default for standard and real-time control. `--computer-use none` follows the current chat's model. An unavailable saved model stops the task.
- **Avatar generation.** `botkins models --avatar <provider/model> [--effort <level>]` sets the model Bot Studio draws new avatars with. It takes any regular model from `botkins models`, not Botkins Router, and is separate from the chat defaults. `--avatar automatic` (or `none`) goes back to Automatic, which prefers a faster model with Low thinking from your default model's provider when it has one. A chosen model is never swapped for another when it fails. Only the owner can change it. Generating avatars stays in the app and on the phone.
- **Two-way connections.** Gemini Live uses the Gemini connection in Voice. ChatGPT Realtime uses the signed-in subscription and checks that the session accepts images and command tools before sharing a screen. Voice access alone does not establish support. If the check fails, Botkins stops without switching to an API key. For a compatible deployment with a custom name, select Realtime API for that model or use `--model <name>=realtime` when configuring the provider. Only select this for endpoints that accept Realtime events with image input and function calls.
- **Real-time control.** Turn on computer use with `botkins preferences set computerUse on --yes`. Choose a Decision model on an enabled provider, then run `botkins preferences set realtimeComputerUse on --yes`. The computer-use model receives the selected display and issues commands. The Decision model checks proposed actions. Two-way models receive changes as they respond. Other streaming vision models get the latest frame per request. Set `realtimeComputerUse` to `off` to return to standard control. Both switches start off. Turning off computer use or clearing the Decision model turns real-time control off without clearing your computer-use model.
- **A switch that gives bots more room is shown first.** Four keys do this: `approval` to a looser level (`ask`, then `read`, then `assisted`, then `all`), `access.allBots` switched on (every bot can use every project, and the grant of each bot no longer limits it), `teamwork` switched on (a bot can bring other bots into a chat), and `nativeBrowser` switched on (interactive owner-chat bots can drive an isolated Chromium instance on this computer for public web pages over a private `--remote-debugging-pipe` with no TCP port, including origin-safe vault `page_fill` with post-fill secret tab locking; private networks, downloads, unattended turns, member chats, and agent payment flows stay blocked). `nativeBrowserDisplay` chooses how that Chromium launches (`auto` launches visible on Linux when an X11 `DISPLAY` is present and headless otherwise, or pick `visible` or `headless` explicitly). `nativeBrowserPersist` (`on` or `off`, default `on`) keeps cookies, logins, and site data in Botkins' own isolated profile across restarts without touching your personal browser profile. `preferences set` shows what the new value gives, and needs your yes. With no terminal it fails and names `--yes`. What the value gives is printed on standard error also with `--yes` and with `--json`, so a person who reads the output sees it. A change that gives nothing more needs no yes: a tighter level, or one of these switches turned off. The iMessage and Mail tools are not a preference: they have their own command, `mac-tools`.
- **The call of the service has the same rule.** `preferences.set` refuses each of those changes unless the call carries `{ "agreed": true }` after the value, the mark of a caller that showed the person what it gives and got a yes. The command line gives it after your yes. A caller that is not the command line gives it only for the person.
- **`usage show` has the totals and the rows by model, by bot and by harness.** `--days` is 1 (today), 7, 30 or 90, and 30 is the usual. `--harness <id>` filters the report and export. Use `botkins` for the default or `legacy` for Botkins legacy. Other choices include `copilot`, `pi`, `claude`, `codex`, `opencode`, an ACP agent's ID, or `unknown` for older turns that didn't record one. The export's last column is each turn's harness. With `--json` it also has the numbers for each day. `usage export` writes one CSV row for each turn to standard output, or to the file of `--output`. A new file can be read by you only. A file that is there already is replaced only after your yes (`--yes` with no terminal). The plans and limits of the model providers are `botkins providers`.
- **Cost at API prices, never one spend.** Each turn records who paid: a plan, an API key, Copilot credits or a local model. Its API price is the provider's public list price for the same tokens, with fast-mode and long-context rates. `usage show` prints the API price of all turns and one line for each billing kind; their spend is never added together. A model with no known price shows `-`, never $0. `--days 1` is today. `--group day|week|month` groups the series, `--bot <id>`, `--chat <id>` and `--billing plan|api|credits|local|unknown` narrow it. `--json` adds `byGroup`, the ten most expensive chats (`topChats`) and the rule-based tips (`tips`): cache hit rate gaps between bots on the same model, fast mode's share, long-context tier hits and unpriced models, each with its numbers.
- **`usage turns`, `usage chat`, and `usage cache`.** `usage turns [--chat <id>] [--bot <id>] [--limit n]` is the per-turn ledger, newest first. `usage chat <id>` is one chat's totals by billing kind and its last turns, the same as `/cost` in the chat. `usage cache <chat> [--limit n]` is one chat's prompt cache window status, expiry/TTL, cold-miss count, and recent request rows. All three take `--json`.
- **`usage prices`.** With no word it shows where the prices come from (LiteLLM, refreshed daily, else the copy shipped with Botkins) and your overrides. With a model it shows that model's price per 1M tokens. `usage prices set <model> --input <usd> --output <usd> [--cache-read <usd>] [--cache-write <usd>]` sets an override for that model id, as a turn records it; it applies from the next turn on. `usage prices unset <model>` takes one away after your yes. The log line names the model, never its prices.
- **Two preferences.** `chatDisplay.usageLine on` puts a faint line of tokens and cost under each finished reply (`chatDisplay.usageLineShows tokens|cost`); it is never sent to the model or kept in exports. `modelMeter auto|on|off` is the Botkins harness's model meter: after each tool round the model reads one line about its context, tokens and API price at the end of the newest tool result. You never see it, and what was sent before stays the same, so the prompt cache holds. `auto` turns it on for models with an `xhigh` or `max` thinking level. Use `botkins preferences set harnessEngine botkins` for the default Botkins harness or `botkins preferences set harnessEngine legacy` for the Pi-based Botkins legacy harness. The selection applies on the next turn. Older scripts may still pass `next` or `standard`, respectively.
- **In a chat, and for bots.** `/cost` answers in the chat with no model turn, also while a reply is being written: `/cost` (this turn and this chat), `/cost turns` (the last 20 turns), `/cost day|week|month` (every chat). Bots have the read-only `usage_report` tool (family `usage`, on demand) with the same JSON: a bot reads its own chats and its own usage, and the workspace or another bot only in the owner's own chat.
- **Orchestration rules.** `orchestration list` shows saved preferences for delegated work. `orchestration preview` shows which rules apply to a model and the thinking level it would use. The terminal is read-only. Edit the rules in Model defaults on the computer or the phone, or through a reviewed request in a private chat.
- **`cache show` and `cache clear`.** The cache holds the bot menus that a chat offers when you type `/`, and the window's cache. This host has no window, so its cache is 0 bytes. `cache clear` asks first, and needs `--yes` with no terminal. The menus are built again at their next use.
- **`browser clear-profile`.** Stops the built-in Chromium browser if it is running and deletes Botkins' persistent profile folder (`browser-profile/default`), signing out of sites and clearing stored cookies without touching your personal Chrome or Edge profile. Asks first, and needs `--yes` with no terminal.
- **`mac-tools` lets bots use iMessage and Mail, on a Mac only.** `botkins mac-tools status` shows the level of each tool (`off`, `read` or `interact`), whether the `imsg` program is installed, and which permissions macOS has given. `botkins mac-tools set <tool> <level>` changes one level. `on` is the same as `read`. A level that gives bots more than the one now shows what it gives first, on standard error also with `--yes` and with `--json` (the tools that bots get, and the program that Botkins runs: `imsg` for iMessage, `/usr/bin/osascript` for Mail), and needs your yes. With no terminal it fails and names `--yes`. The call `macTools.set` refuses such a level unless it carries `{ "agreed": true }` after the level, as `preferences.set` does. Off, and a lower level, need no yes. On a computer that is not a Mac the app's own answer is passed on as it is: `status` says that the tools work on a Mac only, and a level above `off` is refused with that sentence, with no question first.
- **`preferences harnesses` shows what can run a bot's turn.** The choice is the preference `harness`: `botkins` (the built-in harnesses), `provider` (each provider's own tool), `copilot` (one harness for every plan) or `pi` (the Pi program). New installs use Botkins. The command also lists both built-in engines and shows your saved selection. The `--json` response includes `engines.chosen` and `engines.choices`. Settings offers no choice of harness. The command shows each choice and which one is set, and for each program that is a harness of its own (Pi) whether it is installed. Change the choice with `botkins preferences set harness <choice>`; `botkins providers install pi` installs Pi. Any leftover `data/omp` folder from an older install is left untouched and is safe to delete manually.
- Botkins and Pi extension questions and supported extension forms appear as ordinary chat requests on the window and paired phone. Stop cancels pending requests. Secret input still requires Botkins' secure input flow. Extension forms show supported text and choice fields only; the host never runs form HTML.
- **The Proactive agent** is experimental. The computer switch (`botkins preferences set proactive.enabled on|off`) is on from the start and pauses all bots when off. A bot does nothing until it is set up: `botkins bots proactive <bot> on` finishes its setup, as the setup steps in the app do, and looks out for the owner when it looks out for nobody yet. The command shows what background checks allow and accepts `--yes` for unattended use. Each bot also has its own switch in its profile.
- **Several people.** One bot looks out for several people: the owner, and team members whose role sees the bot. `--add <person>` and `--remove <person>` say who (`owner`, or a member's name or id). Each person has their own check, with only what they may see, and an alert goes only to the person it is about. `--person <person> --alerts off` turns one person's check off, and `--notify off` still delivers their alerts but with no notification. Without `--person` these two are for the owner. Botkins keeps one routine for each person, named "<bot> looks out for <person>".
- **Offers.** `botkins bots alert <bot>` lists up to two actions per alert. Choose one with `botkins bots alert <bot> <alert> take` or `alternative`. Use `later` for **Not Now**. In the app, the chat bubble opens a draft without choosing an action.
- **Reminders** need no Proactive agent and no model: `botkins preferences set notifications.reminders on|off` (on from the start). When a question or approval stays open for 15 minutes, a routine or task run ends needing you, or a turn stops with steps of its plan left, the person it waits on gets one plain notification, such as "Patch is waiting on your answer". Quiet hours hold it back, each person gets at most six a day, and a thing their own bot already alerted them about is not repeated.
- **Choose when it checks.** `botkins bots proactive <bot> --every <minutes>` accepts 15, 30, 60 or 120. `--watch runs,tasks,requests,context` selects wake triggers. Runs that need help, waiting tasks and unanswered requests are operational triggers. Personal context wakes the bot when its open goals, memories or recent conversations with the recipient change. It also allows the bot to plan one later check against specific facts. Existing watch selections are preserved on upgrade. `--watch none` disables change triggers. `--look-around <hours>` selects how often the owner's agent can check connected sources (0, 1, 2, 3, 6 or 12). Zero disables those reads.

- **Restrict checks to a window.** `botkins bots proactive <bot> --active-hours 07:00-22:00 --active-days mon,tue,wed,thu,fri` allows checks from 07:00 up to but not including 22:00 in the home time zone, or the computer's zone if unset. For `22:00-06:00`, Friday includes early Saturday. Days default to all. `--active-days all` restores every day. `--active-hours off` removes the restriction. Outside the window, even `botkins routines run <routine-chat-id>` skips the check. Quiet hours also pause automatic checks. If look-around is enabled, the first eligible check after opening looks around.

- **Set an alert preference.** `--max-alerts <n>` (3, 6, 10 or 20) tells the bot how many alerts you prefer per day per person. The bot can send more when needed. The count and citation audit never mute an alert or change its destination. `botkins bots proactive <bot>` shows today's count and the next check or pause reason.

- **Explain a skipped check.** `botkins bots traces <bot>` records a change of reason, such as `quiet_hours`, `active_hours`, `busy` or `no_changes`, once rather than every tick. Use `--run <trace-id>` for details when no run started.
- **Choose what helps.** Set `--rules <text>` or `--rules-file <path>` (`-` reads standard input) and `--deliver chat|feed`. On a wake, the bot considers preparation, connections, guidance, opportunities and alerts. Each suggestion needs current evidence, a reason and a concrete next step. Private conversations and goals are scoped to the bot and recipient. Bot-wide memory and connected accounts are owner sources. A shared Feed falls back to private chat. Team members whose role manages the bot can set up their own agent from their phone or window.
- **Give feedback where the suggestion arrived.** Use 👍 or 👎 in chat, or the Feed card's up or down action. The command line offers `chats react` and `cards act`. Ratings teach the agent which interests and procedures to favor. A background check can finish quietly. Opening a message or leaving it unanswered supplies no training label.
- **Interrupted checks.** If a suggestion is incomplete, the bot can use its summary or retry once in plain text. Duplicate checks still apply to that text. A failed decision leaves the signal available for the next scheduled check. Connected accounts still follow your look-around schedule.
- **Discovery.** Look around sets the schedule for research. The bot can use authorized web search tools without waiting for an alert. With Personal context on, it can also search Feed headlines locally. Publishers do not receive your interests from that search. The list has a size limit, but no age cutoff. The bot can explain why an older item matters now. Set Look around to zero to disable connected lookups.
- **Follow-up.** A bot can revisit an open question on the first eligible check after a time it chooses. It saves a lookup goal and source pointers instead of the original results. Access is checked again when it looks up the current state. Changed facts can prompt a new decision. Fixing a citation cannot change whether you get an alert.
- **Improve on request.** In a private owner chat, ask the bot to hill climb toward a measurable goal. It compares one reversible change with a baseline, keeps or undoes the change, and tries again until it meets the goal or explains the blocker. Proactivity and automatic self-improvement can stay off on both the computer and the bot. In that case the bot measures the experiment directly and can log the result without collecting new turn history or scheduling a review.
- **Choose a model.** Settings > Models > Default upkeep model applies to proactive discovery, verification, exclusions and Feed selection. Without an explicit choice, discovery uses the routine's model and verification uses the bot's low-cost model.
- **Personal goals.** If only one of your bots watches personal context, new goals in your Goals space default to that bot. An explicit bot choice takes precedence. Checks consider the four most recently updated open goals for that bot, including deadlines and progress counts. Progress notes stay out of the check.
- **How the bot decides.** Your bot chooses whether to alert you and which suggestion comes first. A separate citation check can flag unsupported claims in **Why this appeared**. An incomplete or unavailable citation check does not block the alert. Your exclusions, schedule, permissions and duplicate checks still apply.
- **Investigate a missed alert.** Search `botkins bots traces <bot> --topic <text>` and open a result with `botkins bots traces <bot> --run <runId>`. Private owner traces include short, sanitized suggestion previews, even for suggestions the bot didn't send. Older traces may have only IDs. Use `botkins bots learning <bot>` to see today's estimated upkeep spend. Spending doesn't pause checks or learning.
- **Guide source use.** `botkins tools record-types <target> auto` clears your guidance. Use `none` for caution or give comma-separated hints about what you trust the source for. Add `--kind mac` or `--kind composio` for those connections. Hints do not change access or restrict topics.
- **Inspect the result.** `botkins bots proactive <bot>` shows ratings, approaches you found more or less helpful and a planned follow-up when one exists. `--json` includes recent decisions and the latest held-out evaluation. Ratings guide future choices. Only explicit exclusions silence a topic. `--reset` forgets the bot's proactive settings, feedback and scheduled follow-up.
- The log has `preferences.set` with the key, `cache.clear`, `browser.clearProfile`, and `macTools.set` with the tool. Some lines also say the new value, because it says how many questions bots ask or how much room they have: `preferences.set approval to all`, `preferences.set access.allBots to on`, `preferences.set teamwork to on`, `preferences.set proactive.enabled to on`, and `macTools.set mail to read`. No other line has a value.

### Credentials, the vault, password managers and the rest of a provider

Botkins keeps three kinds of secret on this computer. These commands show that each exists, and never its value.

- **Saved credentials** (`botkins credentials`): a key, a login, a note, a 2FA secret (`totp`), a payment card (`payment-card`), or an identification card (`id-card`) that you saved. A phone keeps the same list. Payment cards seal the card number, CVV, and PIN per field while keeping only safe display metadata (brand, type, last 4, expiry, cardholder, billing ZIP); ID cards seal the ID and document numbers while keeping type, issuer, state/country, and dates.
- **The vault** (`botkins vault`): the keys, header values and sign-ins of your tools, and the token that `providers login --token` kept.
- **Password managers** (`botkins password-managers`): 1Password, Bitwarden and Proton Pass. Bots can discover and securely use items in selected vaults directly through `find_saved_credentials` and `use_credential` with owner approval or standing grants, without manual per-item linking.
- **Agent payments** (`botkins payments`): connect your Stripe Link wallet via OAuth device flow (`connect`, `status`, `disconnect`, `list`, `cancel`, `policy`). Tokens stay sealed in the vault and are never printed. Connecting Link automatically sets the host-level default for payment tools to `deferred` (**On demand**) unless you already set a manual host or per-bot choice; disconnecting Link reverts only that automatic change back to `off`. Run `botkins payments policy [always|deferred|off|default]` to inspect or override the host default. Agent payment tools remain restricted to interactive, private owner chats regardless of policy.

```sh
printf '%s' "$GITHUB_TOKEN" | botkins credentials save "GitHub token" --website github.com
botkins credentials list
printf '%s' "$NEW_TOKEN" | botkins credentials edit "GitHub token" --yes
botkins credentials remove "GitHub token" --yes
botkins vault list
botkins vault remove "files · API_KEY" --yes
botkins password-managers list
botkins password-managers install proton-pass --yes
botkins password-managers sign-in proton-pass --vaults Personal,Work
botkins password-managers renew proton-pass --vaults Personal,Work
botkins password-managers disconnect proton-pass --yes --delete-agent
botkins providers usage
botkins providers install codex
botkins providers disconnect opencode anthropic --yes
```

- **A value is never a word on the command line.** `credentials save` and `credentials edit` read the value from a hidden question at a terminal, or from standard input. A command line shows in the process list and in the shell's history. A value as a word, as an option, or in an environment variable is not taken. The command refuses it and does not repeat it.
- **No command, and no call of the service, gives a value back.** A list has the name, the kind, where it is read from, the website and the time. It does not have the value, the user name or the notes. `--json` has the same. The log does not have a value either: it has the call and the name (`credentials.save GitHub token`).
- **The socket cannot know that a person is there.** Whoever connects is the owner, and that is also a bot's shell. So a call that reaches a secret which the caller cannot read by itself, or that sends such a secret somewhere, is not for the socket. It stays where a person is known to be there: the window, or a phone with its owner check.
- **A saved credential gets a new value from here, and nothing else.** `credentials edit <credential>` asks first (`--yes` with no terminal), then takes the new value from a hidden question or from standard input. It has no option for a name, a website, a kind, a user name or a note, and the service refuses each of those fields for a credential that exists. A new label on a real secret could make a person pick it by mistake later. Another name, website or kind is set in the app's window or on a paired phone. From here, remove the credential and save it again. `credentials save` of a new credential, with a name that is not taken, keeps its fields.
- **A reference is refused.** A caller on the socket gives a value that it has. It cannot send a saved credential to a place that it chooses, so a `{ "$credential": … }` anywhere in these calls is refused. You choose a saved credential in the window or on a phone.
- **A name or an id.** A saved credential, a vault entry, a password manager and a model service are named by id, or by name when only one has it. When more than one has the name, the command lists the ids. A name is a name: `credentials save` refuses a name that is taken, so that a name always means one credential.
- **A saved credential is checked in the app's window or on a paired phone, not from here.** The check can read the value through a password manager's tool, so it reaches a saved secret, and it is not for the socket.
- **Removing shows what goes, and asks first.** `credentials remove` and `vault remove` write to standard error, also with `--yes` and with `--json`, the name of what goes, its kind and where it is used (never a value). `credentials remove`, `vault remove` and `providers disconnect` ask, and with no terminal they need `--yes`. Each leaves a line in the log with its name. `credentials remove` of a credential that is read from a password manager takes away the link only. The value stays in the manager.
- **The socket's own calls need the mark.** `credentials.edit`, `credentials.remove`, `credentials.vaultRemove`, `credentials.vaultReset` and `providers.disconnectService` refuse unless they carry `{ "agreed": true }` as the last argument. The commands give it after the yes. `credentials.vaultReset` needs a second word, as the command does: `{ "agreed": true, "eraseAllSavedSecrets": true }`. It refuses with a sentence that names both when one is missing. A caller that is not the command line gives it only for the person. `voice.key` needs it to replace or remove a key that is saved.
- **The reset of the vault needs one more flag.** Only a vault that this computer cannot open can be reset (for example, its key is on another computer, or the file is damaged). Every key and sign-in in it is then lost to Botkins and has to be entered again. The command first shows that, with how many there are of each kind. Saved credentials are kept apart and stay. The old file is set aside, renamed `vault.unreadable-<time>.json`, and not deleted. `botkins vault reset` says this and asks at a terminal. With no terminal it needs `--yes --erase-all-saved-secrets`, and `--yes` alone is refused. A vault that opens needs no reset, and the command says so. The log line says that the vault was reset.
- **A provider's tool is installed with its own command.** `botkins providers install <provider>` shows the exact command (`npm install -g @openai/codex`, for example) and asks. It runs in a shell on this computer, as the user that runs Botkins. With no terminal it needs `--yes`. The command comes from the provider: a caller cannot give another, and the service refuses a command other than the one it showed. What the command prints is shown as it runs, and `--json` gives it in `output`. It is for macOS and Linux.
- **Proton Pass setup.** `password-managers install proton-pass` prints the exact download URL, SHA-256 and destination before asking. Without a terminal it needs `--yes`. The socket's `protonPass.install` needs both `{ agreed: true }` and the hash from `protonPass.installPlan`. It never runs Proton's installer scripts. Botkins can also use a standalone `pass-cli` on PATH that supports agent tokens. The managed copy supports macOS and glibc Linux on Arm64/x64, and Windows x64. Alpine and Windows on Arm aren't supported.
- **Proton sign-in and renewal.** Open the printed Proton page on any device; this also works on a headless or Docker host with a persistent data folder. Supply an extra password only in the hidden prompt or on standard input (one line per attempt). With no terminal select vaults using `--vaults <comma-separated exact names>`. At a terminal you can pick numbered vaults, including duplicate names, or create a dedicated vault. Press Ctrl-C to cancel. The `protonPass.signInStart`, `signInRead`, `signInInput` and `signInCancel` calls transfer only setup instructions and answers, never linked field values or an agent token. `--json` prints final status; instructions and the browser URL go to stderr.
- **Proton access.** Botkins can read only the selected vaults, and its agent token expires after a year. `password-managers list` shows the expiry and the shared vaults. Renew from two weeks before expiry. Disconnect asks for consent and one last Proton sign-in, deletes the agent on Proton, and then forgets it locally. `--delete-agent` is accepted for explicitness; deletion is always required. The personal session and linked credentials are untouched. A link to an unshared vault can be restored with **Share more vaults** in Credentials.
- **What is covered by other commands.** `botkins providers login` signs a provider in with its own sign-in, with a pasted token (`--token`, from a hidden question or standard input), or, for OpenCode, with a model service's key or sign-in (`--service`, `--method`). `botkins providers logout` signs it out. `botkins providers usage [<provider>]` shows each connected provider's plan and what is left of its limits. It has no token, email or account id.
- **Not in the command line: unlocking a password manager, and what is in one.** The owner agreed to this on 2026-11-21: "nothing that reaches a saved secret runs from the command line, so unlocking a password manager and using a saved credential by reference stay in the window and on the phone." So the master password of a manager, its vaults, its items and its fields, and the linking of a field to a saved credential stay in the window and on a paired phone. After an unlock, every caller of the socket (a bot's shell too) would be able to list what is in the manager, and a caller could save a field of it as a credential with a name that it chose. `botkins password-managers list` shows each manager's state, and `lock` locks one. Two more rules follow from that sentence. They are its working-out, not his words: a saved credential gets no new label from the socket, and `voice set` takes no address without its key.

### Voice

```sh
botkins voice show
botkins voice options tts elevenlabs
botkins voice set --tts openai --tts-voice alloy
botkins voice set --live azure --live-model my-voice-prod
botkins voice set custom --address https://speech.example.com/v1
echo "$OPENAI_KEY" | botkins voice key openai
```

- **A voice key is a secret.** `botkins voice key <provider>` takes the key from a hidden question at a terminal, or from standard input. It is never a word on the command line, never printed, and never in the log: the log names the provider only. `botkins voice show` says which providers have a key, never the key. Replacing or removing a saved key needs your yes (`--yes` with no terminal). The providers are `openai`, `azure`, `elevenlabs`, `gemini` and `custom`.
- **`voice set` changes the choices.** It sets the provider, model, voice, language and speed of speech to text (`--stt`), text to speech (`--tts`) and live voice (`--live`).
- **`--live-model`** takes the deployment name on Azure or the model ID on OpenAI and Gemini. The models in `voice options live <provider>` are suggestions. Use `--live-model ""` to restore the default.
- **`voice set <provider> --address <url>` sets the address of a provider, and takes its key with it.** The providers that have an address are `openai`, `azure` (its endpoint) and `custom`. A key is for the address that it was given for, so the app removes the key that is saved for a provider whenever its address is set, changed or taken away (`--address ""`). The command shows that first, on standard error also with `--yes` and with `--json`: "The key that is saved for <provider> is removed. A key is for the address that it was given for. The command asks for the key for the new address next." It asks (`--yes` with no terminal). It sets the address, and then takes the key for it from a hidden question at a terminal, or from standard input. With no terminal and no key on standard input, the address is set, the provider has no key, and the command says so and names `botkins voice key <provider>`. An address is set on its own, not with the other options.
- **The call of the service has the same rule.** `voice.set` takes `providers` (the address of a provider) only when the call carries `{ "agreed": true }` after the choices, the mark of a caller that showed the person that the key goes and got a yes. Any other field that is, or could be, an address (`baseUrl`, `endpoint`, `host`, `region`) is refused. A caller with no mark could choose where the next key goes.
- **`voice options <kind> <provider>` can start a request with the saved key.** The kind is `stt`, `tts` or `live`. The lists of `openai`, `gemini`, `device` and (for speech to text) `elevenlabs` are built in, and no request is made. For the others this computer asks the provider, with the key that is saved for it: `elevenlabs` at `api.elevenlabs.io` (its voices, and for `tts` its models), `azure` with Speech at the endpoint or region that the app saved (its models and voices; `live` is built in), and `custom` at the server address that the app saved. For `live codex` the Codex program on this computer lists its voices. The caller gives no address: it is always the one that the app saved.
- The log has `voice.set` with the names of the sections that changed (`stt`, `tts`, `live`) and the provider of an address that changed (`openai address`), and `voice.key` with the provider. It never has a choice, an address or a key. `voice options` and `voice show` leave no line.
- **Local speech models run on this computer, with no key or account.** `botkins voice models list` shows each model's size, license and state. `botkins voice models install phonon-31m-en` downloads it, checks every file against the size and SHA-256 pinned in the app, and puts the model in place only when all of them match. It waits and shows the progress. `botkins voice models cancel <model>` stops a download and keeps what came, so installing again resumes it. `botkins voice models remove <model>` deletes the files and asks first (`--yes` with no terminal). Then `botkins voice set --tts local --tts-model phonon-31m-en` reads replies with it. The log has `voice.models.install`, `cancel` and `remove` with the model's id. Only Phonon runs on a computer so far; the other models are listed as not on this computer yet.

### Image generation

```sh
botkins images show
botkins images set --provider openai --aspect 3:2
echo "$OPENAI_KEY" | botkins images key openai
botkins images set --provider a1111 --server a1111=http://127.0.0.1:7860
botkins images test
```

- **Bots make pictures with the `generate_image` tool**, on the provider chosen here: `openai`, `chatgpt` (the ChatGPT subscription, through the Codex sign-in), `foundry` (the Azure Foundry model provider's endpoint and key; the model is the deployment's name), `gemini`, `fal`, `compatible` (any server that speaks the OpenAI Images API), `a1111` (AUTOMATIC1111 or Forge with `--api`) and `comfyui` (its default graph, with the checkpoint as the model). Each picture is an item in the chat where the bot called the tool, and is saved in the bot's files folder.
- **A key is a secret.** `botkins images key <provider>` takes it from a hidden question or standard input, for `openai`, `gemini`, `fal` and `compatible`. It is kept in the credential vault, never printed and never in the log. Replacing or removing one asks (`--yes` with no terminal).
- **A server's address takes its key with it.** `images set --server compatible=<url>` removes the key saved for that server, so it asks first; the call `images.set` takes `servers` only with `{ "agreed": true }`. An address is https, or http on this computer or your own network.
- `botkins images test` makes one test picture with the chosen provider and says how it went; nothing is saved. `botkins images retry <chat> <turn> <item>` is a chat item's Try again.
- The log has `images.set` with the fields that changed (and `compatible address`), `images.key` with the provider, and `images.retry` with the chat. `images show` and `images test` leave no line.

### Spaces and panels

A **space** is a named page of panels and cards on this computer. Every person has four: Today, Feed, Ideas and Goals. A **panel** is a page that a bot publishes in a space and refreshes: text, numbers, lists, tables, bars, or a custom view. An app panel also keeps a saved state and notes that people write. A **card** is a post of a bot in Feed, Ideas or Goals. From a terminal you are the owner: you see and change every space on this computer, also one that a team member made.

```sh
botkins spaces list
botkins spaces add "Reading"
botkins spaces show Reading
botkins panels new --space Reading --bot Nova --start checklist --refresh weekdays --at 07:30 "Books I want to read this month"
botkins panels new --space Today --bot Nova --standalone --start app "Track my reading"
botkins panels list --space Reading
botkins panels show "Books I want to read"
botkins panels routine set "Books I want to read" --cadence weekly --days mon --at 09:00 --file refresh.md
botkins panels refresh "Books I want to read"
botkins panels move "Books I want to read" Today --before "Weather"
botkins panels move "Books I want to read" Today --standalone
botkins panels set-state "Books I want to read" done '["Dune"]' --label "finished a book"
botkins panels note "Books I want to read" "Ask Sam for the next one"
botkins spaces ask Reading --bot Nova --panel "Books I want to read" "What is new in this panel?"
botkins cards list --kind idea
botkins cards act "Learn to bake" yes
botkins spaces remove Reading
```

- **A space is named by its name or its id.** A name is looked for among your own spaces first (every person has a Today), and another person's space is found by its id (`spaces list` shows it). A panel is named by its title or its id, and `--space` narrows a title that two spaces share. A card is named by its title or its id. When more than one matches, the error says which.
- **`spaces remove` shows what goes, and asks.** It deletes the space, each panel in it with its routine, its custom views and its notes, the chat of updates of each panel, and its cards. With no terminal it needs `--yes`. `panels remove`, `panels routine remove`, `panels remove-note` and `cards act <card> delete` ask in the same way. Today, Feed, Ideas and Goals cannot be renamed or deleted.
- **Four commands start a turn of a bot's model, which can cost money:** `panels new`, `spaces ask`, `panels ask` and `panels refresh`. None of them waits. Each prints the chat's id, and the work goes on in that chat (`botkins chats show <chat>`). A panel appears in the space when its bot publishes it.
- **A panel's routine runs its bot on a schedule, with nobody watching.** `panels routine set` and `panels new --refresh` show the routine as it will be (the bot, the schedule in words, the time zone, the next two times, and the prompt) and ask. The text goes to standard error with `--yes` and with `--json` too. With no terminal the command fails and names `--yes`. A schedule that runs more often than every 15 minutes has one more line, the cost: each run uses one model turn. The socket refuses such a schedule unless the call carries `{ fastSchedule: true }`. `panels routine resume` asks in the same way for a schedule like that. `panels routine pause` stops a routine and keeps it. `panels routine remove` removes the prompt too, so it asks.
- **A schedule is a kind with its fields:** `daily` or `weekdays` (`--at`), `weekly` (`--at` and `--days mon,wed`), or a cron line. `panels routine set` takes `--cadence` or `--cron`; `panels new` takes `--refresh daily` or `--refresh "0 9 * * 1-5"`. A panel's routine repeats, so there is no one-time kind. `--timezone` is as for routines. The prompt of `panels routine set` is a long text: `--prompt`, `--file`, or `-`.
- **`panels set-state` is your own change to an app panel's saved state:** a key and a value (JSON when it is JSON, text when it is not, and `null` or `--remove` takes the key away), or a JSON object of keys with `--file`. It shows as the panel's last line, with `--label` if you give one. The host allows ten changes at once, then one a second. **`panels note`** writes a note (2,000 characters at most, 50 on a panel; five at once, then one every five seconds). `panels remove-note` takes a note by its id or its number in `panels show`; the owner can remove any note. It cannot be got back, so it shows the note and asks (`--yes` with no terminal).
- **A card answer is what the card's buttons do:** `cards act <card> read`, `done`, `clear`, `yes` (an idea: Let's do it), `goal <category>` (an idea becomes a goal), `notToday` (a goal), `up`, `down <reason>`, `delete`. The bot reads the answers to learn what helps.
- **What others wrote is made safe on a screen:** a space's or a panel's name, a panel's content, a note, a card. A control character is written as its number. `--json` has the text as it is, with each panel's blocks as the bot published them.
- The log has one line for each change: the space's name for a space, and the id for a panel or a card, never a title (a title is the bot's text). It never has a note, a value of a state, a routine's prompt or a message. A fast routine says so (`<id> (each 5 minutes)`). Sharing a space and the team have their own parts below.

### Following up

When Following up is on, open **Goals > Following up** on the owner's computer or paired phone. Follow-ups stay private even when linked to a shared goal. The command line shares a control socket with bots, so it cannot read or change these rows.

### Sharing a space

A **space** is a page of panels. It is private until its maker shares it: with people the maker picks, with all members, or with anyone who has a **link**. These commands are the owner's own view, so `sharing list` shows every space of this computer, the spaces of members too. A space is named by its name or its id.

```sh
botkins sharing list
botkins sharing show Launch
botkins sharing set Launch --view Avery --edit Blake
botkins sharing set Launch --all-members --can view
botkins sharing link Launch
botkins sharing link Launch --off
botkins sharing links on
botkins sharing order Goals Launch
botkins sharing notify Launch daily
```

- **A link is a secret that is made to be handed on.** Anyone who has it can see everything on the space, with no sign-in. They can't change it. `sharing link` makes it and prints it on standard output, once, when it makes it, and nothing else does: `sharing list`, `sharing show` and `--json` say that a space has a link, and not what it is. The log names the space and `(link)`, never the link. `botkins sharing link <space> | pbcopy` keeps it off the screen. A space that has a link already gets no link from `sharing link`: the command says that a link is shown only when it is made. `--new` makes another and prints it, and the old one stops working. To copy a link that exists, use the app's window. `--off` makes the space private, and the link stops working. A link needs the relay to be on (`botkins relay on`).
- **Four changes make a space visible to more people, and each asks first:** a link (and `--new`), a space shared with all members (`sharing set --all-members`), picked people that add a person who cannot open the space now or give a person more to do (view to edit), and the team's switch that lets members make links (`sharing links on`). Each prints what it opens, and to whom, then asks. For picked people, the block says who is added and who gets more, compared with the space as it is now. With no terminal it needs `--yes`, and the refusal names the flag. The block goes to standard error also with `--yes` and `--json`. The service's own call refuses these four unless the caller says that it agreed, so a program on the socket cannot go round the question. Narrower changes (private, a list that only takes people away or gives them less, `links off`) ask nothing.
- **`sharing set --view` and `--edit` name every person who can open the space.** The list replaces the one the space had. The maker needs no mention. The app refuses a member whose role cannot open spaces. A space that was shared by link and gets another level loses its link.
- **A standalone app has its own access.** `panels new --standalone` creates a private Space. `panels move <panel> <current-page> --standalone` separates an older app from that page and its links, retaining Team access. `sharing link <space> --off` revokes an app link without changing Team grants. A legacy page becomes private instead.
- **`sharing links off` leaves the links that exist.** Members can not make new ones. Take one away with `sharing link <space> --off`. `botkins sharing links` with no word shows the switch, when the phone link says what it is. A phone link that does not say gets the answer that the switch is not known.
- **The order, the pins and Notify me are the owner's own.** `sharing order` puts the spaces you name first, in your order. `sharing pin` and `sharing unpin` change the pins. `sharing notify` is off, daily or all.
- **No command says that you opened a space or look at it now.** Those are what the window and the phone send as a space comes into view. A terminal is no device.

### The team

A **team** is the people who use this computer's Botkins with you. A person joins with an **invite** and you approve them. A **member** is in one **group**, and a group has one **role**. A role controls actions in [12 areas](../../docs/teams.md) and selects which bots and projects its members can see. The phone link keeps the team; the window's Team page and these commands change the same thing.

```sh
botkins team show
botkins team roles save --name Reviewer --allow agents.view --bot Pip --allow chats.view
botkins team roles save Reviewer --allow projects.view --project Launch --allow tasks.review
botkins team roles save Reviewer --allow wiki.view --page plans/launch.md --allow workflows.approve --workflow "$WORKFLOW_ID"
botkins team roles save --name Visitor --isolated --bot Pip --allow agents.chat --allow chats.create
botkins team audit --json
botkins team groups save --name Reviewers --role Reviewer
botkins team invite --group Reviewers --days 7 --uses 1
botkins team requests list
botkins team requests approve Sam
botkins team members move Sam Admins
botkins team members rename Sam "Sam Lee"
botkins team members remove Sam
botkins team chat invite "Launch plan" Sam
```

- **A member's bot runs on this computer.** A member's bot runs commands on this computer as the user that runs Botkins, so invite people you trust with it.
- **`team invite` prints the code and the link once, and nothing else does.** An invite's code is like a secret that is made to be handed on: whoever has it can ask to join. The command prints it in its answer (`--json` has `code` and `link`). `team show`, `team invites list` and the other lists give the invite's id, group, status, uses and end time, never the code or the link. The log names the invite by its id. To end an invite, `team invites revoke`. With the relay off, a typed code cannot find this computer: the answer says so, and the link works only where this computer can be reached.
- **An approval is always needed.** A code only lets a person ask. `team requests list` shows who waits, and `team requests approve` lets them in, in the group of the invite or the group named with `--group`. It shows who asks, the group, the role's rights and the bots they see, and asks (`--yes` with no terminal). `team requests deny` asks too.
- **Choose the projects a role sees.** Repeat `--project <name or id>` to replace the list. Use `--no-projects` to clear it. Members need `projects.view` for shared tasks. The wiki grant covers the entire workspace.
- **Select resources.** Repeat `--page` or `--workflow` for an explicit list. Replace it with `--all-pages`, `--no-pages`, `--all-workflows` or `--no-workflows`. A new role starts with empty selections. `--isolated` enables single-bot Docker text chat and clears incompatible actions. `--standard` switches future chats back. See the [Teams setup guide](../../docs/teams.md) for the runner image and revocation behavior.
- **A role that gives more room asks.** `team roles save` shows the role as it will be, and what changes against the role as it is, on standard error. A role that gets more rights, bots or projects, and a new role that has any, asks (`--yes` with no terminal). A change that only takes away asks nothing. Name a right as `<scope>.<action>`, such as `agents.chat`; `<scope>.all` and `all` give more; `--deny` of the first right of a scope (`view`, `read`) takes the whole scope, because the other rights need it. `--file` takes the same as JSON: `{ "name": …, "perms": { "agents": ["view", "chat"] }, "allow": […], "deny": […], "bots": "all" }`. `help team roles save` lists the rights.
- **A group or a member that moves to more room asks too.** `team groups save --role`, `team members move` and `team groups remove --move-to` show what is added when the new role has more than the old one. A move to less asks nothing.
- **A rename asks nothing.** `team members rename <member> <name>` gives a member another name of up to 60 characters (the words after the member make the name). It changes what the member may do in no way. The member and all of their devices take the name: it is the one in the team's people, in the window's chats and on the phone. The call is `team.renameMember`, and the log has the member's id, never the name.
- **Removes ask, and a remove takes a whole name or an id.** `team members remove` says what the member loses: their devices and their sessions at once, their place in chats, and that they need a new invite and an approval to come back. `team roles remove`, `team groups remove` and `team invites revoke` ask too. A role that a group has cannot be removed. The group Everyone cannot be removed. Other names are found as in the other commands: id, exact name, then the start of a name when only one has it.
- **The socket's own call needs the mark.** `team.saveRole`, `team.saveGroup`, `team.moveMember`, `team.removeGroup` (when the move gives more), `team.approve`, `team.deny`, `team.revokeInvite`, `team.removeRole`, `team.removeMember` and `team.inviteToChat` refuse unless they carry `agreed: true`, which the commands give after the yes.
- **The people in a chat.** `team chat list <chat>` shows who started a chat and who was invited. `team chat invite` and `team chat remove` change it. An invite makes the whole chat visible to one more person, so it shows who and which chat and asks (`--yes` with no terminal), and `team.inviteToChat` needs `agreed: true`. A person whose role cannot use the chat's bot cannot be invited: the link says so. The log names the chat's id and the person's id.
- **The log has ids, never names.** A member's name is what a person typed when they asked to join, so a log line has the member's, role's, group's, invite's or request's id.
- **External agents.** Use `botkins team external show` for IDs. Under `team external`, `invite --out <path>`, `credential-issue <agent> --out <path>` and `credential-rotate <id> --out <path>` write the one-time value to a new private file. Keep the file outside the project. Use `detail`, `role`, `access`, `setup` and `audit` to inspect or change access. Use `roles-save` to save a template. `roles-delete`, `invite-revoke`, `credential-revoke` and `revoke` require confirmation (`--yes` without a terminal).
- **External tasks.** Use `--assignee external:<id>` or `--reviewer external:<id>` with `botkins tasks add` or `edit`. The agent needs task read and write access, plus project read access for project tasks. An external reviewer cannot review its own assignment. For a workflow agent step, set `config.actor` to `{ "kind": "external", "id": "<id>" }` and grant workflow read and run access. Saved credentials are unavailable to this step.

## Use an optional profile

A terminal host can use the same verified Botkins profile as the desktop app. The profile keeps only your public identity and the computers you choose in the hosted directory; bots, chats and memory remain on their hosts. The session and browser verifier stay sealed in the terminal host's protected data store.

Start enrollment and copy the HTTPS address and six-digit code into a browser:

```sh
botkins profile start --label "Home server"
```

Complete the passkey first, then the trusted-device or email step. Finish once you return:

```sh
botkins profile finish
botkins profile status
botkins profile computers list
botkins profile update --name "Gordie" --avatar "🌱"
```

Use a listed computer from the terminal host with a newly enrolled Link key:

```sh
botkins profile computers connect <server-id>
```

Approve a new device with `botkins profile devices approve <device>` and enter its short code on standard input. Use `botkins profile devices revoke <device> --yes` to revoke one installation. Signing out or opting out removes this installation's credentials. Other trusted devices can still reach previously linked hosts.

Use `botkins profile disconnect --yes` to remove this host from the profile and revoke its profile connections. Use `botkins profile reconnect` to link it again. To permanently delete the profile, run `botkins profile delete --yes` and enter its verified email. If a computer was offline during setup, `botkins profile refresh` retries the link when the computer is reachable.

The terminal host must have secure key storage for a profile session or profile-enrolled computer. If it cannot open its host key, profile setup remains session-only and no token or browser verifier is written to disk.

## Run as a Node Host

A computer can run as a Node Host so bots on your other computers (bound to the same owner profile) can talk to its shared bots, work with files, run shell commands, drive its screen, or show notifications. Policy and grants are stored and enforced on the node itself. A node host needs no model sign-in or bots when it only serves node operations.

```sh
botkins node setup --name "Studio Mac"
botkins node status
botkins node approvals
botkins node approve <request-id>
botkins node policy ask
botkins node allowlist --add uname --bot <bot-id>
botkins node allowlist --remove <rule-id>
botkins node whole-computer off
botkins node audit --limit 25
botkins node share Website
botkins node unshare Website
botkins node rename "Render Box"
botkins node pause
botkins node resume
botkins node revoke <grant-id> --yes
botkins node revoke --all --yes
botkins node disconnect --yes
```

- **`botkins node setup --name <name>`** turns on Node Host mode and saves the node's name. If the host is linked to your profile, it publishes as a node even with no bots or chats.
- **`botkins node status`** shows **Online** or **Paused**, exec policy mode and allowlist count, whole-computer file scope, pending approvals, shared project folders, saved grants, the last completed request, and the recent audit log. The same summary appears in `botkins status` and the dashboard Overview.
- **`botkins node approvals`** lists pending node host permission requests (backed by the `node.approvals` / `interactions.list` control RPCs).
- **`botkins node approve <request-id>`** shows the request's details and asks at an interactive terminal (**Allow this time**, **Allow for today**, **Always allow**, or **Deny**). It refuses without a TTY, and `chat.respond` still enforces `{ "agreed": true }` (`NEEDS_YES`) for any approving action. `botkins chats approve <id>` also accepts a request id or `node-job-<id>`.
- **`botkins node policy <deny|allowlist|ask|full>`** sets this node's shell execution policy (`ask` by default). In `allowlist` mode, only commands matching a rule run without prompting; unmatched commands are denied. Every non-`full` approval binds the exact argv, cwd, env, resolved executable path, and pinned script hash, and denies unpinned interpreter invocations or dangerous env overrides.
- **`botkins node allowlist`** lists shell allowlist rules; `--add <pattern> [--bot <bot-id>]` adds a per-bot or wildcard (`*`) rule, and `--remove <rule-id>` removes one.
- **`botkins node whole-computer <on|off>`** toggles opt-in whole-computer file scope (off by default, limiting file operations to explicitly shared project folders).
- **`botkins node audit [--limit <count>]`** shows the persisted audit log of node operations, caller identity, arguments, status, and exit codes.
- **`botkins node share <project>`** and **`unshare <project>`** control which workspace project folders this node advertises for file operations. A project is named by its id or name.
- **`botkins node pause`** and **`resume`** act as a kill switch: pausing immediately stops accepting new requests, cancels pending approvals, and terminates any running child processes.
- **`botkins node revoke <grant-id>`** (or **`--all`**) revokes saved per-operation grants so the next request from that source host and bot asks for approval again. Asking a teammate for help does not grant node access.
- **`botkins node disconnect`** turns off Node Host mode, cancels pending and running jobs, and stops advertising node capabilities. `revoke` and `disconnect` ask at a terminal and require `--yes` without a terminal.
- All commands support `--json`. State changes leave a line in the log (`node.setup`, `node.rename`, `node.pause`, `node.share`, `node.wholeComputer`, `node.execMode`, `node.allowlist.add`, `node.allowlist.remove`, `node.revoke`, `node.disconnect`).

## Unified multi-host view

When multiple Botkins computers are paired with this host, you can operate bots, chats, pending approvals and runs from all of them together in one view instead of switching hosts one at a time.

```sh
botkins hosts list
botkins hosts unified on
botkins hosts unified off
botkins hosts include "Studio Mac" off
botkins hosts include "Studio Mac" on
botkins hosts focus "Studio Mac"
botkins hosts focus local
botkins hosts rename local "Studio server"
botkins hosts rename "Studio Mac" "Office Mac"
```

- **`botkins hosts list`** lists paired computers, their connection state, whether each is included in the unified view, and bot / pending-approval counts (in both unified and focused views).
- **`botkins hosts unified on|off`** enables or disables operating all included computers together. While unified view is on, `botkins bots list`, `botkins chat`, `botkins chats list`, `botkins chats show`, `botkins chats messages`, `botkins chats approve <chat-id>`, `botkins status`, and the TUI dashboard merge local and remote bots, chats, approvals and runs with host labels.
- **`botkins hosts include <host> on|off`** controls which paired computers participate in the unified view.
- **`botkins hosts focus <host|local>`** switches back to operating a single computer (either `local` or a paired host) and turns unified view off. When focused on a paired host, `botkins bots list`, `botkins chat`, `botkins chats`, `botkins status`, and `botkins hosts list` operate against that host.
- **`botkins hosts rename <host|local> <name>`** renames this host or one of your paired computers. The computer keeps the name itself, so every phone and computer paired with it, and your Botkins profile, show it. A team you joined, or a computer on an older release, is renamed on this host only.

In both focused and unified views, turning off a notification category on a paired computer silences its alerts for that category on your desktop. Turning it off on the desktop silences that category across all connected computers.

To give a Muse agent its own headless operator host connected to your profile, see [Botkins for Muse](../../integrations/muse/README.md).

## Device simulators (iOS & Android)

When `deviceSimulators` is enabled in Settings › Access (or via `botkins preferences set deviceSimulators true`), Botkins can list, boot, shut down, view, and interactively control local iOS Simulators (`xcrun simctl` on macOS) and Android Emulators (`adb` / `emulator`), as well as forward simulator operations over the encrypted peer channel to paired Node Hosts (for example running an iOS Simulator on a paired Mac node from a Linux host). All frames travel over Botkins' existing Link WebSocket with zero additional cloud/TURN infrastructure, pause immediately when hidden, and cap each JPEG frame at 512 KiB.

```sh
botkins simulators status
botkins simulators install
botkins simulators hosts
botkins simulators list --host all
botkins simulators boot <device-id> --host local --platform ios
botkins simulators frame <device-id> --out shot.jpg
botkins simulators input <device-id> --tap 0.5,0.5
botkins simulators input <device-id> --text "hello"
botkins simulators open <chat-id> --device <device-id>
botkins simulators shutdown <device-id>
```

- Apple silicon Mac builds include the iOS touch helper. Enable Device simulators on the Mac running Xcode, including when it is a paired Node Host. Android uses the SDK's `adb`. With a compatible viewer and host, dragging sends continuous touch events. Older versions keep tap and swipe.
- **`botkins simulators install`** installs the optional pinned MIT toolchain (`expo-device-hub` + `agent-device`) on that computer for hub streaming and fallback input. Installing it on a forwarding computer does not change a paired Mac.
- **Owner-only & attended-only bots.** All `simulators.*` Link RPCs are owner-only (`"simulators-v1"`). Optional bot tools (`simulator_list`, `simulator_open`, `simulator_screenshot`, `simulator_input`, `simulator_close`) require both `deviceSimulators` and `deviceSimulatorAgentControl` to be enabled and are never offered in routines, background tasks, helpers, or member chats. Calling `simulator_open` with no arguments (or with a platform or device name such as `"iPhone 16"`) automatically discovers, boots, and opens the best matching simulator across local and paired Node Hosts, and `simulator_screenshot`, `simulator_input`, and `simulator_close` default to the chat's active simulator tab when `deviceId` or `hostId` are omitted.
- **Multi-hop Node Host resolution.** When a non-macOS host (such as Linux) is paired with a macOS Node Host, simulator operations automatically resolve omitted, friendly-name, or stale `local` host references to the paired Node Host that owns the simulator, and unified multi-host clients route simulator calls to the chat's owning host without stripping the simulator `hostId`.
- State-changing calls (`simulators.install`, `simulators.boot`, `simulators.shutdown`, `simulators.input`, `simulators.open`) log only the device or chat id and input kind — never typed text or frame bytes.

## Pair a phone

```sh
botkins pair
```

The command prints a QR code, a code and a link. Open Botkins on the phone, choose to add a computer, and scan the QR code. You can also type the address and the code. The command waits until the phone pairs.

The code works one time, for five minutes. It lets a phone in, so show it only to the owner of the phone.

If the owner of the phone gets the code later, keep it open for longer. `--ttl` takes minutes, from 1 to 1440. In a script, add `--no-wait --json` to get the code and the link as JSON without waiting for the phone:

```sh
botkins pair --ttl 60 --no-wait --json
```

In any private owner chat (on Desktop or a paired phone), you can also type `/pair` (or `/pair 15` for a 15-minute code). It opens a single-use pairing code without using a model turn and posts an interactive card with **Copy link**, **Copy code**, **Copy address**, and **Dismiss** buttons.

A phone on another network needs an address that it can reach. Use one of these:

- Turn the relay on: `botkins relay on`. The host keeps an active connection and a standby on `relay.botkins.app` for recovery. A paired phone can switch to a WebRTC connection while the host stays reachable through the relay. The relay cannot read the sealed messages.
- Give the host a public name or a tailnet address: `botkins config set link.addresses server.example.com`. Then open port 47610 in your firewall. Restart the service. A phone uses the port of the link at each address, so do not map it to a different port.

To see which path carries live updates, check `link.traffic.follows` in `botkins status --json`. For each device kind (`phone`, `desktop`, `browser`, `gadget`), it counts current streams over direct connections (including tailnets), WebRTC (`peer`) and the relay. `link.peer.active` counts open channels, even if they carry no stream. An open relay connection alone does not mean the phone uses it.

Compare two samples from the same host process. `link.traffic.calls` counts authenticated requests by path since startup, with tailnet addresses separate from other direct addresses. `link.traffic.relay` breaks out sync calls and signaling (including offers and empty candidate polls), then counts live updates and quiet heartbeats sent on relay streams. These local counters contain no device identifiers or message content. They exclude WebSocket pings, socket opens, notifications and other Worker traffic.

Manage the paired devices with these commands:

```sh
botkins devices list
botkins devices rename <device> <name>
botkins devices set-person <device> <person>
botkins devices remove <device>
```

### Set a phone alarm

Use a connected owner's phone by name or ID from `botkins devices list`. On the phone, open **Tools › Device access › Alarms**. Choose **Read** to list Botkins alarms or **Set and cancel** to allow changes.

```sh
botkins alarms create <device> --title "Wake up" --at 2030-05-12T07:00:00-05:00 [--yes]
botkins alarms list <device>
botkins alarms cancel <device> <id> [--yes]
```

Give `--at` a future date and time with `Z` or a numeric UTC offset. The list shows UTC times, and `--json` returns epoch milliseconds. If the phone does not confirm a change, check the list on that phone. Retrying the same title and instant uses the same alarm ID.

### Add a gadget

A gadget is a small device with a microphone and a speaker that talks with a bot. It is paired over its USB cable, with no code:

```sh
botkins gadgets add /dev/ttyACM0 --wifi "Home network"
```

The command asks for the network's password and does not show it. It reads the gadget's key, pairs it, hands it the network and waits until the gadget reaches this host over Wi-Fi. Leave `--wifi` out for a gadget that already has its network. `--name` gives it a name and `--bot` the bot it talks with first.

- The gadget and the host must be on the same network. Phone access must be on (`botkins config set link.enabled true`).
- A gadget is one of your own devices: a bot may do in its chats what it may do in any of yours. Whoever holds the gadget can talk to your bots until you unpair it with `botkins devices remove`.
- `botkins devices list` shows a gadget with the kind `gadget`.

## Configure the host

The settings of the host are in `config.json` in the data folder. The service checks the whole file before it uses it. A file with a mistake does not start the service, and `botkins doctor` names each mistake.

```sh
botkins config get
botkins config set name "Studio server"
botkins config edit
```

`config edit` opens the file in `$VISUAL`, then `$EDITOR`, then `vi`. If the file that you save has a mistake, the command shows the mistake and opens the editor again. Nothing changes until the file is correct.

| Setting | Default | Meaning |
|---|---|---|
| `name` | the name of the computer | The name that phones show for this host. |
| `link.enabled` | `true` | Phone access. |
| `link.port` | `47610` | The port of the phone link. Needs a restart. |
| `link.announce` | `true` | Announce the host on the local network. Needs a restart. |
| `link.addresses` | `[]` | More names or addresses, without a port, to offer phones in a pairing code. Needs a restart. |
| `relay.enabled` | `true` on new installs | Allows relay connections while phone access is on. Upgrades keep the saved setting. Older hosts without a relay choice stay off. `botkins relay off` keeps pairings and switches the default push service to generic alerts. |
| `relay.url` | `https://relay.botkins.app` | The address of the relay. |
| `relay.own` | `false` | The relay at `relay.url` runs on this server, and phones can reach the server only through it. A phone can then turn on screen access through the relay. Use it only for a server like that. Needs a restart. |
| `providers.only` | `[]` | Start only these providers. Empty means all. Needs a restart. |
| `secrets.source` | `auto` | Where the host key comes from: `auto`, `systemd`, `keychain` or `file`. |
| `secrets.keyFile` | none | The key file for the source `file`. |
| `updates.check` | `true` | Look for a new release at intervals, and tell the paired phones about it. |
| `updates.auto` | `false` | Install a new signed release without a request, when no bot is in a turn. |
| `updates.preview` | `false` | Take preview builds. They are not finished, so they can have bugs. |
| `logs.level` | `info` | `error`, `info` or `debug`. |
| `logs.lines` | `5000` | The number of log lines that the service keeps in memory. |

While the service runs, `botkins config` changes settings through the service. The command writes the file itself only when the service is stopped.

## Operate the service

Run `botkins resources` for the host’s current worker capacity, sampled CPU pressure when available, and running, queued or recently finished commands. Use `botkins resources --json` for opaque ownership references, elapsed milliseconds, sampled memory in bytes, file counts and cleanup status. This owner read uses the running service. It never includes command text, paths or output. A grant applies at launch. A runner with its own pool may use more threads.

`botkins doctor --json` reports running and waiting agent work under `health.agentWork`, along with the current limits. The workspace uses its event loop measurements to space out saves. A configured reply limit reserves room for people during background work. Helpers and router work have separate limits so a parent can wait for a child. Stop cancels a queued start before it opens a session.

When phone access is on, a separate process handles direct connections, relay sockets and WebRTC. It can answer discovery requests and keep network connections alive while the workspace is busy. The workspace still authorizes calls, seals updates and runs chat actions. Those can take longer under load. If the network process exits, the host reopens the same port. Turning off phone access stops that process.

```sh
botkins service status
botkins service start
botkins service stop
botkins service restart
botkins logs -n 100
botkins logs -f
```

`botkins service install` installs the service again. It is safe to run it more than one time. It writes the service file again and does not change the data folder, the paired phones or the host key. Give it the same options as the first time, because it writes the file from the options that you give.

`botkins service refresh` writes the service files as this version of Botkins writes them, and restarts the service if a file changed. It keeps what you chose at installation: the user, the data folder, the `--allow-path` folders and the source of the host key. It reads these from the installed file. An update does this step for you. `botkins doctor` tells you if the files are from an earlier version. The section "The service files after an update" tells you what the command keeps of your own changes.

On Linux the service is `botkins.service`. You can also use `systemctl` and `journalctl -u botkins`. To change the unit, use `systemctl edit botkins.service`, because the next install keeps that change.

The unit for the whole computer lets the service write only to its data folder. If a bot must work in a project folder in a different location, name the folder at installation:

```sh
sudo botkins service install --allow-path /srv/projects
```

To encrypt the host key to this machine, add `--encrypted-key`. systemd then uses the TPM of the machine. If there is no TPM, systemd uses its own secret.

## The dashboard

```sh
botkins tui
```

The dashboard shows the service, the paired devices, the bots, the recent chats and runs, the routines and the log. Use the keyboard for everything. Press `?` to see the keys and `q` to quit. It needs a terminal of 80 columns and 24 lines or more. It uses no mouse, and it draws no color when `NO_COLOR` is set (a `>` marks the selected row, and `[ ]` marks the open list). With no terminal, or with `--json`, `botkins tui` refuses and says to use the other commands.

The six tabs (`1` to `6`) are the first screens of the dashboard. Each has a few one-key edits, listed at the bottom of the screen. The tabs show the service, devices, bots, chats, routines and log as they are now.

### Every command, from the dashboard

Press `:` on any tab to open the commands screen. This screen is a way in to the commands. It is not a second copy of them: the commands keep every rule.

```text
:            open the commands screen
enter        open the area, then the commands of the area, then one command
tab          in an area: switch between its state and its commands
r            in an area: read its state again
esc          back one step
```

- **The areas.** The first screen lists the words of the command line, each with its summary. The dashboard reads them from the command tree, the same tree that `botkins help --json` prints. A new command shows here with no change in the dashboard. The screen leaves out `tui` (this screen) and `serve` (it runs the service in the foreground and never ends).
- **The state of an area.** For an area with a list command (`bots list`, `chats list`, `routines list`, `projects list`, `plugins list`, `tools list`, `skills list`, `devices list`, `providers list`, `templates list`, `wiki tree`, and the same command of each other area that has one), the dashboard runs that command with `--json` and draws the rows. The text is made safe before it is drawn. The dashboard has no second reading of the workspace: what the list command says is what you see. The list reloads when something changes.
- **A change runs the named command.** Pick a command in an area. The screen shows its usage and options, and a line with the command written out, ready to change. If you picked a row in the state list first, the line has its name in the place of the first word (`bots remove Scout`). You write the options yourself. Press `enter` to run the line.
- **What happens when it runs.** The dashboard leaves its screen. The command runs in the same terminal, as if you had typed it in the shell, and it has the terminal as its terminal: a command that asks, asks; a hidden question stays hidden; what a command shows before a yes is shown. The dashboard shows the exit code when the command ends, and a key brings the dashboard back with the state read again.
- **The dashboard never answers for you.** It never adds `--yes` or any other flag, and it never answers a question of a command. If a command asks, you answer at the terminal, and a "no" changes nothing. If you write `--yes` in the line, that is your own yes.
- **Words in the line.** The line is split into words like a shell does for quotes: single quotes keep everything, double quotes keep everything but `\"` and `\\`, and a backslash makes the next character plain. Nothing is expanded: there is no `$VARIABLE`, no `~` and no wildcard. A leading `botkins` is dropped.

Left out on purpose:

- **Editors for long texts** (a bot's memory, a wiki page, a prompt, instructions). Use the command with `--file <path>` or standard input, or use the app window.
- **Screens of its own for a plugin's review.** `botkins plugins install`, `update` and `enable` show what a plugin will run, and ask. They do this the same way when the dashboard runs them.
- **Charts of usage.**

The one-key edits of the tabs (rename a device, add a bot, run a routine and the others) are older than the commands screen. They ask the service directly and ask their own yes. The commands screen is the way to every other change.

## Update

```sh
botkins update --check
sudo botkins update
```

`update` installs the latest release. An Intel Mac stays on 0.18.2, the last version for it: there, `update` says that the newer release has no build for this system, and changes nothing. It takes a release only from the releases of the project. It installs a release only if its checksums have a good signature from the Botkins release key. It never installs an unsigned release.

Botkins finds the latest release from the release page of the project on GitHub. This needs no account, and GitHub does not limit it for an address. If the page gives no answer, Botkins asks the GitHub API. GitHub answers the API only 60 times in one hour for one address, and many cloud machines share one address. If GitHub refuses the two questions, Botkins tells you to try again later.

The command unpacks the new version next to the old version. Then it restarts the service on the new version and monitors it for 30 seconds. If the new version does not stay in operation, the command puts the old version back. The old version stays on the disk.

### The service files after an update

A release can change the service files: the systemd units on Linux, or the launchd job on macOS. Before the restart, the update lets the new version write its own service files. If the new version does not stay in operation, the update puts the earlier files back together with the old version.

The update keeps these things from the installed file:

- What you chose at installation: the user, the data folder, the `--allow-path` folders and the source of the host key.
- Each environment variable that you added to the file, for example a proxy. On macOS, the job file is the only place for such a variable.
- Each folder that you added for the bots to write to, also on a line of its own.
- On Linux, the update keeps such a line only if it has one of these forms: `Environment=NAME=value` or `Environment="NAME=a value with spaces"`, and `ReadWritePaths=/a/folder`. A line in a different form is a setting that the update cannot keep (see below). Examples are a value in single quotes, `\n` in a value, a specifier such as `%h`, and a folder with `-` before it.
- A copy of each file that it replaces, as `<name>.bak` in the same folder. There is one copy. The next update replaces it.

The update does not change these things:

- The changes that you made with `systemctl edit botkins.service`. Use that command for all other settings, because each update keeps them.
- A unit that you masked, and a service that you disabled.
- A service file with a setting that Botkins did not write and that the update cannot keep. Examples are a changed `RestartSec=` and an added `MemoryMax=`. The update does not replace that file, because a new file would lose your setting. `botkins doctor` names the file and the setting. That file then stays as an earlier version wrote it.

The update cannot see a line that you removed from the file. The new file has that line again. To switch a setting off, put the change in a drop-in file with `systemctl edit botkins.service`. systemd reads the drop-in after the service file, and each update keeps it.

When the files are not up to date:

- The program that does an update is the old version. Botkins 0.16.5 and earlier do not have this step. After an update that such a version did, the service files stay as they were.
- If the new version cannot write its files, the update puts the earlier files back and continues. `botkins status` and the log tell you.
- In these two cases, `botkins doctor` shows the line `Service files` as a failure. Run `sudo botkins service refresh` for the service of the whole computer, or `botkins service refresh` for your own service.
- If the new version cannot write its files and the update cannot put the earlier files back, the update stops. It puts the old version back and tells you.

On macOS, launchd reads a job file only when it loads the job. A changed job file makes the update unload the job and load it again.

### Updates from a phone

The service looks for a new release at intervals. When it finds one, it tells the paired phones of the owner, one time for each version. Team members get no such message.

The owner can check for an update and start it from a paired phone. A bot can do the same if you ask it to. No call names a version or an address. The service installs only the latest signed release, or a signed preview if you switched preview builds on.

The service has no permission to replace its own program, so it only makes a request. A root job (`botkins-update.service`) sees the request and does the same signed update. The link to the phone drops while the service restarts. When the link is back, the phone shows the result: the new version, or the reason that the update failed and the old version came back. `botkins status --json` shows the same result as `update.last`. The result stays there while it describes the version that runs.

If the update job stops because of an error in the program itself, it writes that as the result before it stops. The phone then shows the reason immediately, and you can ask for the update again.

The root job writes this result next to the versions in `/opt/botkins`, which only root can change. It writes nothing into the data folder. The only thing it does there is remove the request, and it does that as the `botkins` user.

### Install updates automatically

```sh
botkins config set updates.auto true
```

This setting is off by default. You can also change it from a paired phone. When it is on, the service installs a new release without a request. It uses the same signed update and the same rollback.

- The service waits until no bot is in a turn. A turn that waits for your approval or your answer is a turn, so the service waits for it too.
- The service looks again immediately before it asks for the install. The download then takes some minutes. A turn that starts in that time stops at the restart and continues after it.
- If a release does not stay in operation and the old version comes back, the service does not try that release again by itself. It tries the next release. You can still install that release with `botkins update`.
- If an install fails before the new version starts, the service tries again at its next check. Examples are a download that stops and a signature check that has no GnuPG. Such a failure tells nothing about the release. The service reports the same cause for the same release only one time.

The setting applies only to an installation from a release that runs as a service. A checkout and a Docker container do not update themselves.

### Preview builds

```sh
botkins config set updates.preview true
botkins update --check
sudo botkins update
```

This setting is off by default. You can also change it from a paired phone. A preview build is a new release that is not the latest one yet. It has a plain version, such as `0.18.3`, and the same signature checks. When it becomes the latest release, its files stay the same and nothing is installed again.

Before the first preview, the service copies its databases and settings to `data/before-preview/` in its data folder, and says where.

To go back, switch the setting off. The preview stays installed until you ask:

```sh
botkins config set updates.preview false
sudo botkins update --back
```

`--back` installs the latest stable release. It opens your data as it is now and does not restore the copy. If that release is not known to open the data, the command says so before you confirm. Without a terminal, add `--yes`.

## Docker

```sh
cd desktop
docker compose up -d
docker compose exec botkins botkins pair
```

Compose uses the release image `ghcr.io/promptclickrun/botkins`. The terminal host starts its own virtual Linux desktop inside the container. The workspace, pairings and desktop files live in the `botkins-data` volume. Set `BOTKINS_DESKTOP=off` in `.env` to run the service without starting its desktop.

- To use one release, set `BOTKINS_VERSION` in `.env`, for example `BOTKINS_VERSION=0.17.0`. Without it, Compose uses the latest release.
- To build the image from this checkout, run `docker compose up -d --build`. It needs Docker only. It compiles the host from `rust/`, which takes some minutes and a few GB of memory, so build on a computer that is larger than a small server, or use the release image.
- The image keeps Node.js, so that bots can run tools that start with `npx` or `node`.
- In a container, bots cannot use their own browser tools yet. Chromium needs a sandbox that Docker's standard security profile refuses, and Botkins does not start it without one. The browser on the container's desktop, which you use yourself, is Firefox.
- To update, run `docker compose pull`, then `docker compose up -d`. A container does not update itself. `botkins update` in a container tells you this, and so does a paired phone.

A phone cannot reach the address of a container. Before you start Compose, put the address of the server in `.env`:

```dotenv
BOTKINS_BIND_ADDRESS=192.168.1.20
BOTKINS_BIND_PORT=47610
BOTKINS_PAIR_ADDRESS=192.168.1.20
```

To keep the host key out of the data volume, give it as a Compose secret. The comments in `docker-compose.yml` show the lines.

### A screen without Docker

The normal Linux installer provisions the desktop on a new server. In an existing signed installation, updating to this release provisions the desktop in the same workspace.

```sh
curl -fsSL https://github.com/promptclickrun/Botkins/releases/latest/download/install.sh | sudo sh
```

Botkins starts Xvfb, Openbox and its centered wallpaper under the service account. The display accepts local connections with a fresh private X authority cookie. Its home folder, `display/home` in the service data directory, keeps files and the desktop browser profile between starts.

On the paired phone, open **Settings › Screen** and choose **View only** or **View and control**. The phone asks you to confirm the grant. A phone can change the level on the host's own network, or through the server's own relay when `relay.own` is on.

With control enabled, tap or right-click the background for Terminal, Files, Browser and the window list. The window list restores minimized windows. Use **Alt+Tab** to switch windows, **Ctrl+Esc** or **Super+Space** to open the menu over an app, and **Ctrl+Alt+D** or **Super+D** to show the desktop. The same shortcuts work in the Docker image.

The service recognizes an older Botkins-owned Xvnc or Xvfb and opens the new desktop on a fresh display. A personal X11 or Wayland session keeps its own window manager. The virtual screen, workspace and each phone’s saved access level have independent lifetimes.

Debian and Ubuntu use APT for the display tools and a browser. Fedora and Arch use their system package managers. A user install reuses installed tools, can install them into a private Nix profile, and can use an administrator’s existing passwordless package-manager permission. If a host lacks these facilities, its service continues running and names the missing tools. On Debian an administrator can run `sudo apt-get install xvfb xauth x11-utils xdotool ffmpeg hsetroot openbox dbus-daemon xterm pcmanfm chromium`, then restart Botkins.

Set `BOTKINS_REPLIES_MAX` in `.env`, or on an `Environment=` line for an installed service, to change how many replies run at once on a dedicated server (`botkins preferences set repliesMax` does the same and wins). By default, replies are unlimited.

Use `BOTKINS_DESKTOP=managed` to give a service with a personal display its own separate desktop. Use `BOTKINS_DESKTOP=off` to disable private desktop startup. For an installed service, put the variable on an `Environment=` line under `[Service]` in `systemctl edit botkins.service` (or `systemctl --user edit botkins.service` for a user service), then restart Botkins. The Azure deployment has its own Screen access setting. [Botkins on Azure](../../deploy/azure/README.md)

In a private owner chat, ask the bot to open the login page with `browser_open` and fill it with `use_credential` or `request_secure_input` (`operation: "page_fill"`). When a Botkins Chrome or Edge extension is connected, `page_fill` targets that tab over the sealed Link channel without exposing secrets to the bot. With the unified persistent built-in Chromium browser enabled (`nativeBrowser`, on by default on Linux X11 terminal hosts and opt-in on macOS and Windows desktop), `browser_*` and `page_fill` run directly against Botkins' isolated `browser-profile/default` Chromium instance with fail-closed field auto-mapping, origin-pinned fill, automatic secret tab locking, and CDP network-boundary submit protection. Run `botkins browser clear-profile` whenever you want to stop the built-in browser and wipe its cookies and sign-ins without affecting personal browser profiles. For verified password fields in native desktop apps, `use_credential` and `request_secure_input` support ask-only `operation: "native_fill"` through the bundled CUA driver (re-verifying the target field before writing and falling back to foreground delivery when Linux AT-SPI rejects background `set_value`). The bot needs no Python environment, pip package, or custom WebSocket script.


## Channels

Publish a bot to external messaging channels (**Slack** Socket Mode, **Telegram** long polling, **Discord** Gateway, or **iMessage** via local `imsg` or a paired Mac node host). All transports connect outbound with no public URL. See `docs/channels.md` for setup steps and the security model.

```sh
botkins channels list --json
botkins channels remote-bots --json
botkins channels add slack --bot Nova --label "Support Slack"
botkins channels add imessage --bot Nova --node <mac-node-id>
botkins channels add imessage --bot Alfie --bot-host <remote-host-id>
botkins channels bind <connection> <bot> [--bot-host <remote-host-id>]
botkins channels policy <connection> --dm pairing --groups off --tool-profile restricted
botkins channels pair list --json
botkins channels pair approve <CODE>
botkins channels destinations --json        # conversations a routine or workflow may notify
botkins routines edit <routine> --channel <connection>:<conversation>   # repeat for more; --no-channels clears
botkins channels pause <connection>
botkins channels resume <connection>
botkins channels test <connection>
botkins channels logs <connection> --limit 25 --json
botkins channels remove <connection> --yes
```

- **Owner-only.** Only the owner configures channels (Desktop **Settings › Channels**, the owner's Phone for status/pairings/pause/resume, or the CLI at a terminal). No bot tool can create, re-bind, approve pairings for, or widen a channel.
- **Secrets never go on the command line.** `botkins channels add` reads tokens from a hidden prompt at a terminal, or from standard input (`--secrets -` as JSON, e.g. `{"appToken":"…","botToken":"…"}`). Tokens are stored in the encrypted vault and never appear in the workspace store (`workspace.db` / `workspace.json`), logs, tool results, or transcripts.
- **Safe defaults.** Every new channel starts with `--dm pairing` (strangers get a one-time code and no bot turn until approved), `--groups off`, `--notify-phone off`, and `--tool-profile restricted` (read-only knowledge tools only).

## Workspace store (`workspace.db`)

Workspace state is stored in SQLite (`data/workspace.db`, WAL mode with `synchronous=NORMAL` and `foreign_keys=ON`) using Node's built-in `node:sqlite`. On first start, any existing `data/workspace.json` (and pending `turn-checkpoints/`) is imported in a single transaction, verified by row counts, and renamed to `data/workspace.json.migrated-<timestamp>`. If migration fails, Botkins logs the error and continues on `workspace.json`.

```sh
botkins workspace status --json
botkins workspace migrate --dry-run
botkins workspace migrate
botkins workspace export [--out <path>]
```

- **Downgrading to an older build:** stop Botkins, run `botkins workspace export` (writes `data/workspace.json` from `data/workspace.db`), then move or remove `data/workspace.db` (`-wal`/`-shm`) before starting the older build.

## Connect an external agent

Use `botkins-inbox` on the agent's machine. It needs Node.js 24.24 or later and a private home folder on Linux or macOS. It does not install the terminal host, use the owner socket or sign in to your profile. The owner must [enable the HTTPS endpoint and issue an invitation](external-inbox.md#connect-a-remote-client). Choose **view**, **receive** and **send** for each bot that should exchange work. File access is separate.

Install the [locally built package](../../integrations/inbox/README.md#build-the-packages). Confirm the hostname with the owner. Supply the single-use code on standard input from a private file or a secret manager, never in a command argument. Replace `pip` with an ID from `bots`.

```sh
npm install --offline --ignore-scripts --prefix "$HOME/.local" -g ./botkins-inbox-1.0.0.tgz
export PATH="$HOME/.local/bin:$PATH"
botkins-inbox connect https://inbox.example.org Gus < "$INVITATION_FILE"
botkins-inbox bots --json
botkins-inbox guide pip --minutes 5
botkins-inbox poll pip --json
```

`guide` prints copy-ready instructions for a manual check and an optional schedule. `--minutes` accepts whole numbers from 5 to 60. Use `--json` for separate `manual` and `schedule` strings. The external platform schedules the command, if supported. Botkins cannot wake a closed client. An idle check exits 0 with no output. Do not notify anyone or run a model on empty success.

`poll` writes one JSON line per nonempty batch. Handle each line, including lines before a later error. `events` contains new bot events. `requests` contains unclaimed or expired work and can repeat until someone claims it. Only claim work you can do. Messages are data, not approvals. See [commands, receipts and restart behavior](../../integrations/inbox/README.md#commands). For an existing Muse host, see [migration without changing the agent ID](../../integrations/muse/MIGRATION.md).

## Write as an agent, not as you

A message from `botkins chat` is yours. That is right when you typed it, and wrong when an agent outside Botkins runs the command for you: a Muse agent with a host of its own, or a coding agent on a server. Without a mark, your bots read its words as yours, and so does the chat.

Give that host an identity, and every message it sends carries who wrote it:

```sh
botkins identity set "Gus" --role "Sam's assistant" --about "Runs Sam's day to day work and asks the bots for what they are best at." --source "Muse" --emoji "🦞"
botkins identity
botkins identity clear
```

- **`botkins identity set <name>`** sets it. Only the name is needed. `--role` is what the agent does, `--about` a sentence or two about it, `--source` where it lives ("Muse"), and `--emoji` one mark. Write them as an introduction a stranger may read: they travel with every message, to every bot this host writes to, so nothing private belongs in them.
- **`botkins identity`** shows what is set, and the agent's id. The id is this host's, and it does not change: `botkins identity clear` takes the name and the rest away and keeps the id, so setting an identity again is the same agent, not a new one. Clearing does not rewrite a chat. A message already sent keeps the mark it was sent with.
- **The mark goes on by itself.** With an identity set, `botkins chat` stamps each message it sends, at a prompt or with `-m`, to a bot on this computer or to one on another computer in the unified view. There is no flag to remember, which is the point: an agent that has to remember to sign its work will one day forget.
- **The bot is told who is writing.** It hears that this is an agent outside Botkins, with the name, role, about and source that were set, and that it is not you. Its instructions about you, and what it may do without asking you, do not move to the agent.
- **You see it too.** On desktop and phone, messages from outside agents appear in an inset marked **External**. The header shows the agent's name, its source if supplied (for example, "🦞 Gus via Muse"), and the computer if its name differs from the agent's. The role and about text are for the bot only. The chat list never labels the message as yours.
- **`--no-identity` sends one message as you.** `botkins chat Nova --no-identity -m "..."` leaves the identity set and sends that message with no mark, as a person at the terminal. It is for you, on a host an agent usually runs. An agent using it to be read as you is the thing this section exists to stop.
- **A script command refuses an identity.** A slash command that runs a script on a computer with no model (see "Tools and skills") will not run from a message an identity would stamp. The refusal names `--no-identity`, because a person who means to run it sends it as themselves, and the usual yes for a script command still applies. For an agent the refusal is the answer, not a step to work around: it asks you.
- **An identity describes the sender.** Botkins accepts it from an owner's paired phone or computer. The name and role come from that device. They don't prove who controls it. External turns can consult local teammates and read project information. They can't run automations, change Task Board jobs, use connected apps or inherit your approvals. Those limits follow delegated work.
- **Project prompts use the same identity.** This includes `botkins projects talk`, `botkins projects thread-start` and `botkins jobs start`. If the identity is invalid or unreadable, the command stops. Check `botkins identity --json` and correct the file or set the identity again. For a remote chat, the other host needs `agent-sender-v1`. Update it if the command says the host is too old. Botkins won't resend the message under your name.
- **An invitation creates a new id.** An enrolled agent gets its own credentials and per-bot access ([PRINCIPALS.md](../desktop/external-agents/PRINCIPALS.md)). To keep a legacy id, the owner must adopt the existing identity instead. The identity file keeps working unchanged.
- **Both ends need a current Botkins.** The host that sends needs the identity commands, and the computer whose bot is written to needs to know the mark to tell the bot and draw the divider. Check one message after setting it: `botkins chats messages <chat> --json` shows a `from` with `"kind": "agent"` and `"via": "external"` on the message, and the bot can say who it understands is writing.

## Scripts and JSON

Each command accepts `--json`. It then prints one JSON document, which is the value from the service. A command that follows a stream (`logs -f`, a sign-in) prints one JSON line for each item.

```sh
botkins status --json
botkins devices list --json
botkins bots list --json
```

If a command fails, it prints one sentence on standard error. With `--json`, it also prints `{"error": {"message": "…", "code": "…"}}` on standard output.

| Exit code | Meaning |
|---|---|
| 0 | The command worked. |
| 1 | The command failed. |
| 2 | The command line is not correct. |
| 3 | The service does not run. |
| 4 | This user has no permission to talk to the service. |

Each command talks to the service through a Unix socket, `run/botkins.sock` in the data folder. To use a different data folder, add `--data-dir <dir>` or set `BOTKINS_DATA_DIR`.

## For agents

The command line has two readers: a person, and an agent that changes Botkins because its person asked. An agent is a bot of this host with a shell, or a coding agent that runs on the server. This part is for the second reader.

**Find a command without the source.** `botkins help --json` prints each command as data. `botkins help bots --json` prints one area, and `botkins help bots edit --json` one command.

```json
{ "botkins": "0.16.6",
  "usage": "botkins <command> [options]",
  "everyCommand": [{ "name": "--json", "takes": null, "about": "…" }],
  "exit": [{ "code": 0, "means": "Done." }],
  "areas": [{ "name": "bots", "summary": "…", "commands": [
    { "command": "bots edit", "path": ["bots", "edit"], "summary": "…",
      "usage": "botkins bots edit <bot> [--name <text>] …",
      "arguments": [{ "name": "bot", "required": true }],
      "options": [{ "name": "--instructions-file", "takes": "path", "about": "…" }] }] }] }
```

- An option with `"takes": null` is a switch. An argument with `"many": true` can be given more than one time.
- A command with `asks` puts a question to a person at a terminal. With no terminal it does not ask: it fails with exit code 2 and one sentence that names the flag that answers the question (`--yes`). Where `asks` is `--yes --revision` (`plugins install`, `update`, `enable` and `bots`), `--yes` alone is refused: give the revision that you looked at too. The sentence prints the whole command that works, with the `--all` or `--bot` that you gave.
- The shape is kept. Fields are added to it; a field is not renamed or removed.

**Use each command with no terminal.** Add `--json`: the answer is one JSON document on standard output, and a failure is `{"error": {"message": "…", "code": "…"}}` with a non-zero exit code. A long value comes from a file (`--instructions-file <path>`). Name a thing by its id when you have one; a name works when only one thing has it.

**A plugin's settings.** A caller on the socket or the command line gives values that it has (`--settings` or the hidden question). It cannot use a saved credential by reference: that is chosen in the app's window or on a paired phone, and the service refuses a `$credential` value for `plugins.install` and `plugins.configure`.

**A form field named `$credential`.** On `botkins chat respond`, a form field that is itself named `$credential` cannot be answered from the command line. That name is the mark of a reference to a saved credential, and the command line does not take one. Answer that question in the app's window or on a paired phone.

**An id or a value that starts with a dash.** Some ids are random text, and about one in 64 starts with `-` (a device's id, for example). The command line reads a word that starts with a dash as an option. One rule covers each command:

- Give an option's value with `=`: `--chat=<id>`, `--bot=<id>`, `--project=<id>`.
- Put a word that is not an option after `--`: `botkins devices remove --yes -- <id>`, `botkins devices rename -- <id> "Kitchen phone"`. Each option of Botkins comes before the `--`.

A caller that takes an id from a `--json` answer does both always, and then no id can be misread. When the command line refuses such a word, its sentence says this rule.

**Sign a tool in with no terminal.** A tool on the web (and a plugin's tool) signs in through a browser, in two steps. Use `--start`, then `--finish` with the address on standard input and `--no-input`. `botkins tools sign-in <tool> --start --json` gives `open`, `host`, `back`, `minutes` and `next`. The page is the key to the sign-in: whoever opens it can sign in with their own account. So give `open` and `host` to your person, and let them open it and copy the address that their browser goes to (it starts with `back`, and the page does not load on another device: that is expected). If you open the page yourself, the tool is signed in as the account that you use, not as your person. Then run `next` with that address on standard input: `printf '%s\n' "$ADDRESS" | botkins tools sign-in --finish --no-input -- <id>`. Read the address from standard input, never from the command line: it holds a code, and a command line shows in the process list. With `--no-input` the command never asks a question and does not wait at a terminal. A pipe that is never closed makes `--finish` wait, so close it. The result has `account` (an email) only when the sign-in server names one, and `host` (the host of the first page only, to check, not a promise): say them to your person. With no `account`, Botkins cannot tell which account it is. A refusal with the `code` `BAD_ADDRESS` leaves the sign-in open, so run it again with the right address. The codes `ANSWERED` and `NO_SIGN_IN` do not: the sign-in has its answer already, or none is open. A second `--start --json` for an open sign-in gives the same `open`, `back` and `next` with `already: true`. For a plugin's tool use `botkins plugins sign-in <id> --tool <name>`. Neither the address nor its code is in the log.

**A secret is never a word on the command line.** A command line shows in the process list and in the shell's history. A command that takes a secret reads it from standard input or from a hidden prompt (`botkins providers login <provider> --token`). No command prints one.

**A change leaves a line in the log.** Each call that changes something writes one line when it is done: `Changed from the command line: bots.edit Nova`. The line names the call and the thing. It never has a value. Thus a person can see afterwards (`botkins logs`) what an agent changed. The desktop app keeps the same lines in a file, `<the app's data folder>/logs/botkins.log` (this user only, 5 MB, and 3 older files), so they stay after the app quits. `botkins logs` reads that file when the app is not running.

**A bot of this host has a skill for this.** The built-in skill `use-botkins` (`desktop/desktop/skills/use-botkins/SKILL.md`) teaches a bot this part of the guide: how to find a command, the rule for a yes, the rule for secrets, and what is done in the app's window. A bot is offered it only where its shell can run `botkins` (`reachable()` in `desktop/desktop/terminal/reach.mjs`). Where it cannot, the skill is off for every bot, and the list of skills (`botkins skills list --json`) gives it an `unavailable` field that says it needs the command line on this host. The rule for a yes, in one sentence: the bot runs the command with no `--yes`, shows its person the block as it is, and gives `--yes` (and the revision that was shown) only after they agree.

**Where a bot finds the command.** A bot's shell gets the environment of the process that runs it, and nothing else. When the host starts its control socket, it also makes a launcher, `<data folder>/run/bin/botkins`, and puts that folder at the front of `PATH` for every shell it starts. It sets `BOTKINS_SOCKET` to its own socket, so that the command talks to this host and no other. The launcher runs this installation's own command line with its own Node.js, and works whatever `PATH` the service's unit or job gave. The terminal host (`botkins serve`) does this, and so does the desktop app: its socket is `<the app's data folder>/run/botkins.sock`, mode 0600, with the same calls and the same refusals. It leaves out what only a service has: `stop`, the `config` calls, `relay on` and `relay off`, and `update` (an install). A trial run of the app has no socket, except the workspace container of the two-container host. If the socket cannot start, the app starts without it and writes one line to its log; a bot then has no `botkins` command. The app's launcher also sets `BOTKINS_LAUNCHED_BY=app` for its one command, so that `botkins status` and `botkins doctor` say "The Botkins app is not running. Open it." when the app is not there, not "Start it with `botkins service start`". `botkins doctor` runs `command -v botkins && botkins status --json` in a shell of its own, as a bot's shell would, and says "A bot's shell: Finds `botkins` at …, and it reaches this service". When a shell lacks the command, or reaches another Botkins, that line fails and says what is missing.

**What an agent can do here.** A program that runs as the service's user is the owner already (see the security model below). These commands give it nothing that it could not do. They make it easy and they put it on record. One thing it should not do with that standing is write to a bot as the owner: an agent that operates a host sets an identity first ("Write as an agent, not as you", above), so its messages are marked as its own on this computer and on every computer it reaches.

### The rule that keeps the command line complete

What a person can do in the app's window, a person or an agent can do from a terminal, unless it needs the window itself. One table holds this: `desktop/desktop/terminal/coverage.mjs`. Each call that the window can make, and each call of the phone link, has one entry there:

- the command that does it, or
- one reason from a fixed list: it needs a window (a file dialog, the clipboard, a microphone), it is the window's own (a pane, a preview), it is a phone's own (its notifications, the screen it is shown), or it needs a person at the app (a call that reaches a secret which the terminal cannot read by itself, or sends one somewhere).

Nothing is owed. A new call of the app comes with its command, or with one of these reasons, in the same piece of work. There is no hidden `botkins call <name>`: it went when the last command was written, because nothing was left that a command did not reach. A call that a command covers is done by that command, which shows what it changes and leaves a line in the log. The service has no method `call`, and a request for one gets "The service has no call named call."

`test/terminal-coverage.test.mjs` reads the calls from a service that runs and from the link. It fails when a call has no entry, when an entry names a call that is gone, and when a command in the table no longer exists. So a new call in the window cannot ship without its command or a stated reason.

## Security model

**Who can operate the service.** The control socket has mode 0600 and is in a folder with mode 0700. The two belong to the user that the service runs as. Only that user and root can connect, and the kernel checks this for each connection. The socket has no password and no network port. A user who can connect is the owner and can do everything that the window of the desktop app can do.

**What the service can touch.** The systemd unit for the whole computer runs the service as the user `botkins`. The service can write only to its data folder (`ProtectSystem=strict`, `ReadWritePaths=`). It cannot get new privileges (`NoNewPrivileges=`, no capabilities). It cannot see `/home` or `/root`, and it has its own `/tmp`. Bots do real work on the host: they write files and run tools. With this unit, they do that work in the data folder, or in a folder that you named with `--allow-path`.

**Secrets at rest.** Botkins keeps each credential in a vault, sealed with AES-256-GCM. The key of the vault and the private key of the phone link are wrapped with one more key, the host key. The location of the host key decides how much a copy of the data folder is worth:

| Installation | Location of the host key |
|---|---|
| Linux, whole computer | `/etc/botkins/host.key`, which only root can read. systemd gives the service a copy in memory (`LoadCredential=`). With `--encrypted-key`, the file is encrypted to the machine. |
| Linux, whole computer, where systemd cannot give a credential (some containers) | `/etc/botkins/host.key`, which root and the group `botkins` can read. The installer tells you when it uses this. |
| Linux, one user | `~/.config/botkins/host.key`, which only you can read. |
| macOS, one user | The login keychain (the item `Botkins Terminal Host`). |
| macOS, whole computer | `/etc/botkins/host.key`, which only the user of the service can read. |
| `botkins serve` in a terminal, and Docker without a secret | `host.key` in the data folder. |

This protects the secrets in a copy of the data folder that leaves the computer without the host key. Examples are a backup, a disk image of the data volume, and a folder that someone synchronized by mistake. If the host key is in the data folder, the wrapping gives almost no protection.

This does not protect against a person who is root on the computer while it runs. It also does not protect against a person who runs code as the user of the service. The service must hold the keys in memory to use them. No key store can do more than the accounts and permissions of the system do.

**The log.** The service does not write a pairing code, a token or a key to the log. As a second defense, the log replaces text that looks like a credential with `[hidden]` before it keeps a line. A sign-in session (its page, its code, the address that you paste for a tool, and the text that you type) is never in the log.

**The network.** The phone link listens on one port (47610 unless you change it). The link seals each message itself, between the phone and the host. A phone gets in only with a pairing code. With the relay on, the host opens outgoing connections, and the relay sees only sealed messages.

**Updates.** The source of an update is fixed in the program. A chat, a setting or an environment variable cannot change it. The signature check uses the release key that came with the installed copy.

## What stays in the desktop app

The terminal host runs the workspace without an Electron window. These features depend on the host and its display.

- Viewing and controlling the screen from a phone, unless the service has an X11 display. See [A screen without Docker](#a-screen-without-docker).
- Only the owner's desktop app or paired phone can read or change Wallet contact details and addresses. Neither `botkins payments` nor the control socket gives agents or terminal users access to the profile.
- Unlocking a password manager, choosing one of its items, linking a saved credential to a field of it, attaching saved credentials to a workflow step (`workflowCredentialChoices` / `config.credentials`), and using a saved credential by reference. The owner agreed to this on 2026-11-21: "nothing that reaches a saved secret runs from the command line, so unlocking a password manager and using a saved credential by reference stay in the window and on the phone." These need a person at the app, because the terminal host's socket cannot know that a person is there.
- The app window draws side panes, HTML apps and the website viewer. A phone draws its own side panes. On a Linux host with Chromium and an X11 display, the bot can fill an approved credential into the browser on that screen.
- File and folder dialogs, opening a file or a link on the computer, and the clipboard. A phone uses the calls that need no dialog.
- Desktop notifications. A paired phone still gets its notifications.
- Dictation and live voice in the window of the app. Voice on a phone still works.
- The iMessage and Mail tools work on a Mac only. `botkins mac-tools status` on another computer says so.
- Exporting the wiki as a PDF. The zip and HTML exports work.
- Picture thumbnails of files.

## Troubleshooting

Start with `botkins doctor`. It names most problems and prints the fix.

**`botkins` says that Botkins does not run here.** Run `botkins service status`. If the service is not installed, run `botkins service install`. If it stopped, read `botkins logs -n 50`, or `journalctl -u botkins -n 50` on Linux.

**An update says that a folder does not belong to root alone.** The service for the whole computer gets a new version only into an install folder that belongs to root alone. Each folder above it must be the same. Run the commands that the message shows, for example `sudo chown root /opt && sudo chmod go-w /opt`. `botkins doctor` shows the same problem as the line `Install folder`, and a paired phone shows the same sentence.

**`botkins update --check` says that GitHub does not answer this address.** GitHub limits the questions from one address. Try again later. Botkins 0.16.6 and earlier ask only the GitHub API, so they get this answer more frequently on a cloud machine.

**`botkins` says that this user has no permission to talk to the service.** The service belongs to a different user. For an installation for the whole computer, run the command with `sudo`.

**The service does not start after you changed `config.json`.** The file has a mistake. Run `botkins config edit`, or `botkins doctor` to see the mistake.

**The phone link does not listen.** A different program holds the port. Run `botkins config set link.port <port>`, then `botkins service restart`.

**A phone cannot pair.** The phone must reach one of the addresses in the pairing code. On the same network, check the firewall of the host for port 47610. From a different network, run `botkins relay on`, or set `link.addresses`.

**The service says that the host key is not the key of this data folder.** The data folder came from a different computer, or the key file changed. Put the earlier key back. To start again with new secrets, move `data/keystore.json`, `data/vault.json` and `data/link/link.json` out of the data folder. Then sign each provider in again, and pair each phone again.

**A provider shows "not installed".** Install the command-line tool of that provider on the host. Put it in a folder on the `PATH` of the service, such as `/usr/local/bin`. Then run `botkins providers list --refresh`.

**The relay stays "not connected".** The host needs outgoing HTTPS to `relay.botkins.app`. `botkins doctor` tests it.

**Memory.** At idle the service uses approximately 105 MB of resident memory. This is the value on Linux ARM64 with Node.js 24, for a default installation, one minute after the start. `botkins status` shows the current value. If you use only some providers, set `providers.only` to them, so that the service does not start the others.

## Uninstall

1. Remove the service: `sudo botkins service uninstall`. The data stays.
2. Remove the program: `sudo rm -rf /opt/botkins /usr/local/bin/botkins`.

CAUTION: The next step deletes your bots, chats, credentials and paired phones.

3. Remove the data, the key and the user: `sudo rm -rf /var/lib/botkins /etc/botkins`, then `sudo userdel botkins`.

For an installation for one user, the folders are `~/.local/share/botkins-terminal` (the program), `~/.local/bin/botkins` (the command), `~/.local/share/botkins` (the data) and `~/.config/botkins` (the key). On macOS the data is in `~/Library/Application Support/Botkins Terminal`, and the key is the keychain item `Botkins Terminal Host`.

### Pi packages

The Marketplace no longer offers Pi packages. Packages you installed earlier stay
and load on the next turn in every chat using the Pi harness.

`botkins pi list` shows installed versions and whether they are on.
`botkins pi disable <package>` turns one off, `botkins pi enable <package>`
turns it back on and `botkins pi remove <package>` deletes it. Desktop and paired
phones show the same controls under **Marketplace › Plugins › Installed** when a
package is installed.

## Merchant checkout

Botkins supports [Agentic Commerce Protocol checkout](https://github.com/agentic-commerce-protocol/agentic-commerce-protocol/tree/main/spec/2026-04-17) for merchants that issue an API key and serve `/checkout_sessions` over HTTPS. A store's public website alone does not grant API access.

1. Run `botkins payments acp-connect <hostname>` with the exact merchant API hostname. Enter the merchant's key at the hidden prompt or supply it through standard input. For purchases, the key needs checkout completion permission. Connect Link in Settings. Botkins saves the key in the host vault. Never put it in chat or command arguments.
2. In a private owner chat, ask for a quote with the merchant's public item IDs and currency. Botkins can quote up to 20 distinct items, one unit each. The merchant tool creates a guest checkout and reads it back. It sends no buyer information or payment method.
3. Ask Botkins to buy the items. Review the order and approve in Link. Botkins checks the terms again, submits once and looks for a matching merchant order ID. If the response is lost, use `payment_status` with the same payment handle. It checks the receipt without placing another order.

Direct purchase requires a `ready_for_payment` checkout with selected fulfillment and one compatible Stripe `dev.acp.tokenized.card` handler. The seller must supply its Stripe business profile and accept a Shared Payment Token directly. A browser Link Pay Token or an `acct_` ID cannot substitute for it. When the seller needs more buyer details, requires a separate delegation service or uses another handler, use the merchant's checkout page if available. A quote alone never places an order.

Use `botkins payments acp-disconnect <hostname>` to remove the key. `merchant_discover` prefers a connected ACP merchant. Specify `protocol: "ucp"` to use Shopify UCP instead.

For [cross-store Shopify discovery](purchase-flows.md#find-a-seller-across-shopify-stores), allow Shopping in a private owner chat. `merchant_global_search` and `merchant_global_product` need no payment connection or separate MCP setup. Use `merchant_search` for a single known store.

WebMCP is separate from ACP. On a supported Link checkout, Botkins looks for `get_link_pay_token_merchant` and `set_link_pay_token` in the verified document. The browser must expose these tools. Botkins does not expose arbitrary page tools to the model. Payment review and Link approval still apply.
