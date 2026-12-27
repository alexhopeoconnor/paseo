# Workstation dependency checks

Paseo owns its direct dependency selections and lockfile. Most packages in that
lockfile are dependencies of those selections. The workstation fork inherits
upstream's tree and maintains a small set of reviewed overrides. An upstream
origin does not remove the need to assess what the fork ships.

An npm audit count describes the dependency tree, including development tools
and packages affected through their dependencies. It does not count independently
exploitable defects in the desktop application. Assess the resolved versions,
actual package contents, callers and advisory preconditions separately.

## Execution boundary

Use the digest-pinned workflow in [release.md](release.md#workstation-fork).
Source builds, npm installs, formatting, JavaScript checks and lockfile updates
run inside its containers. A developer does not need a separate host Node/npm
installation for those operations. The installed Electron package includes its
own JavaScript runtime and runs on the host; it is not containerized by the build
workflow. Provider CLIs have their own installation and runtime requirements.

Keep test/development servers private and exclude live homes, credentials and
Docker sockets from dependency-check containers. Containerization limits the
build environment; it does not establish that a vulnerable dependency is safe.

## Reviewed runtime versions

The current workstation policy records these exact selections in
`scripts/runtime-dependencies.json`:

| Package                  | Selected version | Scope               |
| ------------------------ | ---------------- | ------------------- |
| `@hono/node-server`      | `2.1.11`         | Every resolved copy |
| `@ai-sdk/provider-utils` | `3.0.28`         | Major 3             |
| `fast-copy`              | `4.3.4`          | Major 4             |
| `ip-address`             | `10.7.7`         | Every resolved copy |
| `qs`                     | `6.17.2`         | Major 6             |
| `semver`                 | `7.8.6`          | Major 7             |
| `semver`                 | `6.3.2`          | Major 6             |
| `semver`                 | `5.7.3`          | Major 5             |
| `dompurify`              | `3.5.1`          | Every resolved copy |
| `hono`                   | `4.13.24`        | Every resolved copy |

Several intended overrides in workstation.4 were not reflected in its lock or
DEB. The correction updates the resolutions, including nested copies and the
updater's narrow semver range. It keeps other dependency majors under their own
compatibility contracts. The policy is a reviewed-version guard, not a complete
vulnerability database, SBOM or bundled-code scanner.

`scripts/fork-build.sh` checks the lock before installation, the actual installed
manifests afterward, and the generated DEB before exporting a candidate. The DEB
check streams package manifests from the ASAR and resource directories. Every
matching copy must satisfy the policy. A package omitted from the DEB is allowed;
a missing desktop manifest or an unreadable archive fails the check. Bundled code
without its own manifest requires separate assessment.

Run individual checks from the repository root inside the pinned check image:

```bash
python3 scripts/check-runtime-dependencies.py
python3 scripts/check-runtime-dependencies.py --installed
python3 scripts/test-runtime-dependencies.py
node --test scripts/runtime-dependencies.test.mjs
python3 scripts/check-runtime-dependencies.py \
  --deb /inputs/candidate.deb --inventory-output /out/dependencies.json
```

The Python tests cover stale nested copies, install/lock disagreement and archive
reading. The Node tests exercise ordinary MCP HTTP adapters, rate-limit grouping,
pretty-log filtering, query parsing and the AI utility JSON API. They do not
reproduce vulnerabilities or replace installed-package acceptance.

When changing this policy, regenerate the lock with the pinned npm toolchain,
inspect all version/path changes, perform a clean install and update
`nix/npm-deps.hash` with the repository's pinned Nix dependency prefetcher. Run the
affected contracts and normal callers. Do not use a blanket `npm audit fix
--force` or hand-edit integrity values. Sign the intended source and assess a
new immutable package; an existing DEB does not change when source pins change.

## v0.22.4 reconciliation inputs

The candidate retains the reviewed override versions and upstream Hono 4.13.24.
Its protocol generator remains the exact upstream `v0.21.9-paseo.1` source.
Resolve from the two pinned lockfiles, preserve package integrity metadata, and
verify the resulting graph with a clean `npm ci`. Root/app i18next resolves to
26.3.4. The website retains its own exact React 19.2.6 selection; the native app
uses 19.2.3. Keep those consumers separate.

Apply `scripts/postinstall-patches.mjs` in the private dependency installation
before checks. In particular, the LegendList and Unistyles patches supply APIs
and types consumed by the released app. Record the lock and patch hashes in the
verification receipt; do not mutate a dependency directory while another check
uses it. Regenerated Mermaid source must include DOMPurify 3.5.1; packaged bytes
still require their own check. The Nix release path is blocked while its hash is
marked unverified. These checks do not refresh the historical audit below.

## Remaining assessment limits

The 18 December 2026 corrected lock still reports 107 npm findings: 5 low,
73 moderate, 25 high and 4 critical. This is a dated registry result. The four
critical tree entries involve `concurrently`, `shell-quote`, `tar` and `vite`.
Build/development callers are present. The workstation.4 DEB contains a
development helper importing `concurrently`, although no corresponding package
manifest was found and installed startup was not shown invoking that helper.
Absent manifests or literal matches do not prove bundled code is absent.

Handle those toolchain updates separately with their parent-package compatibility
tests. The remaining packaged `uuid` 9 advisory concerns different APIs from the
first-party v4 calls reviewed; that bounded finding is not proof about every
third-party caller. Its major-version replacement is deferred. Neither these
decisions nor an empty registry result for the six selected versions is a claim
that the whole application is vulnerability-free.

Workstation.6 keeps the workstation.5 corrections, extends the semver check
across the three majors, and pins DOMPurify for Mermaid. Root dev dependencies
make the semver used during Expo export and the sanitizer resolution explicit.
See [GHSA-rfgr-cjwv-66j6](https://github.com/advisories/GHSA-rfgr-cjwv-66j6)
and [GHSA-hrxw-jjj6-2g2j](https://github.com/advisories/GHSA-hrxw-jjj6-2g2j).

After a sanitizer update, run
`npm run build:mermaid-runtime --workspace=@getpaseo/app` inside the check container.
Review the generated `mermaid/runtime/html.gen.ts` and verify the version in
the exported desktop renderer of the exact DEB. A lockfile update alone leaves
the committed inline runtime unchanged. Record new audit results separately
with the artifact evidence, as registry data changes over time.
