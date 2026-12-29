# Release

## Workstation fork

The `workstation` branch in `alexhopeoconnor/paseo` is maintained against selected
upstream tags. Its release metadata is `fork-release.json`. Preserve upstream tags,
licenses and notices; retire fork patches when upstream provides the same behavior.
Fork packages use `UPSTREAM-workstation.N` runtime versions and signed
`workstation-vUPSTREAM-N` tags. The desktop web export normalizes the suffix only
for Expo native metadata; mobile releases retain the upstream version rules.
The upstream npm/store/publishing procedures below are not the fork release path.
The fork publishes source and signed tags. Build and retain Debian packages, builder
archives and plugin bundles locally; do not upload them as GitHub release assets.
Every hosted workflow in this fork is manual-dispatch-only; no push, pull request,
merge_group or release event starts one. This includes the inherited experimental
Ghostty VT workflow; GPUI remains experimental and is not part of the Linux
Electron/DEB package path. Routine validation runs locally in the
pinned Docker builder, with recorded checks for the exact source and locally
accepted package bytes. Inherited publishing/deployment jobs remain restricted to
the upstream repository. For a rare, explicitly requested hosted check, dispatch
that workflow directly; Windows/macOS coverage is not part of routine local
deployment. Manual affected CI requires an earlier tested base:
`gh workflow run ci.yml
--repo alexhopeoconnor/paseo --ref workstation -f scope=affected -f base=COMMIT_OR_REF`.
For upstream integration, use `-f scope=full-linux`; select `-f scope=compatibility`
when Windows and macOS coverage is needed. Those modes require no base and run
every Linux contract. CI workflow/contract-only edits run the existing workflow contracts and quality
checks; product, workspace, and routing changes retain their relevant coverage.
The publication check runs independently of those filters on every CI invocation.
It inspects the tracked snapshot and complete fetched history before dependency
installation in that job.

The upstream release flow below describes upstream publication mechanics. In this
fork, where that flow says a push triggers CI, Desktop Packages, Docker or a
release workflow, dispatch the required workflow explicitly at the same commit.
EAS tag builds remain a separate GitHub App path.

### Upstream integration and source identity

Prepare upstream integrations in ordinary isolated clones. Compare published
baseline A with selected upstream U and reconcile the final tree against
[the preservation ledger](upstream-maintenance.md), including unpublished fixes.
Retire a patch only after verifying equivalent behavior; ancestry alone is not
evidence. Review tree differences, since preserved merge history can make commit
ranges broader.

Record published baseline A, selected upstream U, and reviewed preparation tip
T. Keep A as a retained published ancestor and keep the signed preparation
commits. Build the integrated candidate from U plus the reviewed net fork delta,
including T's tooling changes; compare endpoint trees and patch equivalence.
Final signed merge M may have parents T and U. Verify A and U ancestry, the
reviewed final tree, signature and clean checkout:

```bash
git log -1 --show-signature
git show -s --format='%H%n%P%n%T' FULL_M_SHA
git merge-base --is-ancestor FULL_A_SHA FULL_M_SHA
git merge-base --is-ancestor FULL_U_SHA FULL_M_SHA
git status --porcelain=v1 --untracked-files=all
```

Do not reconstruct history solely to force A to be M's immediate first parent.
Package M itself; never relabel earlier artifact bytes.

Reuse passing checks whose relevant source/dependency/tool inputs are unchanged, recording their
original identities. Run affected checks for corrections and the required final artifact acceptance;
select broad Linux/cross-platform coverage when the change requires it. Package M itself: an earlier
package cannot be relabeled even if the source trees match. Include the installed-package check in
[the testing guide](testing.md#packaged-desktop-smoke), not just the unpacked smoke.

Recheck the original local branch and published tip for drift before an authorized fast-forward to
M. Preserve history; do not reset or force-push. Sign and verify an authorized release tag at M.
Publication remains a separate authorization from local preparation and signing.

Accept immutable target plugin and companion payloads against M's exact package
hash. Keep source revision, acceptance-runner revision, payload identity and
installed identity distinct. Target plugins may require the new host; there is no
requirement to install them on the old host first. Preserve the complete old
compatible set and its acceptance evidence separately. Determine the upgrade order
using the installation's existing deployment tooling and the tested compatibility
of each component. Any deployment-tooling changes require separate review and
authorization. Live cutover requires its own authorization.

### Local builder setup

Use a Linux amd64 host with Docker, Git, Bash, Python 3, `jq`, `flock`, and Debian
package tools. Configure Git commit signing before preparing package inputs.
All local JavaScript tooling runs in Docker, including tests and formatting.
Install the fast host-side staged content check once per clone:

```bash
bash scripts/install-publication-hook.sh
```

The installer preserves an existing hook and tells you how to add the check to it.
It does not run npm, typechecking or the full test suite on commit. The inherited
Lefthook configuration is separate; installing dependencies in disposable Docker
staging does not install hooks into this source checkout.

The Dockerfile has separate package and check targets. `builderImage` identifies the
retained package environment. `checkBuilderImage` identifies the richer local test
environment, which adds Playwright's Linux Firefox/WebKit prerequisites, current Git and
GitHub CLI required by the server fixtures, and the exact provider CLIs selected by
the local browser and CLI checks. Native OpenCode v2 lifecycle fixtures select
the separate `opencode-v2` executable; the default `opencode` remains the legacy
fixture. Both versions are pinned in the check-target recipe. A check-image update changes test evidence and
dependency caches; it does not change package inputs or require a new package version.

From the repository root, build and inspect each target deliberately:

```bash
docker build --target package -t paseo-fork-builder:recipe-1 build/fork-linux
docker image inspect --format '{{.Id}}' paseo-fork-builder:recipe-1

docker build --target checks -t paseo-fork-checks:recipe-1 build/fork-linux
docker image inspect --format '{{.Id}}' paseo-fork-checks:recipe-1
```

Put the package ID in `builderImage` and the check ID in `checkBuilderImage` in
`fork-release.json`. Select an unused local `runtimeVersion` in
`UPSTREAM-workstation.N` form when package inputs change; do not label newly built
bytes as an existing accepted package. These are local build inputs and do not need
to be pushed to GitHub to build.

The Dockerfile pins Ubuntu by digest, verifies the Node distribution checksum and
uses exact provider CLI versions. Playwright browser binaries come from the checked
out lockfile and remain in the mounted browser cache rather than the image. Each
completed image is pinned by content ID; retaining/exporting it preserves the exact
resolved apt and npm dependency set. Rebuilding can produce a different image and
needs a new reviewed pin. This is a repeatable recipe, not a claim of byte-identical
builds. Retain the accepted package image and its current check image locally. To
preserve them independently of Docker's image store:

```bash
docker save paseo-fork-builder:recipe-1 | gzip > /absolute/private/path/paseo-fork-builder.tar.gz
docker save paseo-fork-checks:recipe-1 | gzip > /absolute/private/path/paseo-fork-checks.tar.gz
```

After loading either archive, verify its content ID against the matching field in
`fork-release.json`.

When the locked Playwright version changes, update the check target's declared
prerequisites and build a new `checkBuilderImage`; the check contract rejects a
stale declared version. The v0.18.2 check image also includes Ruby, Minitest and
Psych for the iOS EAS and Fastlane workflow contract. Its pinned content ID
covers those dependencies. The package target uses its own image pin.

```bash
# Host commands; Node and npm execute only inside Docker.
bash scripts/fork-build.sh check --base FULL_TESTED_BASE_COMMIT
# Run the focused tests appropriate to any source changes as well.
git add fork-release.json
bash scripts/check-publication.sh staged
git commit -S -m "Pin local workstation build inputs"
git log -1 --show-signature
bash scripts/fork-build.sh package --ref "$(git rev-parse HEAD)"
```

Review the staged diff before committing. Package mode requires the exact signed
commit to be checked out and a clean working tree. Its reported output directory
contains the accepted `.deb`, `provenance.json` and inspection/smoke evidence.
`package` and `baseline` accept the same `--cpus`, `--memory` and `--workers`
overrides as `check`, after `--ref`; the defaults remain 8 CPUs, 32 GiB and four
workers.
Verify the Debian file against the SHA-256 in provenance before installation and
retain those exact bytes for deployment or rollback.

Acceptance invocations name the exact package/hash/runtime, plugin payload,
runner revision, expected host contract and result files. Follow
[release acceptance invocation](testing.md#release-acceptance-invocation), including
`--expect-fork-composer-checkpoint` for fork Codium and
`OVERVIEW_EXPECT_CHAT_PREVIEW_SETTINGS=required` for Overview. A generic smoke
pass or an absent plugin result is not release acceptance.

`check` stages current source into `~/.cache/paseo-builds/work/check`, isolated
from the working checkout. Preview relevant checks from a completed base before
running them:

```bash
bash scripts/fork-build.sh check --base FULL_BASE_COMMIT --plan
bash scripts/fork-build.sh check --base FULL_BASE_COMMIT
bash scripts/fork-build.sh check --all-linux
```

The normal resource limits are 8 CPUs, 32 GiB and four workers. `check`,
`package` and `baseline` accept the same `--cpus`, `--memory` and `--workers`
overrides; pass resource options alongside `--ref` for the last two. Node's heap
stays below the container memory limit. The wrapper records the staged source snapshot,
dependency identity, check image, environment, selected definition, per-stage
state and duration. It persists atomic progress before and after each stage, so
an interrupted run leaves completed receipts plus running or not-run stages that
remain incomplete. A retry reuses a passed block only when source, dependencies,
image, resources, command, environment and freshly verified prerequisite outputs
still match; required tools are checked before reuse. A successful dependency
install records a fresh generation, so the same input key after another `npm ci`
does not reuse old receipts. Report-backed stages retain a preserved JSON receipt
and reject stale, missing or tampered reports. Preparation stages rerun,
a missing declared output means rerun, and a failed preparation blocks its
consumers without preventing unrelated checks. Chained or custom aggregate tests
have no single owning report: they remain uncached and require command-log review
until their runners provide receipts. Custom commands always execute
because they can change files. It keeps website checks separate from ordinary
application/plugin checks, and changes to non-install scripts do not invalidate
`npm ci`. `-- COMMAND ARGUMENTS` remains available for an explicit one-off
command. Linux Docker checks do not establish Windows/macOS compatibility,
workstation GPU behavior or physical-phone acceptance.

`--all-linux` includes Linux unit, integration, browser, desktop and CLI commands,
without hosted browser shards. It uses `checkBuilderImage`; its exact provider CLI
versions and WebKit libraries are part of that content-pinned image. Browser
binaries are installed once from the staged source's lockfile into the mounted
cache. Missing required tools are recorded as `unavailable`, produce aggregate
`incomplete` (exit 2), and cannot be reused as passing evidence. Browser dependency
failures fail the run. Inspect `--all-linux --plan` before running it. Live
provider/relay credentials, devices and registry audits are explicitly outside this
cached selection.

A changed app unit test selects the `unit` Vitest project; a changed browser spec
selects that spec plus app dependencies, server build and browser binaries. Shared
helpers, configuration, lockfiles, protocol/persistence/provider and plugin API
changes broaden back to the package suites. Real-provider and performance specs
use their dedicated `test:e2e:real`, `test:e2e:diff-performance`,
`test:e2e:agent-update-cost` or `test:e2e:relay-deployment` entrypoint, never a
default project that skips them. The upstream streaming-smoothness e2e spec was
removed in v0.23.0; its coverage lives in `text-reveal.test.ts`, the stream-tick
benchmark, the live-turn mounted-row browser tests and the agent-stream-ui burst
auto-scroll spec. A zero-match or skipped run is not evidence.

Inspect fixture behavior before running a broad selection. Workspace and editor
fixtures can create Git worktrees inside disposable test directories; obtain any
required worktree exception before executing those fixtures. Unavailable or
unauthorized required coverage is incomplete, not passed.

Firefox is an explicit additional browser run. Install its lockfile-selected
binary in the pinned check environment, then run the relevant archive, submission,
selection and preview specs with `E2E_BROWSER=firefox`. Chromium/WebKit coverage
does not substitute for Firefox. Preserve browser-origin draft/recovery storage
separately from daemon backups during installed acceptance.

`package` requires a clean checkout of the full signed source commit. It uses that commit's
builder pin, stamps all workspace versions and the lock consistently in disposable
source, runs `npm ci`, builds only the amd64 Debian package, and requires upstream's
packaged smoke harness. It exports an unaccepted candidate, inspects its Debian
control/payload and ASAR content, and writes accepted `provenance.json` only after
publication checks succeed and the exported package hash still matches. A failed
inspection leaves `candidate.json` and diagnostic evidence without consuming the
release version. Source checkout and container builds use public runtime
file modes within private staging parents. Linux smoke rejects files that only the
build owner can read or execute, before packaging changes ownership to root.
Successful package staging is removed. Failed staging is
retained for diagnosis and must be removed by its exact reported path after review.
Review any other surviving task staging when closing a build task, keep the
diagnostics that explain the failure in the build's existing artifact and log
directories, and remove superseded preparation after accounting for its current
consumers. Preserve the reusable `work/check` stage and dependency caches.
A historical record path alone does not establish a current need.
The one-time unchanged packaging baseline uses `baseline --ref
8938fde3c713143f12eacbdd60c11fdfc0be0fb1` with the current builder recipe.

Packages, smoke evidence and provenance are written under
`~/.local/state/paseo-builds/artifacts/<build-id>`; logs are under the sibling
`logs` directory, and download caches stay in `~/.cache/paseo-builds/cache`.
The wrapper keeps at most twenty check logs. Package and baseline logs follow the
retained release evidence and are removed only during deliberate release cleanup.
Retain accepted/current/previous artifacts and referenced recovery evidence.
Remove superseded check output and old unreferenced logs during release cleanup;
do not prune unrelated Docker resources. Outside the reusable check cache, keep
an expanded stage only for a current consumer or reproduction need, with its
purpose, owner and release condition recorded beside it. Containers run
unprivileged with only dedicated source/cache/output mounts and their own writable home.

Use a unique `runtimeVersion` for each accepted local package. The wrapper refuses to
rebuild a version that already has an accepted package; reuse its recorded bytes.
Sign and verify source
commits, build the exact revision, review Debian metadata and maintainer scripts,
and retain the resulting bytes and provenance without rebuilding under the same
version. Workstation release/plugin locks bind the package checksum and source.
The desktop updater is disabled and has no upstream publication destination;
apt/dpkg and the workstation operation own updates and rollback. The package keeps
the existing `resources/app-dist` bundle and native CLI layout. Browser and live
service acceptance remain required after isolated smoke checks.

Before committing, run `bash scripts/check-publication.sh staged`; the same check
is registered in Lefthook. It runs the digest-pinned scanner in an isolated container.
The scanner's CPU cap is `min(4, Docker's reported NCPU)`. Set
`PASEO_PUBLICATION_CPUS` to a strictly validated positive integer no greater than
that cap to lower it, for example `PASEO_PUBLICATION_CPUS=2`; invalid values and
values above the cap fail closed, and the default remains unchanged. This changes
only scanner resources, not its rules, exceptions or report validation.
Use `snapshot` for tracked source and `history --all --repository /absolute/mirror.git`
for every reachable historical blob. Reports redact values and distinguish scan errors
from reviewed findings. Generic scanner rules belong in `.gitleaks.toml`; reviewed findings require exact
path/hash/rule entries in `scripts/publication-exceptions.json`. An ASAR member entry can also pin the SHA-256 of a complete interior line. The inspector attributes an aggregate match to that member only at its verified byte location, on that single line, with the matched text present. Actual private
host identifiers belong in `~/.config/paseo/publication-policy.json` (or the
corresponding `XDG_CONFIG_HOME` directory), selected explicitly with `--policy` or
`PASEO_PUBLICATION_POLICY` when needed. Keep policies and reports outside Git. Do not bypass a
finding by broadly excluding dependencies, generated JavaScript or historical files.
The archive inspector fails on unsupported content or exceeded limits. The existing
after-pack hook removes optional native files after creating ASAR headers; the
exact reviewed Linux amd64 exceptions are bound to that hook's source hash in
`scripts/publication-pruned-files.json`. Unknown missing entries fail inspection.
Accepted provenance binds the package and the exact scanner configuration and
inspection implementation, so a stale report cannot approve different inputs.

Source publication means pushing reviewed signed commits and, when appropriate, signed
tags. It does not upload packages, builder images or plugin bundles. Keep packages,
provenance, smoke evidence, local policies and deployment records outside Git. The existing
`check-publication.sh release` four-file inspection mode remains available for deliberately
preparing a local transfer bundle; it is not an instruction to create a GitHub release.

Require successful recorded validation for the exact package source in the pinned Docker
environment. Hosted checks can supplement these results only when explicitly dispatched; do not
represent local results as a green hosted run. Documentation-only branch updates do not
change an existing signed tag or accepted package; their provenance continues to identify
the packaged source. Preserve historical tags when retiring download assets. Changing
repository visibility also exposes retained histories and Actions content: inventory and
review those separately before a private-to-public change. Verify public source access
with an unauthenticated clone.

Plugin compatibility binds distribution, runtime version, source commit and package hash.
Build immutable plugin artifacts from their signed revisions and test each exact host in
their compatibility list. A declaration alone is not acceptance. These exact-host records
are local deployment policy, not a shared registry or a requirement to publish plugin
artifacts. Machine settings and live locks remain private. Both workstation plugins are
currently supported against this fork; broad SDK version ranges do not establish stock
upstream compatibility.
Overview's packaged runner requires an explicit version/hash/feature expectation so a
neutral release cannot silently skip configurable-chat-preview checks. Provisional source
checks must be repeated with the final artifact. The plugin builder can archive a local
checkout at the exact signed lock commit, so accepted artifacts never depend on dirty
or untracked source and a reviewed plugin commit need not be pushed merely to build it.

### External recovery archives

Document external recovery material by its full path, release/date, purpose and
replay requirements. Do not create workspace or repository symlinks into DevShare.
Use explicit archive paths for historical replay, and keep current build inputs
bound to their own source and artifact receipts.

The historical `0.17.6-workstation.2` archive is at
`<DevShare root>/paseo/recovery/2026-11-27-v0.17.6-workstation.2/`.
Resolve the DevShare root from the maintainer's local deployment/recovery manifest;
keep machine-specific absolute paths in that private manifest, outside source.
Its `verification/` and `handoffs/` directories retain old acceptance, recovery
inputs and maintenance context. They are not inputs to current package builds.
The project-root compatibility symlinks were removed on 13 December 2026;
the archive's README and relocation receipt preserve the earlier layout.
Retain the archive until its recovery consumers have been reviewed.

### v0.21.1 workstation draft migration

The first candidate startup imports supported drafts into `paseo-drafts-owned`.
Keep the legacy `paseo-drafts` key, the new key, the recovery database and the
attachment store together in each origin backup. A legacy window can continue
editing its own copy after the import. Compare both copies before restoring
post-upgrade work. The older reader needs a compatible recovery database. Rehearse
the import and verify attempt IDs, queued work and attachment availability from a
copy before switching any host back.

### v0.19 state transition

The workstation v0.19 daemon owns timelines and queued messages in `paseo.db`.
A pre-v0.19 package cannot read that state. The fork also marks its queue uncertainty
migration as a reader break, so stock v0.19 cannot silently release fenced messages.
The app writes draft envelope v9 and recovery schema v3; older readers preserve
unsupported bytes but cannot use them. Preserving bytes is not functional downgrade
compatibility.

Before cutover, retain exact old/new packages and compatible plugins, a verified
stopped-state daemon backup, app-origin draft/recovery storage and attachment blobs.
Exercise first startup and acceptance before admitting ordinary work. Preserve the
entire attempted newer state on failure. After new work has occurred, an inverse
must classify queued/uncertain submissions and provider switches and preserve new
history; do not overwrite it with a pre-upgrade backup or automatically resend work.
A package-only downgrade is insufficient. See [the data model](data-model.md) and
[the lifecycle contract](agent-lifecycle.md) for the durable state boundaries.

Publication does not change a running workstation. Service maintenance, companion updates,
application backups and package cutover belong to that installation's separate procedure.
The public [setup guide](../README.md#workstation-fork) must work without those private tools.

For upstream maintenance, merge a selected stable tag on an integration branch,
review the fork contracts and package/storage changes, run affected container tests
and deliberately selected broader checks, then sign the merge and build a newly versioned package. Production follows
the signed workstation lock, never a floating branch or an unattended pull.

Use the [upstream maintenance ledger](upstream-maintenance.md) to identify
backports and fork contracts that the selected release can replace.

## Upstream release procedure

The following procedure describes releases from getpaseo/paseo. Fork builds and publication follow the workstation section above.

All workspaces share one version and release together. Normal PRs merge into `main` at any time; each release builds in a short-lived release workspace.

## Two steps and safety boundaries

1. **Preparation** (reversible, on `release/vX.Y.Z` or `release/vX.Y.Z-beta.N`): resolve base and inventory, classify patch or minor, draft and approve changelogs, run the stable sanity check, run `npm run release:prep:<mode>`, push the release branch, open the unmerged reconcile PR, wait for `CI` and `Desktop Packages` on the release branch (never `main` CI), and complete [pre-release dependency checks](#pre-release-dependency-checks).
2. **Ship** (after explicit user approval): run `npm run release:push` to tag and push, merge the green reconcile PR after verifying it against the tag, and create the release heartbeat to track every gate to completion.

Rules for both steps:

- Last-minute changes always need approval.
- Never bundle code changes into changelog or release commits.
- Never move or force-push a `v*` tag, and never bump the version to retry a failed build.
- Never select a major version autonomously.

npm dist-tags are independent pointers:

- Stable publishes to `latest`.
- Nightly publishes to `nightly`.
- `beta` stays at the last beta it pointed to. `NPM Release` skips beta tags, `--beta` is retired in `scripts/publish-release-packages.mjs`, and stable releases do not move `beta`. `public-docs/installation.md` documents the Stable and Nightly release tracks.

## Release base and source

| Release                                                  | Base                                                     | Changes on top               |
| -------------------------------------------------------- | -------------------------------------------------------- | ---------------------------- |
| Starting release: first beta of a line, or direct stable | `origin/main`, captured once                             | None                         |
| Follow-up beta                                           | Selected published beta tag, normally the series' latest | Approved commits from `main` |
| Promotion                                                | The beta tag being promoted                              | None by default              |
| Stable hotfix                                            | The latest appropriate stable tag                        | Approved commits from `main` |

1. Fetch `origin` with tags, create a Paseo worktree on `release/vX.Y.Z` (or `release/vX.Y.Z-beta.N`), and cherry-pick approved commits in `main` order with `git cherry-pick -x`.
2. When starting from an older tag, verify `.github/workflows/npm-release.yml` exists (`git cat-file -e HEAD:.github/workflows/npm-release.yml`); cherry-pick release tooling from `main` if missing.
3. Commit approved `CHANGELOG.md`, `CHANGELOG.zh-CN.md`, and any requested ACP catalog update (`npm run acp:version-drift:update`), run `format`/`lint`/`typecheck`, then run `npm run release:prep:<mode>` (updates `package-lock.json` and `nix/npm-deps.hash` check runs in `CI`).
4. Push `release/*` before tagging so `npm run release:push` does not trigger a second branch CI run.
5. Right after pushing `release/*`, branch `reconcile/vX.Y.Z` (or `-beta.N`) from current `origin/main` (not from `release/*`, because `scripts/reconcile-release.mjs` edits the current checkout) and open the unmerged reconcile PR using `npm run release:reconcile -- --ref origin/release/...`. At Ship, re-run with `--tag vX.Y.Z` after `release:push`; if `git status` is clean, merge in parallel with `NPM Release` and tag builds.

**Hotfix version collision:** If a stable hotfix takes the version a patch beta line would promote to (for example `0.13.3` ships while `0.13.3-beta.2` soaks), continue the beta line on `0.13.4-beta.1` from the tested beta tag. Run `npm run release:check`, bump with `npm version 0.13.4-beta.1 --include-workspace-root --no-git-tag-version`, commit `chore(release): cut 0.13.4-beta.1`, push for CI, and ship with `npm run release:push`.

## Nightly

`.github/workflows/nightly.yml` builds `main` at 22:00 UTC (05:00 ICT) and publishes desktop, npm (`nightly` dist-tag), Android APK, GPUI experimental, and iOS TestFlight.

- **Off until enabled:** The workflow runs only when repo variable `NIGHTLY_PUBLISH` is `true`. Use `dry_run` to plan without building.
- **Unchanged days:** Skips publishing when the newest Nightly already matches `main`'s commit. If `pendingPlatforms.ios` is set, a quiet-day run still calls App Store Connect (`check_only=true`) to backfill approved builds.
- **Tag isolation:** Version is next Stable patch plus `-nightly.YYYYMMDD.N`. Every `v*` release workflow excludes `!v*-nightly.*`, so Nightly tags never start production workflows.
- **Atomic Electron promotion:** Draft promotes to a published prerelease only when macOS, Windows, and Linux and their `nightly*.yml` manifests are all present. Failures in GPUI, Android, iOS, or npm never block Electron publication.
- **Android Nightly:** Uses `nightly-apk` (`sh.paseo.nightly`, secret `GOOGLE_SERVICES_FILE_NIGHTLY`), side-by-side with Stable `sh.paseo`.
- **iOS Nightly:** `packages/app/.eas/workflows/nightly-ios.yml` uses `nightly-ios` (`sh.paseo`), pinned marketing version `0.999.0` (reserved minor `999`, blocked from App Store review), and build `YYYYMMDDNN`, distributing to `Paseo Beta`.
  - If a retry targets a build already uploaded as `PROCESSING` or `VALID`, `distribute_existing_nightly_build` distributes it instead of rebuilding (`ITMS-90189`). Commits predating that helper still run the old preflight.
  - Builds queued for Beta App Review sit under `pendingPlatforms.ios` and count as zero exposure until approved.
  - If a `0.999.0` build sticks in `WAITING_FOR_REVIEW`, dispatch `nightly-ios.yml` with `replace_pending_review=true`.
- **Retry and provenance:** Dispatch with `retry_version` to finish missing platforms (reuses artifacts for 7 days; otherwise rebuilds while `main` stays on that commit). Each build fails if its commit does not match the Nightly commit.
- **Linux AppImage and pruning:** Linux keeps the unversioned `Paseo-x86_64.AppImage` so `electron-updater` preserves shortcuts and symlinks. `scripts/nightly-publish.mjs` prunes Nightly releases beyond the newest **5** to leave at least 5 of the 10 slots in GitHub's `releases.atom` feed open.
- **GPUI Native (experimental):** `gpui-macos` and `gpui-linux` upload into the same `v<version>` prerelease; failures never block Electron.

For the morning Stable decision, inspect `nightly.json` on the newest published Nightly for `platforms.<platform>.availableAt` (treat ~2-3 days on affected platforms as useful evidence; `pendingPlatforms.ios` counts as zero).

## Beta flow

Use the Beta flow only when you need a manual prerelease desktop or Android APK build before promoting to Stable. Early iOS builds ship through [Nightly](#nightly); manual `Release iOS Beta` is retired.

```bash
# 1. Preparation on release/vX.Y.Z-beta.N:
npm run release:prep:beta:patch  # or :minor, or :next

# 2. Push branch and open unmerged reconcile/vX.Y.Z-beta.N PR; wait for CI + Desktop Packages.
git push -u origin HEAD

# 3. After go-ahead:
npm run release:push

# Promote after soak (default 24h; no changes from main) on release/vX.Y.Z:
npm run release:prep:promote
git push -u origin HEAD
# Wait for CI + Desktop Packages, then:
npm run release:push
```

- Beta tags are published GitHub prereleases like `v0.1.41-beta.1`
- Betas publish no npm packages. `NPM Release` skips beta tags.
- The user-facing Stable and Nightly instructions, including the public TestFlight join link for the `Paseo Beta` group, live in `public-docs/installation.md` and its `zh-CN` pair. Update them when a release track is added or removed.
- Betas publish desktop assets and APKs for testing without submitting mobile builds to production stores. Manual `Release iOS Beta` (`release-ios-beta.yml`) is retired, so beta tags no longer launch EAS iOS builds.
- `release:prep:promote` + `release:ship` creates a fresh stable tag like `v0.1.41`; the final release never reuses the beta tag
- Desktop assets now come from the Electron package at `packages/desktop`
- Require the Linux artifact CI checks with both restricted and usable user namespaces to pass before publication; see [packaged desktop smoke](testing.md#packaged-desktop-smoke). Keep the installed-package and AppImage checks together.
- Betas still publish desktop assets with `beta*.yml` manifests. Desktop builds from before Nightly that are set to Beta read them. Without those manifests a beta prerelease would make those installs fail their update check. Current desktop builds read a stored Beta preference as Stable.
- **A beta series has one changelog entry.** Each beta folds into it and renames its heading to the new `## X.Y.Z-beta.N`, which `Release Notes Sync` mirrors into that prerelease body. Promotion renames it to the stable heading. See the Changelog policy section.

## Staged rollout and incidents

Stable desktop updates decide locally from `releaseDate` and `rolloutHours` in the manifests:

| Stage          | Rule                                                                                                  |
| -------------- | ----------------------------------------------------------------------------------------------------- |
| Canary         | First 8 hours (or half of `rolloutHours` if under 16): 5% admitted.                                   |
| Ramp           | From canary end to `rolloutHours` (18 default on tag push): linear 5% to 100%.                        |
| Check interval | At most once every 6 hours.                                                                           |
| Cooldown       | 24 hours after an update, skip paced releases.                                                        |
| Staged update  | Keep a downloaded update and skip a following paced patch release. Minor/major releases end the hold. |

- **Emergency flip (`rollout_hours=0`):** Wait for `finalize-rollout` to publish first (a draft has no tag, so early dispatch fails with `release not found`), then run:
  ```bash
  gh workflow run desktop-rollout.yml -f tag=vX.Y.Z -f rollout_hours=0
  ```
- **Slow down in place:** `gh workflow run desktop-rollout.yml -f tag=vX.Y.Z -f rollout_hours=72` preserves `releaseDate` (does not halt canary).
- **Halt a bad release:** Mark the last good release as latest (`gh release edit vX.Y.Z --latest`). Never rely on downgrades (`allowDowngrade` is `false`).
- **Fix a bad release:** Halt, ship the next patch, confirm `releases/latest` points to the fix, and **immediately flip the fix to `rollout_hours=0`**. Leaving a fix paced leaves affected installs stuck in their 24-hour cooldown or holding the bad staged update.
- **macOS system floor:** Keep `packages/desktop/electron-builder.yml` (`LSMinimumSystemVersion`, macOS marketing version `13`) and `scripts/merge-mac-manifest.mjs` (`minimumSystemVersion`, Darwin kernel version `22`) aligned. Do not copy the macOS version into the update manifest.

## Mobile builds (EAS)

Stable tags trigger `Release Mobile` (`packages/app/.eas/workflows/release-mobile.yml`) via the EAS GitHub app; there is no mobile-release workflow in `.github/workflows`. Check progress from `packages/app/` with `npx eas workflow:runs --json` and `npx eas workflow:logs <job-id> --all-steps --non-interactive`.

- **Green `submit_ios_for_review` trap:** When an earlier version is already in Apple's queue, `submit_review` leaves it untouched, logs `IOS_REVIEW_SKIPPED`, and exits `0`. Always read the log on green runs and report both versions to the maintainer.
- **Review recovery:** Use `npx eas workflow:run ios-review-status.yml`, `resubmit-ios-review.yml` (pass `replace_in_review=true` to replace an urgent hotfix), or `cancel-ios-review.yml -F expected_version=X.Y.Z`.

### Store screenshots

Committed exports live under `assets/store-screenshots/output/` (see [its README](../assets/store-screenshots/README.md)).

- **App Store:** On `appStoreVersions ... is not in valid state`, fastlane hides the reason. Read `meta.associatedErrors` via `POST /v1/reviewSubmissionItems` (commonly a new required age-rating question such as `socialMedia`).
- **Google Play:** Uses `GOOGLE_PLAY_JSON_KEY` in the EAS `production` environment (separate from Expo's `eas submit` key, requires **Manage store presence**). Fastlane stages only `en-US` because Play rejects F-Droid locales such as `ja` and fails the entire edit.
- **F-Droid:** Shares Google Play's images through symlinks rewritten by `render.mjs`.

## Fixing a failed release build

- **Docker-only retries:** Never push or force-push a `v*` tag (it rebuilds desktop, APK, and EAS). Dispatch `docker.yml` manually from a ref whose `package.json` matches `paseo_version`; see [docker/README.md](../docker/README.md#building-locally-and-publishing).
- **Non-Docker retries:** Force-move the target retry tag onto the fixed commit: `desktop-vX.Y.Z`, `desktop-macos-vX.Y.Z`, `desktop-linux-vX.Y.Z`, `desktop-windows-vX.Y.Z`, or `android-vX.Y.Z`.
- **NPM Release failures:** Fix the cause and rerun on the same tag. Do not move the `v*` tag; `scripts/publish-release-packages.mjs` skips already-visible versions.
- **Manual draft publish:** Editing `--draft=false` directly bypasses updater-manifest guarantees; use only when the release is intentionally unavailable to desktop updaters.

## Changelog contract and policy

- **Strict heading format:** `## X.Y.Z - YYYY-MM-DD` or `## X.Y.Z-beta.N - YYYY-MM-DD` (no `v`, no extra text). `Release Notes Sync` matches this line verbatim.
- **What's new parser contract:** `CHANGELOG.md` is a shipped product surface parsed by installed apps (`html: false`). Only `##` (release) and `###` (section) are fixed heading levels. Keep raw HTML out of entries; change structure rules in `scripts/test-support/changelog-structure.json` first.
- **Chinese translation:** `CHANGELOG.zh-CN.md` must match the English heading verbatim (version and date) or the website shows English. Follow [i18n.md#chinese-style](i18n.md#chinese-style). CI fails on missing current translations.
- **Source and attribution:** Read every PR description and linked issue in the release range (never commit subjects alone). Credit commit authors via `gh pr view N --json commits --jq '[.commits[].authors[].login] | unique | .[]'`, not the PR opener. Skip `@boudra`.
- **Highlights and bullets:** Order sections `Breaking`, `Security`, `Added`, `Improved`, `Changed`, `Plugins`, `Fixed`. Rank highlights across four groups: (1) new capabilities, (2) everyday improvements, (3) audience-specific changes, (4) small conveniences and rare fixes. Section bullets stay one line, one change, no trailing periods, no setup instructions or hedges.
- **Scope:** Every entry (beta, promotion, direct stable) covers `previous stable -> release source`.

## Pre-release dependency checks

Run on Linux x64 against the release commit before shipping beta or stable:

1. Review version, URL, and integrity changes in `git diff <previous-release-tag> HEAD -- package-lock.json`.
2. Run `npm ci` and `npm audit signatures`. See [Dependency signature audit](development.md#dependency-signature-audit) for `EMISSINGSIGNATUREKEY` cache failures.

## Pre-release sanity check

For **stable** releases only, inspect `git diff <latest-release-tag>..<release-source-sha>` for breaking wire-contract changes, old-app-to-new-daemon compatibility, and regressions. Surface findings to the user before shipping.

## Completion checklist

Create a release heartbeat via `create_heartbeat` immediately after `npm run release:push` and delete it (plus `origin/release/...`) only after every applicable item passes.

### Beta release

- [ ] Base and approved inventory match [Release base and source](#release-base-and-source); patch/minor version approved
- [ ] Every PR and linked issue in the range read; single `## X.Y.Z-beta.N - YYYY-MM-DD` entry and `CHANGELOG.zh-CN.md` approved and committed
- [ ] `npm run release:prep:beta:patch` / `:minor` / `:next` committed on `release/vX.Y.Z-beta.N`; branch passed `CI` and `Desktop Packages`; unmerged reconcile PR opened; pre-release dependency checks passed
- [ ] After go-ahead, `npm run release:push` pushed `vX.Y.Z-beta.N`; reconcile PR checked against tag and merged; heartbeat created
- [ ] `Desktop Release`, `Android APK Release`, `Docker` (versioned beta tag only, `latest` unchanged), and `Release Notes Sync` are green
- [ ] GitHub prerelease is published with changelog body, macOS/Linux/Windows/APK assets, and `beta-mac.yml`, `beta-linux.yml`, `beta.yml`
- [ ] `origin/release/vX.Y.Z-beta.N` and release heartbeat deleted

### Stable release (or promotion)

- [ ] Pre-release sanity check completed and findings surfaced; patch/minor version and base/inventory approved (promotions ship soaked beta unchanged unless overridden)
- [ ] Every PR and linked issue in the range read; strict `## X.Y.Z - YYYY-MM-DD` entry and `CHANGELOG.zh-CN.md` committed; `format`, `lint`, and `typecheck` green on clean tree
- [ ] `npm run release:prep:patch` / `:minor` / `:promote` committed on `release/vX.Y.Z`; branch passed `CI` and `Desktop Packages`; unmerged reconcile PR opened; pre-release dependency checks passed
- [ ] After go-ahead, `npm run release:push` pushed `vX.Y.Z`; reconcile PR (with F-Droid changelogs) checked against tag and merged; heartbeat created
- [ ] All seven `@getpaseo/*` npm packages show `latest` at the new stable (`beta` stays untouched; npm Beta publication is retired)
- [ ] `Desktop Release`, `Android APK Release`, `Docker` (versioned and `latest`), `Release Notes Sync`, `Deploy App`, and `Deploy Website` are green
- [ ] GitHub Release is published with changelog body, macOS/Linux/Windows/APK assets, `latest-mac.yml` (with current `minimumSystemVersion`), `latest-linux.yml`, and `latest.yml`
- [ ] EAS `Release Mobile` is green (`build_ios`, `distribute_ios`, `submit_ios_for_review` checked for `IOS_REVIEW_SKIPPED`, `build_android`, `submit_android`, `upload_android_screenshots`)
- [ ] `origin/release/vX.Y.Z` and release heartbeat deleted
