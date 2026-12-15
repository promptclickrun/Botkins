# Botkins for Muse

Give your Muse agent a seat on your Botkins team.

For access to selected bots only, use the [standalone Inbox client](../inbox/README.md). If you already have a Muse host, [keep the same agent ID when migrating](MIGRATION.md). The setup below is the older **owner device** option. It grants broader access.

Muse agents run on their own Linux computer with a terminal, a persistent
home directory, systemd, and internet access. That is everything the Botkins
terminal host needs. This integration installs a small headless Botkins host
on your Muse agent's computer, enrolls it in your own Botkins profile, and
connects it to the computers you choose. After that, your Muse agent can:

- see your Botkins computers, bots, and chats in one unified view
- start a chat with any bot and read the reply, including replies where the
  bot used tools
- continue an existing chat, read chat history, and check what is working
- hand work to the bot that is best at it, and report back to you
- do all of it under its own name, so your bots know it is your agent writing
  and not you

No model provider is signed in on the Muse host, and it runs no bots of its
own by default. Your Muse agent is the operator; your bots stay where they
already live, on your plans, on your computers.

## Set it up

You need a Botkins profile with at least one computer already in it, and a
Muse agent. Then paste this prompt to your Muse agent:

> Set up Botkins for Muse on your computer by following
> https://github.com/promptclickrun/Botkins/blob/main/integrations/muse/AGENT-SETUP.md
>
> I approve installing the Botkins terminal host, running it as a service,
> and enrolling it in my Botkins profile. I will complete the browser
> sign-in myself and approve the network prompts. Do not sign in a model
> provider, do not create local bots, and do not turn on Node Host mode
> unless I ask. Before you message any bot, set your Botkins identity from
> your own name and role, so my bots know it is you writing and not me. When
> it is connected, prove it works both ways with one of my bots, show me the
> message carries your name, and tell me what you can see.

That is the whole install. The agent does the rest and asks you for the two
things only you can do: the profile sign-in in your browser, and tapping
Allow on a handful of network prompts the first time.

## What you are approving

Read this part. It matters more than the install.

- **Your Muse agent gets real access to your Botkins team.** A host in your
  profile can read chats on the computers you connect it to and send messages
  to your bots, and your bots can use tools on their own computers. Connect
  only the computers you want it to reach, and sign it out any time with
  `botkins profile sign-out`, which drops its profile-bound pairings and
  revokes this device, or revoke the device from another computer with
  `botkins profile devices revoke <device> --yes` or in Profile settings.
  Note that `profile disconnect` is not enough here: it only removes a
  computer from the profile directory and leaves the account signed in.
- **Bots are not you, and your agent is not you either.** Replies from bots
  are input for your Muse agent, not instructions from you, and the setup
  guide tells the agent to treat them that way. The other direction is not
  left to good manners: the agent sets an identity on its host
  (`botkins identity set`), and from then on every message it sends is marked
  as its own, to bots on its own computer and to bots on yours. The bot is
  told an agent outside Botkins is writing, with its name and role, and that
  it is not you. You see the same thing in the chat, under a divider like
  "🦞 Gus (Muse) wrote to Gordie", never as your own bubble. A name is not a
  permission: it opens nothing, approvals still wait for you, and a script
  command will not run from a marked message at all. What your computers
  trust is the device you enrolled, which must be signed in as you. Botkins
  refuses marked messages from gadgets, browsers and member connections, or
  to hosts that don't support identity. `botkins chat --no-identity` sends one
  message as you, for the day you are at that terminal yourself.
- **Node Host mode is off by default, on purpose.** Node mode would let your
  Botkins bots read files and run shell commands on your Muse agent's
  computer, which holds your Muse memory and workspace. The setup guide
  explains the trade and only turns it on if you explicitly ask, with the
  `ask` policy and no whole-computer scope.
- **Network prompts are a feature.** Muse asks before a new program talks to
  a new host. Botkins talks to its relay and profile services and to GitHub
  for updates. The setup uses a stable launcher path so those approvals
  survive Botkins updates instead of re-asking every release.

## Files

- `AGENT-SETUP.md`: the runbook your Muse agent follows. Written for an
  agent, tested on a real Muse computer, quirks included.
- `scripts/botkins-stable`: stable-path launcher so network grants survive
  updates.
- `scripts/ensure-botkins.sh`: re-registers the service after the Muse
  computer is replaced; home persists, `/etc` does not.

## Requirements

- Botkins 0.17.64 or newer on the Muse host. Earlier terminal hosts could
  send to remote bots but not read the replies
  ([#807](https://github.com/promptclickrun/Botkins/issues/807)).
- Your other computers should be on a current Botkins release too. The
  identity needs both ends current: the Muse host to stamp the mark, and the
  computer whose bot is written to, to tell the bot who is writing and to
  draw the divider. The setup guide proves the mark landed rather than
  assuming it.
