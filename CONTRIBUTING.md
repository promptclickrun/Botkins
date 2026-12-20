# Contributing to Botkins

## Reuse existing tools

Botkins should coexist with the person's existing development environment, rather than creating its own little parallel universe of duplicate installations.

For example, a provider CLI may work in a terminal but be invisible to an app launched from the Dock. Find the existing executable and check that it supports the required commands before suggesting another install. If it only needs sign-in, offer sign-in.

When changing provider setup, verify these cases:

- **One compatible installation:** Reuse it even when the app's `PATH` differs from the shell's. Count symlinks to the same executable once.
- **Multiple installations:** Respect an explicit selection. Otherwise, show which path and version Botkins will use and let the person choose another.
- **No compatible installation:** Explain what's missing. Offer installation and a choice to make the CLI available outside Botkins without overwriting existing commands. Verify that a separate shell or app can run it when that option is selected.

## Before opening a pull request

Follow the [repository guide](AGENTS.md) and the relevant platform guide. Describe what changed for the person using Botkins and how you verified it.
