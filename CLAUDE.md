# CLAUDE.md

Paseo monitors and controls local AI coding agents from mobile, web, desktop, and CLI.

## Guardrails

- **Never restart the main daemon (`6767`) from an agent session.** It hosts running agents, including yours; restarting it kills your own process and interrupts other work. Live cutover is a separately authorized operation from an independent host path that survives it; explicit user authorization does not make an in-session restart safe.
- Dev uses `.dev/paseo-home` (`6768`); desktop and prod use `~/.paseo` (`6767`). See [docs/development.md](docs/development.md).
- **Validation:** use the pinned container and focused selectors below. Do not run host Node/npm or an unaudited all-suite command. Tests must enforce the intended permission boundary; do not weaken admission to make fixtures pass.
- **Cross-package type errors:** rebuild `dist` declarations first: `npm run build:client` (protocol, client) or `npm run build:server` (highlight, relay, protocol, client, server, CLI).
- **Formatting/lint (`oxlint`, `oxfmt`):** use `npm run typecheck`, `npm run lint`, `npm run format`, `npm run format:check`. For specific files, use the scoped npm scripts `npm run format:files -- PATHS` and `npm run format:check:files -- PATHS`; `format` and `format:check` include `.` and scan the whole repository even with appended paths. Never call `oxfmt`, `oxlint`, or `eslint` directly.
- **Shipped `packages/server` imports:** use relative `.js` imports (including type imports); `tsc` keeps `@server/*` and Node has no alias resolver.
- **Fork releases:** follow [the workstation release contract](docs/release.md#workstation-fork). Implementation, signing, packaging, publication and rollout retain their separately authorized boundaries.
- **Protocol:** keep wire compatibility both ways, gate features on `server_info.features.*`, tag shims `COMPAT(name)`. Read [docs/protocol-compatibility.md](docs/protocol-compatibility.md) before touching `packages/protocol`.
- **Routing:** read [docs/expo-router.md](docs/expo-router.md) before changing routes, startup restore, or workspace selection.
- **Daemon logs:** `$PASEO_HOME/daemon.log`.

## Platform gating and hover

Default is cross-platform. Import `isWeb`, `isNative`, and `getIsElectron` from [`packages/app/src/constants/platform.ts`](packages/app/src/constants/platform.ts) (`@/constants/platform`). Never compare `Platform.OS === "web"` or gate layout on `Platform.OS`.

| Need                    | Gate                                                              |
| ----------------------- | ----------------------------------------------------------------- |
| DOM (`window`, tags)    | `isWeb`                                                           |
| Native APIs             | `isNative`                                                        |
| Electron bridge         | `getIsElectron()`                                                 |
| Phone vs tablet/desktop | `useIsCompactFormFactor()` (`@/constants/layout`)                 |
| Hover-to-show UI        | `isHovered \|\| revealsWithoutHover` (`useRevealsWithoutHover()`) |
| iOS or Android only     | `Platform.OS === "ios"` / `"android"`                             |

Prefer `.web.*`, `.native.*`, and `.electron.*` (`PASEO_WEB_PLATFORM=electron`) over large `if` blocks. `onHoverIn`/`onHoverOut` fail on native iOS/iPad, and iPad Safari reports `isWeb`; use the `View` pattern in [docs/hover.md](docs/hover.md).

## Docs index

"The docs" means `docs/`. Read what applies before editing:

- **Core & protocol:** [product](docs/product.md), [glossary](docs/glossary.md), [architecture](docs/architecture.md), [data-model](docs/data-model.md), [agent-lifecycle](docs/agent-lifecycle.md), [timeline-sync](docs/timeline-sync.md), [protocol-compatibility](docs/protocol-compatibility.md) (RPC names, zod-aot), [connected-hosts](docs/connected-hosts.md), [permissions](docs/permissions.md), [hub](docs/hub.md), [mcp-server](docs/mcp-server.md), [relay-endpoint-security](docs/relay-endpoint-security.md).
- **Providers & plugins:** [providers](docs/providers.md), [custom-providers](docs/custom-providers.md), [forge-providers](docs/forge-providers.md), [plugins](docs/plugins.md).
- **App & UI:** [design](docs/design.md), [hover](docs/hover.md), [unistyles](docs/unistyles.md), [floating-panels](docs/floating-panels.md), [keyboard-shortcuts](docs/keyboard-shortcuts.md), [expo-router](docs/expo-router.md), [notifications](docs/notifications.md), [chat-timeline](docs/chat-timeline.md) (scroll, reveal), [running-indicators](docs/running-indicators.md), [markdown-renderer](docs/markdown-renderer.md), [mobile-panels](docs/mobile-panels.md), [explorer-sidebar](docs/explorer-sidebar.md), [terminal](docs/terminal.md) (worker, rendering, perf), [i18n](docs/i18n.md) (app and website).
- **Craft, QA & ops:** [coding-standards](docs/coding-standards.md), [testing](docs/testing.md) (policy, ad-hoc daemon), [qa](docs/qa.md), [mobile-testing](docs/mobile-testing.md), [browser-capture-harness](docs/browser-capture-harness.md), [development](docs/development.md), [android](docs/android.md), [release](docs/release.md).

## Writing docs

Code, types, and tests are the source of truth; default to zero edits in `docs/`. Put only un-encodable gotchas, philosophy, and runbooks in `docs/` — no code mirrors, file catalogs, user tutorials (`public-docs/`), or QA artifacts (`.artifacts/`). Delete stale paragraphs instead of expanding them; integrate, never append; one fact, one doc. Use an available writing skill when applicable; code and source-bound checks remain authoritative.

## Workstation development and validation

Use the pinned check image through `bash scripts/fork-build.sh check -- COMMAND...`
for JavaScript checks. Run the smallest existing file or scenario that proves the
changed behavior, plus affected lint/type checks. Documentation-only edits need
format/link review; they do not require product builds or all-workspace typechecks.
Use the root npm formatting and lint scripts; they run oxfmt and oxlint. The
check wrapper stages source, so formatting inside a check changes the staging
checkout, not this candidate. Format affected files through the existing npm
script, or copy the intended formatted files back deliberately and review the
diff; never copy generated files wholesale.

For automatic selection use `check --base FULL_ANCESTOR_COMMIT --plan`, then the
same command without `--plan`. Planning stages source and creates local records.
Use `check --all-linux` deliberately for broad candidate evidence. Hosted CI is
manual-only; pushing is not a validation step. Custom commands cannot combine
with `--base` or `--all-linux`.

Reuse a passed receipt only when source, dependencies, tools, environment and
required generated outputs still match. Another agent's green report alone is
not that proof. Unavailable, interrupted or unrun checks remain incomplete.
Build the owning workspace prerequisites before diagnosing generated-type errors.
Use existing suites and scripts; add a narrowly controlled boundary test when it
proves behavior that would otherwise require an expensive integration run.
Before broad validation, review the existing tests and upstream callers for each
changed behavior using the [focused validation guidance](docs/testing.md#running-tests-locally).

Follow [docs/release.md#workstation-fork](docs/release.md#workstation-fork) for this fork.
Generic upgrade or local release work does not invoke upstream registry/store
publication flows.

Use a direct host `git commit -S` in the repository for authorized commits and
verify with `git log -1 --show-signature`; never fall back to unsigned commits.
Use ordinary clones, not worktrees, unless the user explicitly authorizes worktrees.
Test fixtures must also respect the active signing policy; disposable directories
do not create an unsigned-commit exception. Creating or using linked worktrees,
including test fixtures, requires explicit user approval. Audit selected suites
and helpers before running them.
Use direct host gh commands with the existing keyring authentication. GitHub writes
need authorization; retain authorization already supplied in the conversation.
Only clean up resources created and verified as belonging to this task. A timeout
does not authorize restarting Paseo or a shared provider service.

The [upstream maintenance ledger](docs/upstream-maintenance.md) records retained fork contracts and their replacement criteria.
