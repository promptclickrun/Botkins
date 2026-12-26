# Release rehearsal

One command runs a release candidate of the terminal host on a copy of a real workspace, on Linux,
for an hour of a normal day. It fails at every pause over 250 ms in which other work waits, and
names what held it. It also fails when the host logs a `[stall]`, when a phone waits over 2 s for an
answer, or when a step of the load fails.

```
node rust/tests/rehearsal/rehearse.mjs --host <path to botkins-host> [--data <Botkins' data folder>]
```

`--host` is the host under test: `bin/botkins-host` of a release package, or a release build
(`cargo build --release -p bk-host --bin botkins-host -p bk-cli --bin botkins -p bk-compute --bin bk-exec`).
A debug build is many times slower, so its times say nothing. `--help` lists the other options.

It needs Linux, Node 26 or later, `bubblewrap` and `openssl`. With `systemd-run --user` the whole rehearsal
runs under a CPU and memory limit, else under `nice` only. It exits with 0 (passed), 1 (failed) or
2 (could not run).

The engine programs come from the data folder. A release that needs a newer engine than the live
host has fails its turns, so put that engine there first.

## The copy

- The database is read with SQLite's own backup while the live host runs. The live folder is only
  read.
- Only the folders the workspace reads are copied (`copy.mjs`, `COPIED`). Keys, sign-ins, pairings,
  paired devices, saved passwords and provider folders stay behind, and so do `.env` and key files
  in the copied folders.
- Before a host opens the copy: routines, workflows, panel schedules, triggers, channels, outside
  tool servers, queued messages, unfinished turns and tasks, and the relay are off, and every model
  choice points to a stand-in. The run stops if anything is left on.
- The copy runs in a network of its own that has a loopback and nothing else (`sandbox.mjs`), with a
  view of the disk that has no live data and no home folder.
- The copy is deleted at the end, also after a failure. The report has no content of the workspace:
  only names of places in the code, names of the load's steps, counts and times.

## The load and the measure

Two hosts run: the copy's, and a small second one that shows it in one view with its own window. A
phone is paired with the first. Stand-ins answer for the model and the voice provider (`standins.mjs`).
The load (`drive.mjs`, `day`) sends messages, runs several turns at once, hands tasks over, saves and
reads memory, changes a bot, searches, opens old chats, opens the Storage page while bots search past
chats, and from the second computer opens an old chat, sends a message and starts a voice call.

A probe on a thread of its own asks each host for the workspace lock every 20 ms, over the host's
local socket (`probe.mjs`). Its answer time is how long other work waited. The host's log names the
place of every hold of 250 ms or more, and the report joins the two. `botkins doctor` reports only
pauses from 1 s, so it is not used. A wait with no single hold to blame, in which the host waited for
a processor for most of the time, is counted as the computer's and does not fail the run.

On a busy computer the numbers are worse than on a quiet one. The report gives the processor, disk
and memory pressure of the computer before and during the run. For each pause it also gives how long
the host waited for a processor. Run it when the computer is quiet, and compare releases that ran
under the same conditions.

## Its own test

```
node --test rust/tests/rehearsal/rehearsal.test.mjs
```
