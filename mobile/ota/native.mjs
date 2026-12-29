import { createProjectHashAsync } from '@expo/fingerprint';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { appleDigests, verifyWidgetBuild } from './apple.mjs';
import { verifier } from './releases.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));

// CNG's ignored native projects and build numbers are machine-specific. Compute from
// the managed inputs, including local Apple targets that autolinking cannot discover.
export async function fingerprint(platform) {
  if (!['ios', 'android'].includes(platform)) throw Error('Choose ios or android.');
  verifier(readFileSync(resolve(root, 'ota/certificate.crt')));
  const saved = process.env;
  process.env = { ...saved, BOTKINS_BUILD: '1', BOTKINS_OTA_CHANNEL: '', BOTKINS_OTA_RUNTIME: '', TEAM_ID: '' };
  try {
    const expo = await createProjectHashAsync(root, {
      platforms: [platform], ignorePaths: ['ios', 'android', 'ios/**', 'android/**'],
    });
    if (!expo) throw Error('No Expo fingerprint');
    const hash = createHash('sha256').update(JSON.stringify([platform, expo]));
    function include(path) {
      const bytes = readFileSync(resolve(root, path));
      hash.update(JSON.stringify([path, bytes.length])).update(bytes);
    }
    for (const path of ['app.config.ts', 'package-lock.json', 'ota/certificate.crt']) include(path);
    for (const dir of ['modules', 'plugins', 'assets/fonts', 'assets/images']) {
      for (const entry of readdirSync(resolve(root, dir), { recursive: true, withFileTypes: true })
        .filter(x => x.isFile()).map(x => resolve(x.parentPath, x.name).slice(root.length)).sort()) {
        if (/\/(build|\.gradle|\.cxx|Pods|node_modules)\/|\.DS_Store$/.test(entry)) continue;
        if (dir === 'modules' && entry.includes(platform === 'ios' ? '/android/' : '/ios/')) continue;
        include(entry);
      }
    }
    if (platform === 'ios') hash.update(appleDigests(root).sources);
    return hash.digest('hex');
  } finally {
    process.env = saved;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const platform = process.argv[2];
  const channel = process.env.BOTKINS_OTA_CHANNEL;
  if (!['beta', 'production'].includes(channel)) throw Error('Choose beta or production.');
  const id = await fingerprint(platform);
  const runtime = `botkins-${platform}-${channel}-${id}`;
  if (process.argv[3] === '--verify') {
    if (runtime !== process.env.BOTKINS_OTA_RUNTIME) throw Error('Native inputs changed after fingerprinting.');
    if (platform === 'ios') verifyWidgetBuild(root);
    process.exit(0);
  }
  mkdirSync('.expo', { recursive: true });
  writeFileSync(`.expo/${platform}-${channel}.json`, JSON.stringify({ platform, channel, fingerprint: id }, null, 2) + '\n');
  console.log(runtime);
}
