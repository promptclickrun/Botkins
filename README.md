<p align="center">
  <a href="https://promptclickrun.github.io/Botkins/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="docs/assets/wordmark-dark.png">
      <img src="docs/assets/wordmark.png" alt="Botkins" width="360">
    </picture>
  </a>
</p>

<p align="center"><strong>Your own team of AI bots. On your computer. On your plans. Under your control.</strong></p>

<p align="center">
  <a href="https://github.com/promptclickrun/Botkins/releases/latest">Download for desktop</a> ·
  <a href="https://apps.apple.com/us/app/botkins-your-bots/id6836683371">Get the iPhone app</a> ·
  <a href="https://botkins.app/downloads">Join the Android beta</a> ·
  <a href="https://promptclickrun.github.io/Botkins/">Website</a> ·
  <a href="LICENSE">MIT License</a>
</p>

---

Botkins is a home for your AI bots. You make a team. Each bot has a name, a job and a face. They chat with you, work on tasks, run on a schedule and keep notes with you.

The bots run on your computer. They use the AI plans you already pay for: **ChatGPT**, **Claude**, **GitHub Copilot**, **OpenCode** and more. You do not need a new account. You do not need a new subscription.

Pair the phone app, and your team goes with you.

## Why Botkins

- **Your computer does the work.** Chats, files, memory and the wiki stay on your disk as plain files.
- **Your plans do the thinking.** Sign in with the providers you have. Botkins never sees your passwords.
- **Your rules apply.** You choose what each bot can see, touch and send. Risky steps ask you first.
- **Your team has character.** Every bot has a face: 10 built-in characters, more in Marketplace, 8 themes, live animations that show what the bot is doing.

## Features

### Bots that feel like a team

- **Create a bot in seconds.** Start from a template, from your GitHub Copilot agents, or from scratch. Give it a name, a role and instructions.
- **Make it yours in Bot Studio.** Pick 1 of 10 built-in characters (Marketplace has more), 7 palettes, 6 eye styles, or 4 colors of your own. The Botkin acts out the work: it thinks, plans, codes, browses, waits and celebrates.
- **Give every bot a memory.** Each bot keeps a `MEMORY.md` of durable facts and standing decisions. It reads the file at the start of every chat. You can read, edit or clear it.
- **Shape how a bot works.** Under **Profile files**, edit `AGENTS.md` (working habits), `USER.md` (who you are), `IDENTITY.md` (name and role), `PERSONALITY.md` (voice, tone and writing style), `TOOLS.md` (device notes) and `PROACTIVE_PREFERENCES.md` (what to bring up or leave out).
- **Switch personalities.** Create one under **Settings > Personalities** or install one from **Market > Personalities**. Each bot gets a copy you can edit without affecting other bots.
- **Bots get better on their own.** On every harness, a bot notes when you correct it, state a rule, or one of its tools fails. When a pattern comes back, it quietly improves its own memory, instructions and skills, measures whether that helped, and takes back what didn't. Anything other bots read comes to you as an idea first.
- **Save and share templates.** Export a bot as a `.json` file. Templates never include chats, folders or credentials.

### Chats that do real work

- **Chat live.** Replies stream in. You see the bot think, see each step, and approve each risky action.
- **Steer or queue.** Type while a bot works. Guide the reply now, or queue the next message.
- **Chat in groups.** Put two to six bots in one chat. Use `@` to ask one bot.
- **Let bots help each other.** With **Teamwork**, a bot can ask a teammate for help. The helper sees only what it needs.
- **Mention anything.** Type `#` to add a project, a wiki page or a file. Type `/` for commands and skills.
- **Start in a project.** Choose **Settings > Chat > Default project** on each device. Pick another project or **No project** for one thread without changing the default. Starting from a project's page uses that project.
- **Get rich answers.** Bots reply with Markdown, tables, charts, cards and small interactive apps.
- **Card Studio.** When you review a private recipe on your phone or computer, you can link one button to a local manual workflow. Botkins asks you to confirm the named workflow each time. The workflow receives no card data. Replace the recipe without selecting a workflow to remove the link.
- **Work in a project folder.** Pick a folder and a mode: **Default**, **Plan** or **YOLO**. See every change as a diff. Commit with one click. Botkins never pushes for you.
- **Switch models at any time.** The conversation goes with you. See each plan's limits, such as "62% of weekly left · resets Mon".

### Work that runs while you sleep

- **Today.** Bots post to **Feed**, **Ideas** and **Goals**, and keep live **panels** up to date.
- **Routines.** Schedule a bot once, daily, on weekdays, weekly, or with cron. Choose where the result goes.
- **Workflows.** Build event-driven graphs from schedules, tasks, chats, webhooks, channels, and GitHub triggers (real-time relay webhooks + persisted-cursor `gh` backfill/fallback, multi-repo `repos[]`, 12 canonical events, durable delivery ledger, waiting-queue serialization, self/chain loop guards, 1-click **Run last event** replay, and 24 typed fields) with deterministic conditions, approvals, agent/model steps, and outputs including native GitHub actions (`comment`, `label.add`, `label.remove`, `assign`, `review.request`, `review.approve`, `review.changes`, `close`, `reopen`, `issue.create`) backed by single-repo Botkins Agent installation tokens or local `gh`.
- **GitHub (`@botkins-agent`).** Install the **Botkins Agent** GitHub App from **Settings › GitHub** (desktop, phone, or `botkins github install`), turn on **Answer `@botkins-agent` mentions** per repository, and mention `@botkins-agent` (or `@botkins-agent <bot name>`) on issues and pull requests. Your host acknowledges with 👀, runs the bot under unattended read-only safety gates, and replies as **Botkins Agent** showing which bot answered—with strict per-installation isolation and no personal GitHub tokens sent through the relay.
- **Tasks.** A task board with Later, Ready, Working, Needs you and Done. Ready tasks start on their own. You can name a bot to review the result. In a private project chat, ask a bot to handle your current task reviews, assignments and workflow approvals for that project.
- **Working notes.** Bots leave each other short notes on a task or in a project: a finding, a decision, a blocker, a handoff. The next bot reads them as notes, never as instructions. Read and delete them with `botkins notes`.
- **Usage.** See turns, tokens and cost by day, model and bot. Export to CSV.
- **Background mode.** Close the window. Botkins keeps running, so routines and your phone keep working.

### Shared knowledge

- **Wiki.** You and your bots keep one notebook about goals, projects, people, meetings and playbooks. Pages are plain `.md` files. Export as Markdown, web page or PDF.
- **Projects.** Each project has chats, panels, a to-do list, access rules and git changes.

### Tools and connections

- **Per-bot tool policy & on-demand loading.** Choose **Always**, **On demand**, or **Off** per tool family or individual tool in each bot's **Tools** settings (desktop and phone), or from a terminal with `botkins bots tools list <bot>` and `botkins bots tools set <bot> <family|tool> <always|deferred|off>`. Only **Always** tools are sent directly on every turn; **On demand** tools stay out of the prompt until needed and are loaded through native deferral (Copilot SDK, Claude Code MCP search) or Botkins' `tool_search` / `tool_get` / `tool_call` bridge, keeping the prompt prefix cache-stable while showing the real tool names in activity.
- **Skills.** Teach every bot a task once with a `SKILL.md` folder.
- **MCP servers.** Add local or remote servers. Sign in with a key, a header or OAuth.
- **MCP Tasks.** When a connected tool returns a background job, follow it in Activity on desktop or phone. The host checks progress without calling the model and brings the result back to the original chat. [Supported calls and recovery](desktop/docs/terminal.md#mcp-tasks).
- **Hooks.** Run your own command when a bot edits a file, uses a tool or finishes a turn, with no plugin. Make one in Settings, from the command line or by asking a bot ([guide](desktop/docs/HOOKS.md)).
- **Plugins.** Browse GitHub plugin catalogs. Review what a plugin declares before you install it.
- **Marketplace.** Connect more than 1,000 apps through your own Composio account.
- **Mac tools.** Let bots read or send iMessage and Mail. Each send asks you first.
- **Voice.** Dictate, hear replies read aloud, or talk live with a bot. Use OpenAI, Azure, ElevenLabs, Gemini or your own server.

### Botkins on your phone

- **Pair in seconds.** Scan a QR code. Your phone can do what your computer can do.
- **Chat, approve and steer** from anywhere. Get notifications and Live Activities, including a compact CarPlay view.
- **Take the primary Botkin to your Watch.** See its latest conversation and avatar, talk live through the paired iPhone, and hear replies on Watch.
- **Let bots use your phone, if you allow it.** Choose what bots can do with your calendar, contacts, Health, location, photos and Apple Music. On supported phones, you can also let bots set and cancel Botkins alarms.
- **Apple Home on iPhone.** In Device access, choose Read to let bots list accessories and scenes and check live values in private chats. Interact also lets them run scenes and control supported accessories. Keep Botkins open on your iPhone. Existing control-only grants remain unchanged until you opt in.
- **Open from Shortcuts.** Open Botkins, open a selected Botkin's latest or new chat, send a background prompt, or start a voice chat.
- **Control computer.** Open the live desktop from Home or a screen your bot shows in chat. Use the trackpad, touch, keyboard, and clipboard with an owner check and the access level you choose.
- **Use it away from home.** Turn on the relay, and your phone reaches your computer from any network.

### Review a checkout

In a private chat, you can ask Botkins to buy from a [connected ACP merchant](desktop/docs/terminal.md#merchant-checkout). At stores that accept a direct Stripe Shared Payment Token, review the items, delivery and total, then approve in Link. Botkins places the order and checks the merchant's confirmation. On supported browser checkouts, Botkins can use the store's WebMCP tools.

### Use Botkins anywhere

- **Mac with Apple silicon, Windows, Linux and Docker.** Linux on x64 and arm64. Signed and notarized on Mac. Updates check GitHub Releases.
- **Headless servers.** Run Botkins as a service on a computer with no screen, and use it from your phone. One command installs it, and `botkins` operates it from a terminal. See [Run Botkins from a terminal](desktop/docs/terminal.md).
- **External agents.** Give another agent an Inbox and access to selected bots without adding an owner device. See the [integration directory and tested clients](integrations/README.md).
- **One-click Azure.** Deploy a VM that runs Botkins with its own relay, then open the pairing link it returns on your phone. It works from a phone, with no SSH key. New deployments include a virtual desktop with Chrome that you can see and control after granting access on your phone. See [Botkins on Azure](deploy/azure/README.md).

  [![Deploy to Azure](https://aka.ms/deploytoazurebutton)](https://portal.azure.com/#create/Microsoft.Template/uri/https%3A%2F%2Fraw.githubusercontent.com%2Fpromptclickrun%2FBotkins%2Fmain%2Fdeploy%2Fazure%2Fazuredeploy.json/createUIDefinitionUri/https%3A%2F%2Fraw.githubusercontent.com%2Fpromptclickrun%2FBotkins%2Fmain%2Fdeploy%2Fazure%2FcreateUiDefinition.json)
- **Bring your hosts to another device.** Set up an optional Botkins profile, then sign in on another phone or desktop with a passkey and a trusted-device approval or email code. Botkins links the computers and teams you configure. You can also continue with local pairing and set up a profile later.
- **Computers and teams.** Pair one Botkins with another, or join a team with an invite code, from the first launch or Settings → All computers, and switch between them from the side menu. The same page shows every computer's version and updates them all at once.

## Privacy and security

Botkins is built to keep your work yours. This is how.

| Promise | How Botkins keeps it |
| --- | --- |
| **Optional profiles.** | Direct pairing works without an account. A profile stores your verified identity, devices and public host connection details. Your bots, chats, memory and wiki live on the host. |
| **Telemetry you can turn off.** | Usage and crash data is on by default. It never includes your chats, files, names or email. [See what is sent and how to opt out](#telemetry). |
| **We never see your passwords.** | Each provider's own tool keeps its own sign-in. |
| **Secrets stay locked.** | Keys and tokens live in an encrypted vault. The system keychain guards the vault key. Values are never shown again after you save them. |
| **Bots never see your passwords either.** | A bot asks for a secret with a **secure input**. It gets a one-time handle that works only for the destination you approved, and expires in five minutes. |
| **Your password manager works.** | Link fields from 1Password, Bitwarden or Proton Pass. The value is read only when needed. |
| **Phone links are end-to-end encrypted.** | X25519 key exchange and ChaCha20-Poly1305 seal every message. Each message number is accepted once. |
| **Relay privacy** | New installations allow the relay when phone access is on. Upgrades keep your choice. The relay cannot read your encrypted conversations. If you turn it off, Botkins push alerts use generic text. |
| **Notifications are sealed.** | Apple and the relay see only "New message". Your phone opens the text. |
| **You set the limits.** | Per-chat approvals, per-bot project access, and per-source phone permissions. Unwatched runs (routines, tasks, refreshes) can only read. |
| **Bot apps are sandboxed.** | Pages that bots make have no network and no file access. Botkins asks before one opens a link. |
| **Link previews in replies.** | Your computer loads public pages and photos for previews. Private networks are blocked. Turn previews off in Settings → Appearance. HTML in messages stays text. |
| **Releases are verifiable.** | Each release ships with `SHA256SUMS` and a signature. |
| **The code is open.** | Read every line. MIT licensed. |

For the full trust model, read the [link host notes](mobile/link-host/README.md), [relay notes](mobile/relay/README.md) and [profile service](profiles/README.md).

### Telemetry

Botkins sends a small amount of usage and crash data, so we can find crashes, hangs and slow spots and see which features people use. **It is on by default, and you can opt out completely.** Every feature works the same with it off.

**What is sent**

| Data | Details |
| --- | --- |
| **Random IDs** | One for you, one for each install and one for each session. They aren't made from your account, email or hardware. |
| **App and system** | App version and build, release channel, operating system and version, processor type, and whether it's a desktop, server, phone or tablet. |
| **Use** | When the app opens and closes, how long it stays open, and which features are used, from a fixed list such as "chat sent" or "routine run". |
| **Replies** | How long a reply took, how many tools ran or failed, whether it finished, the type of run and the engine used. |
| **Speed and connection** | Launch time, and how long it took to reconnect, how many tries, and whether it was direct or through the relay. |
| **Problems** | Error codes, crashes and hangs, with technical crash locations. Never the error message. |

**What is never sent:** your prompts, messages or replies, chat titles, tool inputs or results, file names or contents, memory or wiki pages, passwords or keys, names, emails or web addresses.

The data goes to our own service on Cloudflare, which rejects anything that isn't on the allowed list. It doesn't store your IP address, and it deletes the data after three months.

**How to opt out**

- **Mac, Windows or Linux app:** open **Settings → About** and turn off **Share usage and diagnostics**.
- **iPhone or Android:** open **Settings → About** and turn off **Share usage and diagnostics**. This also asks the computers you own to stop, if they're reachable.
- **Terminal or server:** run `botkins telemetry off`. Check it with `botkins telemetry status`.
- **Before the first start:** set `DO_NOT_TRACK=1` or `BOTKINS_TELEMETRY=0` on the computer that runs Botkins. While either is set, telemetry stays off, whatever the app or a phone says.

Opting out stops sending right away, discards anything still waiting, and stays off after a restart. Your phone and each computer have their own setting.

**Send feedback** is separate. It posts a public GitHub issue only when you send one, and you can uncheck the diagnostics. Our relay counts whether it was delivered, without your IDs or text.

See the [full list of events](docs/telemetry.md), the [exact schema](contracts/telemetry-v1.json) and the [privacy policy](https://botkins.app/privacy).

## Get started

1. Download the app for your computer from [GitHub Releases](https://github.com/promptclickrun/Botkins/releases/latest): a Mac with Apple silicon, Windows, or Linux (x64 or arm64). 0.18.2 was the last version for Intel Macs.
2. Open Botkins. Sign in to ChatGPT, Claude or GitHub Copilot. One is enough.
3. Add your Copilot agents as bots, or create a new bot.
4. Say hello.

For your phone, get [Botkins for iPhone](https://apps.apple.com/us/app/botkins-your-bots/id6836683371) from the App Store, or join the [Android beta](https://botkins.app/downloads). Then open **Settings → Phone** on your computer and scan the code.

You can update the GitHub Copilot SDK without updating Botkins. On your computer or paired phone, open **Settings → Model providers** and select **Check for updates**. If an update is available, open **GitHub Copilot** and choose **Install when idle**. From a terminal, run [`botkins providers update copilot`](desktop/docs/terminal.md#update-a-model-provider). The update affects only the selected computer's copy of the SDK.

## Build from source

| Component | Getting started |
| --- | --- |
| [Desktop](desktop/README.md) · Electron, with the [host](rust/README.md) in Rust | In `desktop/`, run `npm ci`, then `npm start`. |
| [Mobile](mobile/README.md) · Expo and React Native | In `mobile/`, run `npm ci`. Run `npm start` for Metro, or `npm run ios` to build for an iOS simulator. |
| [Relay](mobile/relay/README.md) · Cloudflare Worker | In `mobile/relay/`, run `npm ci` and `npm test`. |
| [Gadget](gadget/README.md) · ESP32 firmware and its contract | In `gadget/`, run `sh firmware/build-host.sh`, then `node --test tests/*.test.mjs`. |

Each component has its own package manifest and lockfile. Run `npm test` in the component you change. For changes to the desktop–phone link, run both app suites and read the [link contract](mobile/docs/link-contract.md).

To refresh the desktop copy of the mobile link client, install the dependencies of both apps. Then run `node scripts/build-link-client.mjs` from `desktop/`. The desktop tests compare the generated client and the appearance catalog with the mobile sources.

The project website is in [`docs/`](docs/). GitHub Pages serves it from the `main` branch.

## Contributions

See the [contributor guide](CONTRIBUTING.md) for project principles and verification examples.

Open a pull request to change the default branch. A reviewer must approve the latest changes. The repository owner can merge a pull request without an approval.

If your change affects battery life, use the [energy efficiency guide](ENERGY.md) to check what runs while a feature is active, idle and out of view. Include the comparison in your pull request.

## License

Botkins uses the [MIT License](LICENSE). The fonts, provider marks, and third-party code have separate notices. See the notices for the [desktop app](desktop/desktop/THIRD-PARTY-NOTICES.txt) and the [mobile app](mobile/THIRD-PARTY-NOTICES.txt).
