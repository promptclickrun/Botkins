---
name: hill-climb-curate
description: Use when the person asks to clean up, prune, dedupe or audit your memory or profile, when AGENTS.md or USER.md has grown past its budget, or after several retros. Keeps self-improvement from turning into clutter.
---

Learning helps only if what you keep stays short, current and loadable. This pass removes, merges and sharpens. It adds nothing new.

1. **Inventory.** Check `memory_read`, `skill_list` for your learned skills and `hill_score` for the changes still being watched. Use `profile_read` as needed for AGENTS.md, USER.md, TOOLS.md, PROACTIVE_PREFERENCES.md, IDENTITY.md and PERSONALITY.md. Changes scored `revert` go first: undo them as hill-climb-retro says and record `hill_verdict` reverted. In an unattended review, preserve kept profile lines even if they repeat something.
2. **Find the waste.**
   - Duplicates across files: the same rule or fact stored in more than one of `memory` and the profile files. Keep one copy in the file that matches its role.
   - Misplaced entries: check each line against the file's job. `memory` holds durable non-profile facts and standing decisions; `USER.md` holds who the person is (current state only, no dated history), never instructions for the bot's style; `AGENTS.md` holds this bot's operating procedures, habits and decision rules; `TOOLS.md` holds notes about this computer, the person's devices and infrastructure; `PROACTIVE_PREFERENCES.md` holds every rule about what the bot tells the person on its own (move such a line out of `AGENTS.md`); `IDENTITY.md` holds this bot's name, role and purpose; `PERSONALITY.md` holds its voice, tone and style, including corrections to how it writes. Classify by subject, not by who said it: a style or behavior rule in `USER.md` is misplaced, so propose moving it.
   - Contradictions: an older line the person later reversed. The newer evidence wins.
   - Stale facts: a finished project, an old address, a tool that's gone, or a logged change whose `revalidate` condition has come true.
   - Vague rules that change nothing ("be careful", "be thorough").
   - Files over budget: AGENTS.md about 60 lines, USER.md about 40, TOOLS.md about 40, PROACTIVE_PREFERENCES.md about 60, a learned skill about 80.
   - Two learned skills that cover the same work: merge into one.
3. **Plan** a short list of edits: merge, cut, sharpen, move to a better home.
4. **Apply** only what is clearly safe and yours. Unattended, remove only the exact profile line scored `revert` for that file. Use `hill_propose` for other profile cuts or rewrites. Removing a rule the person set, deleting a skill, or changing IDENTITY.md or PERSONALITY.md needs the person's yes: ask in a chat, or `hill_propose` in a review nobody watches.
5. **Verify** only files you successfully changed. Read them back and check that nothing needed was lost.
6. **Log** with `hill_log` and undo steps only for verified edits. Never log proposals, skips or reversions as new changes. Report line counts before and after, what moved or went, and what you left for the person.

Never rewrite a whole file just to restyle it. Never delete what another bot or the person owns.
