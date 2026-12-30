# Signed phone updates

Use this for small fixes to existing JavaScript and bundled resources on iOS and Android. Builds without `BOTKINS_OTA_CHANNEL` keep remote updates off. Existing installs need a compatible store build to participate. Desktop updates, the relay, Watch apps and extensions ship separately.

## Decide whether to ship a new binary

- Use the stores for native code or dependencies, permissions, entitlements, SDK changes, app configuration, signing changes and new capabilities. Keep downloaded fixes compatible with older paired computers, the embedded app and its data. An irreversible migration prevents a safe rollback.
- Review [Apple 2.5.2](https://developer.apple.com/app-store/review/guidelines/#software-requirements) before each release. Downloaded code must not introduce or change features or functionality. [Google Play's device and network abuse rules](https://support.google.com/googleplay/android-developer/answer/16559646) restrict app self-updates and downloaded executable code. Interpreted code must still comply with all policies. Never deliver native executables here. Use store review whenever the scope or the applicable runtime exception is uncertain.
- `native.mjs` combines Expo's platform fingerprint with the lockfile, config, plugins, local modules, app resources, iOS targets and the pinned certificate. It ignores generated projects and normalizes build numbers, team and channel. The lockfile check is deliberately conservative. A mismatch stops publishing, even if a dependency change looks harmless. Investigate differences across machines before rebuilding. Never copy an old hash over a new one.

## Prepare once

Run commands from `mobile/` with Node 24 and Python 3. Rendering the Apple widgets also requires macOS, Xcode, Pillow and NumPy. Keep the workflow disabled until all gates are in place.

1. Assign a signing custodian and a recovery owner. On a trusted offline machine, create a dedicated self-signed RSA certificate for Expo code signing (at least 2048 bits, digital signature and code signing usages). Follow the [Expo signing guide](https://docs.expo.dev/eas-update/code-signing/). Store the private PEM in the organization's restricted vault, keep an encrypted recovery copy and test recovery. Review its public fingerprint independently. Commit **only the public certificate** as `ota/certificate.crt`. Never use a test identity, store signing key or relay secret. Choose an expiry covering the supported lifetime of these builds, for example five years. Record the expiry and owners in the vault. Set reminders 12, 6 and 3 months ahead. Begin rotation at the first reminder. A replacement trust root requires new binaries, new fingerprints and a reviewed history migration. Preserve the old signed history and assets throughout the transition. Do not overwrite the certificate in place and expect installed phones to trust it. On suspected compromise, freeze publishing and activation immediately, revoke access and expedite store builds with a new trust root.
2. Protect main and the workflow, signing scripts and baseline files with code review. In GitHub Settings → Environments create the three environments below. Limit each to protected main, require independent reviewers, and prevent self-review and bypass. Keep secrets environment-specific. If these controls are unavailable leave the workflow off.
3. In Cloudflare use the existing `botkins-updates` Worker, `updates.botkins.app` and its `OTA_RELEASES` binding. Set three variables in `phone-ota-deploy` and in the local bootstrap environment. Use the existing account ID for `OTA_ACCOUNT_ID`, the `botkins-ota-releases` namespace ID for `OTA_RELEASES_ID` and the `botkins-ota-preview` ID for `OTA_PREVIEW_ID`. [The config generator](wrangler.mjs) checks all three against a pinned digest. Keep preview URLs off. Keep the domain attached in the dashboard. Wrangler uses the existing pinned installation under `relay/` with the **OTA config**.
4. Check any existing CI token's scope before reuse. Otherwise use the Worker's external CI/CD account API token option. Limit it to [Editor on this single Worker](https://developers.cloudflare.com/workers/authorization/workers/). No account-wide Workers role, DNS, zone route edits, direct KV API or R2 access is needed. Keep API tokens out of builds and local project files.

| Protected GitHub environment | Secret | Value and purpose |
| --- | --- | --- |
| `phone-ota-sign` | `OTA_PRIVATE_KEY` | Dedicated PEM from the custodian. The signing step uses only Node built-ins and verifies its own signatures. |
| `phone-ota-deploy` | `OTA_WORKER_TOKEN` | Scoped deploy token. Passed only to Wrangler. |
| `phone-ota-activate` | `OTA_ACTIVATE_TOKEN` | Independent random bearer value with at least 32 bytes of entropy. Set the same value as a **production Worker secret** in Cloudflare. Keep it out of previews. |

Only the public key is packaged in the Worker. A deployer controls the server and its bindings, so review Worker changes as privileged code. The native signature check remains essential even with approval gates. Never put secret values in issue text, command arguments, artifacts, logs or chat.

### Empty server

Only with explicit deployment approval, from a clean reviewed checkout, verify both namespaces are empty and the domain still serves the placeholder. Prepare the first deployment locally.

```sh
npm ci --prefix relay --ignore-scripts
node ota/cli.mjs bootstrap --empty-local-directory
node ota/wrangler.mjs
relay/node_modules/.bin/wrangler deploy --config ota/generated/wrangler.json --dry-run
```

Inspect the bindings, empty history and pinned key. For the approved initial deployment only, supply the scoped token via a secure environment and run the last command without `--dry-run`. Confirm [state](https://updates.botkins.app/state) has null active and deployed values, and `/history.json` contains an empty array. Never bootstrap over an existing release. No KV seed is needed. The **Bootstrap empty phone OTA service** workflow is the alternative when the scoped token is stored only in GitHub: confirm the empty namespaces and placeholder, dispatch on main, then independently approve the phone-ota-deploy environment. It refuses an initialized service, deploys only the empty history, and verifies that both channels receive no update. It never needs signing or activation secrets. Preview KV stays separate and the preview handler refuses production channels and activation.

### Native builds

1. Run `npm ci`. Set the same `BOTKINS_CARPLAY` build flag on the native builder and in GitHub repository variables. Use a clean native project. Set `BOTKINS_OTA_CHANNEL=beta` or `production` explicitly on the existing release scripts. **The TestFlight script uploads.** For local verification without uploading, run the following for one platform at a time in a clean scratch checkout with the usual release environment.

   ```sh
   platform=ios  # or android
   export BOTKINS_OTA_CHANNEL=beta
   if [ "$platform" = ios ]; then node scripts/build-widget-assets.mjs || exit 1; fi
   BOTKINS_OTA_RUNTIME="$(node ota/native.mjs "$platform")" || exit 1
   export BOTKINS_OTA_RUNTIME
   npx --no-install expo prebuild --no-install --platform "$platform"
   python3 ota/check-native.py "$platform"
   ```

2. Repeat for both channels. The release scripts check the generated project before archiving. Verify the built Expo.plist or Android manifest and resources contain the correct platform, channel, runtime, public certificate, signature metadata and URL. Test a release build on each platform. A beta binary stays on beta. Submit the production-channel binary to the stores, even when it passes through internal testing first.
3. For a validated binary, review and copy its generated `.expo/<platform>-<channel>.json` into `ota/baselines/<platform>-<channel>-<fingerprint>.json` in a separate PR. Record the exact build and source revision with the review. The beta and production baselines for a platform must match on native inputs. A missing baseline blocks the operation. Only after approval set the repository variable `OTA_ENABLED` to `true`.

### How the Apple fingerprint stays reproducible

TestFlight exports the channel before running the widget generator. The Mac and the Linux publisher both fingerprint the Apple source files, including the generator, its Swift and Python helpers, the palette renderer, avatar SVGs, WebP layers, provider artwork, head mappings, Watch links and hand-written native targets. Only the generated widget PNGs, symbol SVGs and two generated Swift tables vary independently of this hash. Expo prebuild creates the Apple asset catalogs separately.

The generator also records the local source and output digests in `.expo/ota-widgets.json`. After prebuild, `check-native.py ios` recalculates the runtime and verifies those exact local bytes before Xcode archives the app. A missing or stale record means the build must repeat the generation and prebuild steps. Keep the local record out of approved baselines. The phone compatibility CI check compares the Linux publisher with macOS after real widget rendering.

## Release and recovery

Open **Actions → Signed phone updates → Run workflow** on main. Review the source revision and rollback plan. Choose one platform, its approved fingerprint and the current active digest from `/state`. Use `empty` only for the first ever beta. Both platforms and all runtimes share one history. Wait for active and deployed to agree before the next operation.

| Operation | Channel | Target | Percent |
| --- | --- | --- | --- |
| publish | beta | Leave blank. A fresh export must match the native baseline. | 100 |
| promote | production | Current compatible beta update UUID from the signing log. Reuses its exact content. | Start small, e.g. 5 |
| expand | production | Current production UUID. The update and cohorts keep their identity. | Increase up to 100 |
| rollback | affected channel | Earlier UUID on that same runtime and channel, or `embedded` | 100 |

- Review the unsigned content digest, then approve signing. Review the new record digest, update ID and job inputs before approving deployment. The workflow retrieves the previous signed history and checks every asset before adding new content. Deployment stages a complete snapshot and keeps serving the prior selection. Review the staged digest before approving activation. The last job re-downloads and verifies the signed history and all assets, then requests activation of that exact revision. KV propagation is eventually consistent.
- Keep an independent archive of the signed snapshot and approved head after each release. Do not prune old assets while clients can reference them. [Workers Static Assets](https://developers.cloudflare.com/workers/static-assets/billing-and-limitations/) has a 25 MiB per-file limit and a 100,000-file limit on Paid. The packager stops at these limits. Monitor Workers CPU, requests, KV usage and Actions minutes and storage. Asset requests go directly to static hosting. The service needs no EAS Update subscription or R2 bucket.
- On failure before activation, inspect `/state`. A staged successor can be verified and activated by rerunning the failed activation job for the same reviewed run. To discard an unactivated deployment, restore the last verified complete snapshot under deployment approval. If metadata is missing, investigate and restore from the trusted archive. Never guess the head or repoint KV to an older release.
- For an active bad update, run **rollback**. Expo selects newer updates by time. A previous version is reissued with a new UUID and later timestamp, retaining its asset hashes. The embedded choice sends a signed `rollBackToEmbedded` directive with a fresh commit time. Check compatibility of stored data first. Setting `OTA_ENABLED=false` stops future workflow runs and does not recall installed code.

## Verification

Run `node --import tsx --test tests/ota.test.ts` for the configuration and [Expo Updates v1](https://docs.expo.dev/technical-specs/expo-updates-1/) tests. The Worker accepts the signed SDK 58 request format, checks the active edition and serves only an exact runtime match. A stable hash of the runtime and installation UUID selects the rollout group. Other installations keep the control release or receive no update. The Worker stores no installation IDs.

### Device acceptance before rollout

Keep a release build of each channel on each platform. Test the actual production runtime and signing certificate on internal devices before public distribution. Beta success alone cannot verify a production binary. Use a new runtime with no public installs and explicit authorization for any live test. Record the build number, channel, runtime, update IDs, content digest and timestamps for each step. Never include secrets or personal data.

1. Launch a fresh install offline. **Settings → About** should show the built-in bundle. Test interrupted downloads, incorrect signatures, runtime mismatches and corrupt assets on isolated infrastructure with a test identity.
2. Use a harmless copy-only fix for the first payload, for example clarifying “Phone updates” to “Update channel” in About. Publish to beta. Start online, allow the download, quit fully and relaunch. Confirm the new wording and the new running ID. Reopen offline to verify it is cached. Promote the exact same content to the matching internal production build and repeat these checks.
3. Before testing a previous-release rollback, install and **launch** a second compatible payload. Verify its changed label and running UUID. Request rollback to the first UUID. Allow KV propagation, including any cached lookups. Check that `/state` converges and the device receives a newly signed, later manifest. After another cold launch verify the first wording, a fresh running UUID and the original content digest. Verify another offline launch. A server pointer change alone is insufficient evidence.
4. From a confirmed downloaded update, repeat with the signed embedded rollback. After propagation, download and relaunch, verify the original wording and built-in status, then verify a newer signed update can still install. Check that pairing and stored data survive both paths.

The native SDK checks on launch with zero network wait, keeps an embedded bundle and applies downloaded updates on a later launch. There is no polling or forced restart.

The signed publisher prepares the immutable candidate and runs three parallel mobile test shards against the same workflow commit. Signing requires the prepared artifact and every shard to succeed for a new publish. Operations that reuse already signed content (promote, expand, rollback) do not run a redundant JS test suite; the existing history, native compatibility, signing, deployment and activation gates still apply.
