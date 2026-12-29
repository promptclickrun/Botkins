// Only deployment needs Cloudflare resource identifiers. Pin the existing
// account and both namespaces together so a swapped binding fails the build.
import { writeFileSync } from 'node:fs';
import { hex } from './releases.mjs';
import { check } from './protocol.mjs';

const { OTA_ACCOUNT_ID: account, OTA_RELEASES_ID: live, OTA_PREVIEW_ID: preview } = process.env;
check(hex([account, live, preview].join(':')) === '09efb2f15c3174b3923cffbe6a3811d2a0d898c6aa24980b052d7aa8674665e1',
  'Check the Botkins account and the production and preview KV bindings.');

const config = {
  name: 'botkins-updates',
  account_id: account,
  main: '../index.mjs',
  compatibility_date: '2026-11-19',
  // Keep the existing dashboard-managed custom domain. No zone edits.
  workers_dev: true,
  preview_urls: false,
  observability: { enabled: false },
  assets: {
    directory: './public',
    binding: 'ASSETS',
    html_handling: 'none',
    not_found_handling: 'none',
  },
  vars: { OTA_STAGE: 'production' },
  kv_namespaces: [{ binding: 'OTA_RELEASES', id: live, preview_id: preview }],
  previews: {
    vars: { OTA_STAGE: 'preview' },
    kv_namespaces: [{ binding: 'OTA_RELEASES', id: preview }],
  },
};

writeFileSync('ota/generated/wrangler.json', JSON.stringify(config, null, 2));
