# Working on Botkins

Botkins runs on people's own computers. A fix must work on a fresh install without a maintainer's accounts or local setup.

## Reuse existing tools

Botkins should coexist with the person's existing development environment, rather than creating its own little parallel universe of duplicate installations.

Before offering to install a provider CLI, look for compatible copies on the host and respect the person's selected executable. A missing `PATH` entry or an expired sign-in is not a missing installation. See the [contributor guide](CONTRIBUTING.md) for verification cases.

## Scope and judgment

- Answer questions and reviews without editing. For a change, identify the observable result and how to verify it. Preserve the requested format, including a one-line answer when requested.
- Check assumptions against the current code and the reported behavior. When challenged, investigate gaps, correct specific mistakes, or explain what evidence still supports your conclusion.
- If an approach fails, try another within the agreed scope and permissions. Ask before substituting a different outcome. If one part stays blocked, finish independent work and say what remains blocked and why.
- During longer interactive work, outline the approach briefly. At natural breaks, roughly once a minute, flag findings or changes of direction that matter. Skip updates when nothing changed.
- Write for the intended reader and purpose. Keep private context and internal deliberations out of public issues, pull requests, and release notes. Distinguish a merged fix from a published release.

## Where to work

Read the relevant platform guide before editing: [desktop and terminal](desktop/AGENTS.md) or [phone, Watch and relay](mobile/AGENTS.md). Read both for shared behavior.

- Keep controls and wording consistent across clients. Preserve permissions, approval prompts and support for older paired devices.
- For recurring work or frequent events such as typing, layout and streaming, follow [ENERGY.md](ENERGY.md). Identify what starts and stops the work. Compare the affected activity before and after, including what happens when the feature is idle or hidden.
- For UI and copy, follow [DESIGN.md](DESIGN.md) and [STYLE.md](STYLE.md). Confirm every delete, remove or revoke action, including gestures and menus. For motion, specify what moves and what stays anchored. Check the rendered transition between frames, interruptions and Reduce Motion.
- For mirrored Link files, edit the source in `mobile/link-host/` listed in `desktop/scripts/link-host-mirror.json`. Run `npm run link:sync` in `desktop/`. Preserve the manifest's platform exceptions.

## Verification

For a card change, add an entry per affected route in `.github/card-evidence/` with the source path, client and route, action, observed outcome and changed regression test. Run `node test/card-chatview.mjs` and `node test/card-proof.mjs` from `desktop/` with Chromium and a separate `OUT` directory for each. Verify the actual action, receipt and continuation count. Record native gaps explicitly. Alfie reviews the exact PR head through `Alfie / card review`. Re-run Tests if review finishes after the check. A changed baseline or sibling fixture is not route evidence.

Exercise the requested behavior, including the failure case that prompted a fix. Run the affected package's typecheck and focused tests for code changes. For UI or Link changes, also run `npm run check:gates` and `npm run link:check` in `desktop/`. State any verification gap that affects the result.

When tuning agent instructions, change one broad rule at a time. Compare the same representative tasks before and after with the same model, tools and production reasoning settings. Check outcomes and required formats, not whether the wording matches.
