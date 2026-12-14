#!/bin/sh
set -eu

# Build into a new directory. Link's imports resolve from the bundle root, not deploy/review.
out=${1:?Supply a new staging directory}
mkdir -m 755 -- "$out"
out=$(realpath "$out")
cp deploy/review/package.json deploy/review/package-lock.json "$out/"
for file in mobile/link-host/*.mjs; do
  if [ "$file" != mobile/link-host/dev-host.mjs ]; then cp --parents "$file" "$out/"; fi
done
cp -R --parents mobile/link-host/vendor mobile/link-host/a2ui-botkins-catalog.json \
  desktop/desktop/usage.mjs desktop/desktop/decision-savings.mjs \
  desktop/desktop/model-ids.mjs desktop/desktop/providers/acp/agents.mjs \
  desktop/desktop/pricing/index.mjs desktop/desktop/pricing/prices.json \
  deploy/review/enrollment.mjs deploy/review/host.mjs deploy/review/openrouter.mjs \
  deploy/review/service.mjs deploy/review/workspace.mjs deploy/review/botkins-review.service "$out/"
npm ci --prefix "$out" --ignore-scripts --no-audit --no-fund
node --input-type=module -e 'import { pathToFileURL } from "node:url"; await import(pathToFileURL(process.argv[1]))' "$out/deploy/review/service.mjs"
