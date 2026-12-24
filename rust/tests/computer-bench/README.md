# Computer-use bench

Counts and times computer use on real windows: model calls, tool calls, window reads, seconds,
and whether the result is right. Four tasks: a form, a dialog, two apps, and a drawing.

It needs a display with a window manager and accessibility (Linux: GTK 3 and at-spi), or a Mac
that already lets the driver use Accessibility. It opens windows, so run it on a machine where
that is fine, not on one somebody is working at. The drawing is Linux only.

```sh
cargo build -p bk-host
export BOTKINS_TEST_ENGINE="$(node tests/engine.mjs target/engine)"
node ../desktop/scripts/cua-driver.mjs linux x64 target/cua
node tests/computer-bench/run.mjs --driver target/cua/cua-driver --plans today,after
```

The model is a script on 127.0.0.1 (`tasks.mjs`): `today` is what a model can plan with the tools
of 0.18.3, `after` what it can plan with named controls and drags in a sequence. The numbers
show the mechanism, not what a real model does. `seconds` is measured with no thinking;
`withThinking` adds 7 s for each model call (`--think`).

`--host before=<botkins-host> --host after=<botkins-host>` measures two builds in one run.

## With a real model

Give it a data folder that has the provider signed in, and say which provider and model to use.
The bench reads no key or sign-in.

```sh
node tests/computer-bench/run.mjs --real --root <data folder> --provider <id> --model <id> \
  --driver target/cua/cua-driver --host before=<botkins-host> --host after=<botkins-host>
```
