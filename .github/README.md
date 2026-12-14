# Pull request checks

The **Tests** workflow checks the affected packages on GitHub's merge commit. The first parent is the base branch for that run. Renames count as changes to both paths.

- A desktop change runs the build, UI gates, profile integrations, Linux display and root checks alongside the Node tests. The phone runs its TypeScript check once. Both packages use three native Node test shards. File isolation stays on.
- Shared renderer changes run both apps. The phone suite collects six shared suites in `mobile/tests/desktop-shared.test.ts` for local and phone-only runs. When both apps run, desktop already covers these files. Keep phone-specific cases outside that import list.
- Mac-related pull requests run the native and terminal tests on macOS. Changes to the service also exercise launchd. Packaging and update changes exercise a signed upgrade and rollback.
- Relay, Docker, display and runtime checks follow their source paths. The relay uses separate local servers for the idle-room tests and the rest of the protocol so they can wait on real deadlines in parallel. Docs-only changes skip package jobs. The release workflow is separate.

Run the complete suite locally with `npm test` in the relevant package. To repeat one partition, copy the command and shard number from the job. The compile cache lives only for that job.

Change path rules in [ci-plan.mjs](scripts/ci-plan.mjs) and run `node --test .github/scripts/ci-plan.test.mjs`. Use **Actions → Tests → Run workflow** to check both apps and the relay. Checking **full** includes the complete macOS suite and every integration, as does the nightly run.
