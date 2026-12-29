import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { appleDigests, beginWidgetBuild, verifyWidgetBuild } from './apple.mjs';

// Keep the input fixture independent of the production list. Run in an
// isolated tree, including the real relative links shared by both Watch targets.
const inputs = [
  'scripts/build-widget-assets.mjs', 'scripts/render-svg.swift', 'scripts/botkin-symbols.py',
  'link-host/botkin-heads.mjs', 'link-host/face-market.mjs', 'src/ui/ProviderIcon.tsx',
  'assets/images/providers/antigravity.png', 'design/botkins-kit/customize.js',
  'design/botkins-kit/avatars/brim.svg', 'assets/botkins/layers/brim-shell.webp',
];
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'botkins-widgets-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const name of [...inputs, 'targets']) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    cpSync(fileURLToPath(new URL('../' + name, import.meta.url)), join(root, name),
      { recursive: true, verbatimSymlinks: true });
  }
  return root;
}

test('the publisher and a fresh Mac render agree, but a dirty archive fails', t => {
  const root = fixture(t);
  const before = appleDigests(root);
  assert.throws(() => verifyWidgetBuild(root));
  const finish = beginWidgetBuild(root);
  for (const path of ['widgets/BotkinHeads.swift', 'watch/WatchBotkinHeads.swift',
    'widgets/assets/brim-bluebell.png', 'widgets/assets/provider-kiro.png', 'widgets/symbols/botkin.brim.svg']) {
    appendFileSync(join(root, 'targets', path), 'different local render');
  }
  writeFileSync(join(root, 'targets/widgets/assets/brim-layer-rest.png'), 'regenerated layer');
  finish();
  const after = appleDigests(root);
  assert.equal(after.sources, before.sources);
  assert.notEqual(after.outputs, before.outputs);
  verifyWidgetBuild(root);

  for (const path of ['widgets/assets/brim-bluebell.png', 'widgets/symbols/botkin.brim.svg',
    'watch-widgets/WatchBotkinHeads.swift', 'widgets/BotkinHeads.swift', 'widgets/WidgetArt.swift']) {
    const file = join(root, 'targets', path);
    const original = readFileSync(file);
    appendFileSync(file, 'edit after rendering');
    assert.throws(() => verifyWidgetBuild(root), /Regenerate/, path);
    writeFileSync(file, original);
  }
  beginWidgetBuild(root); // an interrupted run invalidates the old snapshot
  assert.throws(() => verifyWidgetBuild(root));
});

test('all generator inputs and native target sources participate in compatibility', t => {
  const root = fixture(t);
  const before = appleDigests(root);
  for (const name of [...inputs, 'targets/widgets/BotkinLiveActivity.swift', 'targets/watch/BotkinFace.swift',
    'targets/watch-widgets/BotkinsWidgets.swift', 'targets/widgets/expo-target.config.js', 'targets/share/Info.plist']) {
    const file = join(root, name);
    const original = readFileSync(file);
    appendFileSync(file, 'changed');
    assert.notEqual(appleDigests(root).sources, before.sources, name);
    writeFileSync(file, original);
  }
  const finish = beginWidgetBuild(root);
  writeFileSync(join(root, 'design/botkins-kit/avatars/added.svg'), 'new head');
  assert.throws(finish, /changed during/);
  assert.notEqual(appleDigests(root).sources, before.sources);
  const link = join(root, 'targets/watch-widgets/WatchBotkinHeads.swift');
  rmSync(link);
  symlinkSync('../watch/WatchIdentity.swift', link);
  assert.throws(() => appleDigests(root), /Unexpected Apple input link/);
});
