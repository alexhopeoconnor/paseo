# Workstation upstream maintenance

Use this ledger when integrating the next selected upstream release. Verify the
actual tag contents and behavior; a PR merge date does not prove release inclusion.
Keep upstream backports separate from fork features. Remove a patch only after its
replacement passes the listed behavioral checks. The release process is in
[release.md](release.md#workstation-fork).

## v0.23.0 workstation reconciliation

The source candidate starts from deployed
`059f82cebc2474838d6361300e490eb049b097ff` and integrates the fixed stable
`fc41231441ead66050e0158499a823b1e9ffa8d0` (`v0.23.0`). Its intended runtime
version is `0.23.0-workstation.1`. Review endpoint changes against the prior
stable `c0accf5796c054f3c5a7efb20db2e85ea9af049e`; upstream stable
cherry-picks mean the merge base alone is insufficient.

| Decision        | Contract and verification                                                                                                                                                                                                                                                                               |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Adopt and adapt | Native rich-text editor and paged timeline. Preserve exact clipboard text, item-only image MIME, preparing-occurrence fences, canonical prompt identities, overflow replacement and cached/live continuation reconciliation. Mounted browser tests must exercise the actual contenteditable editor.     |
| Retain          | Durable drafts and complete prepared payloads, final target-bound admission after every asynchronous boundary, uncertain-outcome inspection and sticky acceptance. Queue Edit retains withdrawn work while preserving newer drafts and provider choices. Recovery never resends an uncertain item.      |
| Adapt           | Native imperative provider switching with guarded writes and legacy compound fallback. A successful switch followed by an unsent or ambiguous prompt is a composite outcome, not a wholly failed operation. Preserve both the receipt and the newer draft.                                              |
| Adapt           | Reviewed #15352 and #15388 delivery changes: persist direct preparation before awaits, keep provisional rows inspectable, mark dispatch immediately before provider effects, and use passive stored evidence. Timeout after handoff remains uncertain; receipt completion precedes queue-owner removal. |
| Adapt           | SQLite agent/creation storage and breaking queue schema v3 import both fork and upstream v2 layouts. Preserve opaque fields, rejected-row evidence boundaries, durable receipt identities, archive-stop intent and legacy subscription journal bytes. Downgrade requires a matching whole-state backup. |
| Adapt           | Reviewed #15431 rejects failed Claude preparation before SDK input, preserves the original cause, and allows a deliberate retry on the same session. The fork exposes explicit known-unsent rejection; startup cancellation stays distinct.                                                             |
| Correct         | The #15387 Claude identity risk is covered by a bounded fork correction: a later non-init event cannot replace an established native session ID. A new init can establish a rotation. Fake-provider/SQLite reopen checks do not establish real-provider acceptance.                                     |
| Correct         | The reviewed #15476 legacy workspace-parent adaptation accepts absent/null legacy parents while retaining linked children. This is a selected correction, not a claim that the open upstream proposal shipped in this tag.                                                                              |
| Correct         | Prefer complete canonical daemon-upload image references during live reconciliation, so an unavailable local preview blob cannot mask the durable upload. Retain live, catch-up and fresh-history preview regressions; the original browser blob-loss trigger remains unknown.                          |
| Combine         | Native workspace/pane model and scoped plugin runtime with confirmed file opening, retained clean editors, fresh dirty-close guards, operation-bound Undo, request-bound placement and passive provider-child snapshots. All seven editor capabilities remain explicit.                                 |
| Retain          | Logical host/project grouping, cached offline presentation, real Z.ai quotas and narrow OpenCode wrapper/remote attribution rules. Failed refreshes cannot become fresh successful readings.                                                                                                            |
| Adapt           | Codium 0.4.8 and Overview 0.13.3 admit 0.23.0 while retaining older supported ranges. Bridge 0.2.0/protocol 2 remains unchanged. Existing RPCs retain the upstream daemon.manage default; collaborator access is not implied by host-version admission.                                                 |
| Reconcile       | Move fork browser assertions into the native consolidated specs, preserving the assertions and source mapping. Removing duplicate old files is not permission to discard their regression cases or execute worktree/provider fixtures.                                                                  |

Retain reviewed dependency overrides and verify the resolved lock and installed
layout, including i18next 26.3.4, KaTeX 0.19.0, Mermaid 11.16.1 and DOMPurify
3.5.1. The generated Mermaid runtime also carries upstream's label-width
wrapping correction. Root peer/type dependencies bind one compatible installed
layout; a manifest declaration alone is not proof. The Nix dependency hash is
not verified for this lock and remains a separate build gate.

The workstation target remains Electron/Linux DEB. Experimental GPUI/Ghostty
builds and their manual workflows are separate. Source checks use pinned
containers and audited fake-provider fixtures. Signed commits, package checks,
companion interoperability, copied destination state, physical devices and
rollout require their own evidence and authority. Historical failures and old
PC acceptance obligations remain recorded; this source reconciliation does not
close them.

## v0.22.4 workstation reconciliation (historical)

The source candidate merges published workstation.6
`72e2201cef47918c1d1def0aa4775e9b44ca3367` with stable
`c0accf5796c054f3c5a7efb20db2e85ea9af049e`. It does not track moving
`main`. The preceding installed source remains
`74b8500b8eeae1128ae992f380ab681ab0c09099`; source checks do not update
that installation or complete its outstanding PC browser acceptance.

| Decision                    | Implementation and required verification                                                                                                                                                                                                                              |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Adopt upstream              | Canonical prompt/turn ownership (#13555), common queue Edit, nullable workspace structures and registry v2, native plugin placement, owner IPC and declared usage discovery inputs. Verify projections through reconnect/storage reopen and admission before sending. |
| Combine                     | Codex echo correlation (#13571) retains exact-text-first matching before the initial-prompt fallback. Preserve one visible row per accepted identity, including reordered identical prompts.                                                                          |
| Retain                      | Durable occurrence/checkpoint claims, frozen complete payloads, unreadable-image refusal, uncertain-outcome inspection and sticky acceptance. Recovery observes; it never resends an uncertain item.                                                                  |
| Combine                     | Upstream archive convergence with current dirty-close checks, operation-bound Undo, confirmed per-item bulk settlement, native-stop recovery and per-client child visibility. User navigation after an await retains ownership.                                       |
| Retain                      | Explicit host/project logical grouping, seven version-1 editor capabilities, project icons and passive provider-child snapshots with generation/revision cursors. A version match is not evidence of a capability.                                                    |
| Adopt with adaptation       | #14686 Claude startup/run routing, including `main-session-runs` and the fake query harness. Preserve manager durable identities and canceled-turn notification semantics.                                                                                            |
| Adopt with adaptation       | #14842 remote initialization-to-idle settlement, #14969 timeline subscription freshness and #14646 source-owned backpressure. Each has a bounded regression test rather than an intervening-main merge.                                                               |
| Adopt with extension        | Projectless worker capability (#14087) and pre-creation refusal for incapable clients (#14863). Validate both requested and hook-rewritten sources before durable claims or directory creation.                                                                       |
| Preserve migration evidence | Legacy message-specific watches retain original bytes, identities and outcomes. Unlinked one-shots remain `needs_review`; passive evidence can resolve them without resending or converting them into permanent subscriptions.                                        |
| Retain                      | Real Z.ai quotas and OpenCode store discovery, with narrow suppression of misleading non-owning wrapper/remote discovery. Failed or malformed refreshes cannot become fresh success.                                                                                  |
| Combine                     | Overview projectless/archive handling and Codium native ordinary placement with confirmed-open/dirty-editor protections. Candidate companion versions are 0.13.2 and 0.4.7; bridge remains 0.2.0/protocol 2 pending artifact interoperability acceptance.             |

The earlier #13412 workspace-reference, #13499 desktop-listener and #13421
terminal-query backports are supplied by U. Their behavior checks remain; a
second backport is unnecessary. The historical deferred visual-turn/tab work
below describes the old .6 release, not the current reconciliation.
All older versioned sections record decisions for that release. Recheck a historical
deferral against the selected tag before treating it as an outstanding backport.

Dependency resolution retains the reviewed compatible-major overrides and takes
upstream Hono 4.13.24. Apply the checked-in dependency patches before type or
browser checks; an `--ignore-scripts` install alone is not the verification
baseline. Regenerate protocol validators and Mermaid with that locked toolchain.
The Nix dependency hash remains an explicit release gate until verified.

Source verification, signed commits, artifact packaging, publication and rollout
have separate receipts and authority. Preserve historical failed or excluded
checks; fresh source tests do not certify installed packages, real providers or
physical GPU behavior.

Post-implementation review adds focused protections at retained common paths:
recheck rewind admission after final asynchronous preparation; preserve both a
newer draft and a withdrawn queue Edit; retain the queue owner when a completed
receipt cannot be written; fence ambiguous startup after handoff; exclude
uncertain-only work from ready follow-ups; and apply persisted archive-stop
admission to provider replacement. These require fault-injection and ownership
regressions. They do not establish the cause of historical installed failures.

## v0.21.5 workstation revision 6

Starting point is signed workstation.5 at
`4c8865c718f3784bc0cde41d5d0873390e50892f`. The upstream baseline stays
at v0.21.5. Retire these selective backports only after verifying the following
contracts against the next integrated tree.

- #13571 (`1fe9d42ee3e4fb4aaa3d72355ae81d39f11cb9d0`) correlates Codex
  follow-up echoes. Keep the workstation extension that matches the initial
  text before falling back to its ID, including reversed and early echoes.
  Check accepted requests against persisted history after reopening storage.
- #13412 (`30eadd8272d4289b9059ed4d460fbacaf1f18b2d`) releases retained
  workspace references. Check unmount, overlay ownership and web press handling.
- #13499 (`ff701634b664cfd4655eefb010399a7202f86d00`) bounds desktop new-tab
  listeners. Repeated registration must deliver a request once.
- #13421 (`b8d5c2d76fc9346c5ec6e2fca2b6f9b360115efe`) handles terminal
  palette queries. Check responses alongside paste and replay behaviour.

The visual-turn rewrite in #13555, queue and tab redesigns and a full v0.21.6
integration are deferred. They need a separate review against durable submissions,
guarded close, child ownership and the transcript model.

## v0.21.5 integration

The two inputs are the signed 0.21.2-workstation.3 source
`36d1582b84965efd0730f890f92f4e4e42416870` and upstream
`64cadf189b75995e11d61016ea9b2ec940967a97`. Compare both trees when
reviewing changes inherited through earlier backports.

| Decision | Contract and regression check                                                                                                                                                                                                                                                                                       |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Keep     | Durable message IDs, immutable prepared bytes, dispatch fences and uncertain outcomes survive reload and restart. Missing images block preparation. Exercise upload failures and direct and queued delivery.                                                                                                        |
| Combine  | Persist upstream archive cancellation IDs alongside private stop intent. Abort direct preparation and purge confirmed IDs on recovery. Reject reopen during native shutdown. Keep child ownership and remove private metadata including Claude snapshots from projections.                                          |
| Keep     | Coalesce creation by host, draft and occurrence. A fresh occurrence is independent of the locked submission. The two-part upstream slot from #13077 would join distinct attempts.                                                                                                                                   |
| Combine  | Capture staged provider, model and options before attachment reads. Completing one submission must preserve subsequent edits.                                                                                                                                                                                       |
| Combine  | Use upstream tab recovery after the existing panel and archive checks. Record only confirmed bulk results. Keep child visibility local, workspace undo separate and single-terminal close optimistic. Exclude killed terminals and discarded drafts from undo. Exercise split focus and reclose while restore runs. |
| Replace  | Use upstream streaming and notice rendering where compatible. Check reading anchors, folds, selection and copy across virtualized segments and agent changes.                                                                                                                                                       |
| Keep     | Exact host/project membership, host-local files, immediate group operations, destination-specific creation and per-host approvals. Test empty and offline hosts, reload, uncertain mutations and suggestion-only matching.                                                                                          |
| Combine  | Retain plugin capabilities for dirty panels, confirmed opens, project icons and passive rosters. Require exact host admission. Extend bundled Z.ai metering in the existing usage registry.                                                                                                                         |
| Combine  | Reconcile workflow updates with manual publication, pinned builders, bounded workers and workstation update controls. Regenerate npm and Nix inputs.                                                                                                                                                                |
| Defer    | Later explorer, workspace, archive-history and usage-launch rewrites. The separate plugin clipboard-button change does not establish terminal paste behavior.                                                                                                                                                       |

Selected changes from the fixed snapshot
`bc41c951b2baa530b776ff9da080993fb17ceb9a` are #12815 active host routes
(`ef68be74c`), #13230 observed OpenCode context (`19a228f20`), #13511
heartbeat counts (`db3ce31ab`), #13314 Codex session ownership
(`8c30f73fc`) and #13595 history visibility across agent changes
(`bc41c951b`, adapted to the retained stream strategy). No later branch is a
build input.

The dependency follow-up is documented in
[workstation-dependencies.md](workstation-dependencies.md). It verifies resolved
and packaged versions rather than treating an override declaration as proof.
The workstation.5 source correction is separate from the frozen workstation.4
package and needs its own package acceptance.

## Historical v0.21.1 integration

The candidate integrates upstream `cfdc734f2bf8a4468138ed1ac9d90510ab872b80`
with the published workstation ancestor `93aa430e022feeaa959c916822a8195f14b5ac17`.
The signed preparation commit `dac1100107986955416731a9ae273959684e311e` preserves
the original child-tab contribution. The endpoint comparison starts at v0.19.0.
The complete v0.21.1 history includes #12599, #12823, #12818, #12819, #12825,
#12826, #12711, #12827, #12828, #12842, #12774 and #12802.

- Accept a matching local credential on all released transports. #12990 restores
  this admission and allows one fallback to an explicitly configured password.
  A direct or queued message started before admission stays with its local draft.
- A durable close label survives remount and layout hydration. Explicit reopen
  restores a child tab. The released navigation implementation owns history,
  archived deep links and pinning.
- The draft store owns editable occurrences. The submission record preserves
  the original payload and message ID. Clearing the editor starts a fresh
  occurrence while an unknown delivery can still receive its own acknowledgement.
- The released server channel and catalog own plugin lifetime across reconnects.
  Codium uses host file/panel capabilities. Overview reads passive rosters and
  project icon bytes. The signed plugin revisions are listed in the README.
- The release packet records the source signatures, package and payload hashes,
  browser results and copied-state rehearsal for the selected set.

### Post-release creation reconciliation

Review against [upstream #13077](https://github.com/getpaseo/paseo/pull/13077)
uses its final head `701e44998fa3099212684e07170b5ab4b67f080f` and merge
`49c2dcfebfe35a17a16ee6546f773b21b5743173`, rather than moving `main`.
That review used upstream v0.21.1.

- Retain the fork's existing durable pending/dispatch protection. Matched checks
  on workstation.8 and the proposed upstream-style reactive slot both retained
  the submitted text, made it read-only, disabled Create, and admitted no extra
  request from Enter after remount. The additional reactive slot and composer
  flag did not establish a missing protection, so they are not carried forward.
- Keep the stable host/draft-key/occurrence identity for promise coalescing.
  Retrying one occurrence joins its existing promise; explicitly starting a
  fresh occurrence remains a separate submission, even with identical text.
  The submitted snapshot stays locked; Start fresh gives the user a new editor.
- Retain durable attempts, checkpoint ownership and idempotency across reloads.
  Upstream explicitly excludes uncertain-start recovery, empty workspaces and
  terminal launches from this PR; its in-memory slot does not replace those
  contracts. No moving-main merge is needed for this reconciliation.
- Fix exact pending-token cleanup and draft ownership checks for delayed failures.
  A superseded background attempt must not replace current feedback; an owning
  failure must release only its own pending state and remain visible. A generic
  provisioning failure remains outcome-unknown when partial effects are possible.

The relevant implementation is in `screens/new-workspace/submission-identity.ts`
and `new-workspace-screen.tsx`. Acceptance exercises remount while pending,
Create and keyboard blocking, fresh-occurrence independence and delayed
owning/non-owning rejections. Pure policy tests alone do not establish mounted
UI behavior. Exact source/package results belong to the release packet.

## Historical v0.19.0 integration

The selected release is `v0.19.0`, commit `8c2c5d510379de557721022f5af3c38e27960498`
(annotated tag object `88f1582dc0d430d5a36ff443fa55f7b178ba617e`). The starting fork is
signed `c877846b81c9361c21f53664d04053923ec36553`, the retained v0.18.2 candidate;
that candidate was not deployed. The installed rollback baseline remains
`0.17.6-workstation.2`.

Compare release endpoint trees against v0.18.2 (`7762ce06398a365a31befd507da9319d0175b6b6`),
not only the merge base: upstream release cherry-picks make the Git merge base
`eadd7c21bb69196c94e5e907699901193540f501`. With renames expanded to their old and
new paths, the fork changed 406 paths, upstream changed 1,269, and 177 intersect.
There were 78 initial textual conflicts. A clean
merge alone does not establish behavioral preservation.

The integration must retain these boundaries:

- Durable host queues, provider switching and SQLite-owned history coexist with
  exact archive ownership and the fork's no-uncertain-replay policy. Queue admission
  and provider dispatch are separate receipts. History and queued work require a
  new downgrade review; the earlier v0.18.2 binary rollback receipt is insufficient.
- Composer occurrence reservations and v6/v7/v8 readers survive the upstream queue
  UI and draft fixes. New v9 drafts and v3 recovery checkpoints preserve agent attachments
  and the exact staged provider switch; older readers must retain unsupported records.
  Attachment cleanup stays fail-closed and old-host transport fallback remains available.
- Streaming Markdown parts and upstream performance changes preserve browser selection,
  Find, configurable preview limits and stable reading positions.
- New client-plugin consent, split app/daemon requirements and workspace layout APIs
  retain confirmed file dispatch, panel retention, fresh close protection and reveal.
- Desktop sandbox, managed updates, instance-specific status probes, manual build routing,
  generated inputs and signed package provenance remain mandatory. New SQLite dependencies
  require fresh dependency and installed-package checks.

The selected release includes three changes deferred during v0.18.2 preparation:
#11430 (`c9ec9863b`, dirty-worktree retention), #11452 (`0b5b9b511`, daemon-key
confirmation and state-directory access guards), and #10590 (`535f3d36d`, concurrent
archive idempotency). Their commits are ancestors of the selected tag. They are
upstream release changes now, with fork archive receipts and exact-owner recovery
preserved around them. The historical deferral below does not apply to this target.

This section records the integration scope. Acceptance and exact artifact identities
belong to the release packet; no v0.18.2 receipt is a v0.19.0 runtime pass.

## Historical v0.18.2 integration

Target `7762ce06398a365a31befd507da9319d0175b6b6` incorporates the stock v0.18.2 implementation. The previously published workstation tip is `8db250bcc418e566d2cd76537a50387bdfc59e41`. Compare endpoint trees against v0.17.6 (`afb8634dc3157e443e608382a7ef10ddf13db2a9`) because upstream ships release cherry-picks. The fork changed 397 paths, upstream changed 1,086 and 129 intersect. The seven historic backports and released #10928 and #8794 are already accounted for.

| Area                         | Integration contract and acceptance                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Client, protocol and plugins | Carry fork RPCs and public exports into the strict and lean clients. Compare generated defaults and both directions of old/new compatibility. Overview's public icon and roster snapshot must work for remote hosts without loading a provider.                                                                                                                                                                                                                                            |
| Lifecycle                    | Adopt released ACP cancel settlement (#11152), OMP job control (#11270), Claude launch/resume, Codex MCP overrides and OpenCode event/idle handling. Verify fresh exact-owner settlement, both child lease orders, visible failure after reconnect, safe retry and surviving unrelated work. Retain local archive of ordinary stored history, obsolete-receipt matching and operation-bound Undo.                                                                                          |
| Composer                     | Combine released image uploads and legacy transport with durable occurrences, checkpoints and accepted/uncertain outcomes. Inspect migration from v6 through v8 and preservation of malformed/future records. Exercise failed uploads, same-content successor drafts and late acceptance with new attachments.                                                                                                                                                                             |
| Transcript                   | Take reconnect batching, model search and usage updates. Verify selection and copy across recycled rows, edge scrolling, Find and configured preview bounds in Chromium and Firefox.                                                                                                                                                                                                                                                                                                       |
| Editor                       | Preserve all seven optional contracts in the public adapter: confirmedFileOpen, workspacePanelRetention, workspacePanelCloseProtection, requestBoundPanelPlacement, workspacePanelVisibility, fileReveal and textFilePanels. Verify the original request target after workspace changes, dirty/unknown close, sheet coverage, retained buffers, observed Explorer visibility and text classification. Released HTTP tunnel providers do not supply authenticated editor access or pairing. |
| Desktop and tooling          | Keep instance-keyed in-flight readiness probes and managedExternally policy while adopting upstream CLI splitting. Verify clean staging, dependency generation, declared CLI outputs, manual workflow triggers and the installed sandbox from the signed package.                                                                                                                                                                                                                          |

**Bounded backport decisions.** Defer #11430: its post-teardown worktree retention changes CLI, protocol and archive outcomes and needs a dedicated dirty/unknown and rollback review. Defer #11452: its peer identity confirmation and filesystem guard span both app trust state and daemon authorization. Track it explicitly as an outstanding security change for separate evaluation. Defer #10590: sharing archive results against its main lifecycle implementation does not establish the required parent/child retry and receipt semantics. Exclude open #11690: after two stalled reads, both underlying filesystem slots can still be occupied; the healthy full path remains the workaround. None of these changes is included as a discretionary backport.

The v0.18.2 preparation did not establish compatibility with v0.19's durable
SQLite histories and queues. That boundary belongs to the v0.19 integration above:
unreadable history or repeated text must not trigger replay or clear an uncertain
submission, and migration and rollback must account for the preserved fork records.

## Historical v0.17.6 preservation ledger

The previous selected upstream was `v0.17.6`
(`afb8634dc3157e443e608382a7ef10ddf13db2a9`). Integrate it with the maintained
fork baseline `7ab22c9a95a7a62093d5f2c7a59341fd7baf7045`, whose upstream base
was `v0.17.1`. The installed `0.17.1-workstation.1` package and its acceptance
remain historical inputs. Candidate version metadata is in `fork-release.json`;
source reconciliation and checks do not establish acceptance of a new package.

Ordinary saved history now commits Paseo's local soft delete, validates and clears
a matching obsolete archive receipt atomically with the committed archive after
the child cascade, and synchronizes native archive state best-effort. Actual
resident/admitted work and explicit termination retain their cancellation,
settlement and admission guards.

The preservation baseline is `0f8837fffe6897419b07fc754ac6d0f56c16c696`,
including the completed v0.16.2 audit corrections. The older ledger below records
provenance; its universal stored-stop and immutable-marker policy is superseded
by the corrected [archive contract](agent-lifecycle.md#archive). Preserve published
history and both upstream and preparation ancestry without replaying redundant
release bookkeeping or upstream-equivalent backports.

The dispositions below describe the integration contract, not completed acceptance.
Retain actual check receipts with the accepted package. Use focused checks during
edits and deliberate broad Linux validation on the settled release candidate,
including relevant Firefox and dev-watch coverage. Reuse matching evidence and
the completed fork review rather than restarting that historical audit.

| Behavior and provenance                                                                               | Disposition                                        | Implementation and required evidence                                                                                                                                                                                                                                                                                                          |
| ----------------------------------------------------------------------------------------------------- | -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Seven backports listed below                                                                          | Replaced by upstream, subject to behavioral checks | All seven inspected upstream commits are ancestors of the selected tag. Keep manager resumed-turn/send serialization, pointer selection, boundary wheel/history anchor, archived draft and bridge refusal regressions.                                                                                                                        |
| Parent archive visibility (`1f72f4e91`), native settlement (`08aca001e`)                              | Preserved and integrated                           | `agent-manager.ts`, guarded storage/projections/loading, workspace archive and terminal managers. Confirm failed parent remains visible, counted child leases protect both acquisition orders, retries retain the exact owner, and terminal teardown retains failed handles.                                                                  |
| Unsupported stored-session stops                                                                      | Fixed and integrated                               | Archive ordinary saved conversations locally; do not call a native stop merely to discover support. Matching obsolete archive receipts are validated and cleared atomically with the committed archive after the child cascade. Native archive synchronization is best-effort. Explicit termination still owns its supported stop and intent. |
| Archive callers (`50b9ab084`, `faf0647f5`) and upstream Undo                                          | Preserved and integrated                           | Lifecycle commands, workspace operations, client receipt handling and archive hooks. Exact `archivedAt` success stamps; partial progress/Undo cannot restore an unrelated operation or erase a newer unresolved state.                                                                                                                        |
| Durable paste/recovery (`34dd7dd97`, `95eafc11a`, `b7cfdf414`, `0edaaf7bc`)                           | Preserved and fixed further                        | Draft-specific persistence, submission checkpoints and composer ownership. v6 stays unbound; valid v7 checkpoints survive; malformed/future bytes survive later writes/removals. Accepted/uncertain outcomes persist without automatic replay or compaction.                                                                                  |
| Clipboard and sent attachments (`34dd7dd97`, `95eafc11a`)                                             | Preserved and integrated                           | `pasted-text-attachment.ts` owns durable text; upstream platform helpers own short linked-HTML conversion under one dispatcher. Verify exact text, attachment cleanup ownership and read-only sent-text inspection.                                                                                                                           |
| Selection (`e35d1ed24`, `918695b8d`) and configurable previews (`eb012cc97`)                          | Preserved and integrated                           | Web stream strategy, upstream disclosure hold, message expansion and settings. Chromium and explicit Firefox selection/copy/edge-scroll plus preview/Chat Find regressions.                                                                                                                                                                   |
| Editor/Files contracts (`2f8cd9707`, `4d19f3f53`, `89195d256`, `f25bf5b02`, `455687249`, `2a101c616`) | Preserved and integrated                           | Protocol/client/plugin host APIs, file panels, visibility and close protection. Accept target Codium against the exact final package, including retained panels, file/line opens and dirty-close refusal.                                                                                                                                     |
| Overview observations/icons (`e6859b285`, `736a6a0a4`, `df20d5bde`)                                   | Preserved                                          | Passive provider-subagent snapshots, historical activity classification and icon APIs. Accept the target Overview payload against the exact package.                                                                                                                                                                                          |
| Docker/package/publication policy (`9d78be69a`, `97025cdc8` and follow-ups)                           | Preserved                                          | Pinned build environments, disabled updater, signed source, package inspections and manual-only publication contracts. Package provenance must identify the final merge itself.                                                                                                                                                               |
| Additional native-stop implementations and recovery compaction                                        | Explicitly deferred                                | Unsupported adapters do not gain proof through bookkeeping. Archive is a soft-delete, not proof of remote execution settlement. Only exact matching obsolete receipts clear on explicit archive; interactive admission for actual resident work stays guarded until settlement. No recovery-record/blob compaction is introduced.             |

The v0.16.2 audit also corrects history-only OpenCode attachment (no configuration or permission
writes), retry after archive-write failure, and matching old archive receipts on already archived
records. Focused manager/provider tests cover these paths with real adapter capabilities. App
corrections release tab reconciliation after failed/canceled workspace archive, report covered
plugin-sheet visibility accurately, and acknowledge Explorer reveal only when the selected row is
viewable. Keep the distinct selection-browser triggers; test async request-bound plugin opens
rather than treating a successful picker mock as proof of that contract.

Accept the new host and target plugins as one compatible set. Changed plugins need
not support the previous host. Keep the complete previous package, plugin payloads,
companion, policies and evidence separately for recovery; retained bytes alone do
not establish migration-safe rollback. Deployment must keep affected services
stopped and startup guarded until the complete selected set verifies on disk.

### Reconciliation with v0.17.6

Use the release endpoint tree when matching shipped changes: the release and
`main` contain different cherry-pick hashes. In particular, #10928 restore UI
and #8794 timeline rewind recovery both ship in this tag. #10611 archived-agent
dispatch already shipped in v0.17.4. The base-to-fork inventory has 389 changed
paths and base-to-release has 1,904; 126 paths overlap and require semantic review.

| Area                      | Selected-release decision                                                                                                                              | Required evidence                                                                                                                                                                                              |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Archive/Undo              | Adopt restore publication timing and batch UI; retain per-operation native settlement, ownership and recovery.                                         | Both child-lease orders, failed-child visibility, stale receipts, retry, successor Undo isolation and unrelated OpenCode sibling survival.                                                                     |
| Durable submissions       | Retain drafts, checkpoints and occurrence reservations. Open #9547/#9548/#9552 and #9332 do not establish stored-record migration.                     | Accepted and uncertain restart recovery, no uncertain replay, exact attachment cleanup and preservation of malformed/future bytes.                                                                             |
| Selection/Find            | Adapt to shipped #8661 virtualization and #8794 rewind recovery. #8650 was closed unmerged and superseded.                                             | Selected interval retention, no follow during selection, Find expansion and configured preview limits.                                                                                                         |
| Codium APIs               | Retain seven optional editor capabilities. Open #8147/#6724/#6146/#5659/#8143 overlap portions only.                                                   | Confirmed request targeting, retained dirty buffers, fresh close protection, visibility, reveal and classification.                                                                                            |
| Overview APIs             | Retain passive snapshot; track #7482's public icon wrapper rather than duplicate it. #8795/#10023 list operations may load agents.                     | Coverage errors remain scoped; passive observation never loads/resumes an agent.                                                                                                                               |
| Managed updates           | Take upstream pacing/cooldown machinery; retain `managedExternally`.                                                                                   | Managed hosts reject automatic/manual checks, download, install and quit installation. Upstream Off is insufficient.                                                                                           |
| Linux child processes/Git | Take shipped #10920/#10921 implementations.                                                                                                            | Intersecting launch, terminal environment and credential-backoff checks.                                                                                                                                       |
| Desktop startup/status    | Extend upstream #5636's local-state shortcut to live unready daemons; retain a bounded status probe and share concurrent probes for the same instance. | An initializing daemon stays starting without a CLI launch; published endpoints still require the normal probe. Failed probes clear, replacement instances remain distinct, and slow probes retain a deadline. |
| Checks and fixtures       | Incorporate applicable #10504/#10726 efficiencies and #10939 smoke diagnostics.                                                                        | Retain Codium fixture, task-owned cleanup, bounded resources and report identity.                                                                                                                              |
| Dependencies/routing      | Refresh install identity for MCP and vendored Markdown changes.                                                                                        | New Markdown app/browser paths and plugin-skill SDK paths select checks; manual-only publication policy remains.                                                                                               |

Codium's packaged fixture is fork-owned, including its `stock` mode. It may
observe the unchanged official package without modifying that host. Its inert
editor and simulated access probe do not establish pairing, editing, saving or
unsaved-buffer survival; real-editor acceptance supplies those claims separately.
Overview's base graph and missing icon/snapshot coverage need their own verdict.

The historical 116m37.8s broad run had stale staged paths and is not a valid pass
set or performance baseline. Corrected staging and narrower reruns established
only their recorded coverage; two reused blocks do not prove a full-suite speedup.

## Historical backports above v0.15.4

The previous candidate started from upstream `v0.15.4`
(`1c00b365c9e0b74c1580eba33d905d693125ae21`). The seven backports below have
separate signed commits and focused checks. Their listed corrections were absent
from that baseline and required local patches. Their provenance remains useful
when validating their replacements in v0.16.1.

| Upstream change                                      | Inspected merge / local backport                         | Scope and regression                                                                                                                                                    | Retirement condition                                                                        |
| ---------------------------------------------------- | -------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| [#8698](https://github.com/getpaseo/paseo/pull/8698) | `ce8196f6c502ab23bd1ebde5b2301753b25e03a7` / `d24cd024e` | Replay the existing OpenCode v2 turn to a new subscriber; manager can stop a resumed execution and send again.                                                          | Selected release supplies equivalent subscription and regression.                           |
| [#9537](https://github.com/getpaseo/paseo/pull/9537) | `aead84bf0fa4e5bc6b457427bcafbec3acd95749` / `a7c5e70ba` | Serialize interrupting replacement sends without preventing Stop; manager race coverage.                                                                                | Selected release supplies the same admission guarantee.                                     |
| [#8739](https://github.com/getpaseo/paseo/pull/8739) | `ac775a29042751318c10e6415ff051e1fe3768c8` / `0320c46a7` | Focused accepted-pointer capture and touch-only gesture correction, excluding tablet navigation refactoring; real mouse selection on desktop and touch-capable desktop. | Dependency/upstream gestures preserve selection without the local patch.                    |
| [#9570](https://github.com/getpaseo/paseo/pull/9570) | `2fa0e4b169ee1d0daddd80dc167e67bf65f0ee2a` / `f5f5c505c` | Wheel input at the history boundary loads older messages.                                                                                                               | Selected release has equivalent boundary behavior.                                          |
| [#9664](https://github.com/getpaseo/paseo/pull/9664) | `0e0ebc7c9e4a9c7eaebbe1ebccd73fb9e8eb418e` / `b547965e3` | Older-history virtualization preserves reading position.                                                                                                                | Selected release preserves the viewport anchor under the regression.                        |
| [#9079](https://github.com/getpaseo/paseo/pull/9079) | `22f50d4dfa6f7f4795f737e2994283e04c75d592` / `dc1f1a452` | Directory filtering/archive retains drafts; explicit removal clears them. Replica and archive-tab browser checks.                                                       | Selected release provides equivalent draft ownership.                                       |
| [#9653](https://github.com/getpaseo/paseo/pull/9653) | `ade902f195032cf8e1b568eb8b8d1c1333d10eee` / `32385022f` | Rebind after the previous OpenCode bridge stops listening under current Bun or Node; refused-connection regression and three bridge checks. Supersedes closed #9227.    | Selected release recognizes both runtime refusal shapes without treating timeouts as proof. |

## Retained contract detail

| Contract                             | Upstream overlap                                                                                                                                                                         | Required checks before replacement                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Confirmed archive settlement         | Upstream archive commits the parent before its child cascade and clients close optimistically. #8698/#9537 cover adjacent observation/serialization; open PRs are references, not fixes. | Integrated contract: ordinary saved history commits local soft delete and retains history, with native archive synchronization best-effort after that commit; matching obsolete receipts are validated and cleared atomically with the committed archive after the cascade. Preserve fork admission guards for actual resident/admitted work, genuine child failure visibility and retry, archived retries keeping `archivedAt`, CLI nonzero on partial failure, and MCP/Hub recovery reporting. Final receipts remain pending. |
| Native mouse selection and scrolling | #8739 pointer capture; #9570/#9664 history anchors. Open #9469 is not a prerequisite.                                                                                                    | Firefox and Chromium mouse drags scroll upward/downward and extend selection across Markdown and past the composer; release stops scrolling; cancel/blur restore composing; streaming/copy remain correct.                                                                                                                                                                                                                                                                                                                      |
| Durable pasted text and files        | Existing attachment storage and submission; open #9547/#9548/#9552 receipt/recovery work.                                                                                                | Exact content, one clipboard owner, origin-draft persistence, GC retention, atomic recovery claims and no automatic uncertain resend.                                                                                                                                                                                                                                                                                                                                                                                           |
| Embedded editor and Explorer         | Open [#5659](https://github.com/getpaseo/paseo/pull/5659), [#8143](https://github.com/getpaseo/paseo/pull/8143), [#8147](https://github.com/getpaseo/paseo/pull/8147).                   | Request/workspace/placement ownership, bounded reveal, retained editors and fresh close protection. Keep one host reveal operation and one plugin capability adapter.                                                                                                                                                                                                                                                                                                                                                           |

Open proposals are design references, not implemented dependencies or release
guarantees. Reinspect their reviewed revisions before adopting changes. Host additions are recorded in `455687249` and `2a101c616`: optional capabilities
and search provenance use the existing confirmed dispatcher and Files tree. Keep
Codium bridge/authentication behavior in the plugin and companion; add only the
host contracts required for routing, visibility and Explorer integration.

Selection retention is isolated in `e35d1ed24`. Archive UI confirmation and
current-route recovery are isolated in `50b9ab084` and `faf0647f5`; their tests
remain useful when replacing the server lifecycle patch with upstream behavior.

Durable paste and submission recovery are isolated in `34dd7dd97`. The clipboard,
recovery-store, draft-persistence and caller browser regressions preserve exact
text, origin ownership and accepted/uncertain outcomes. The submission recovery
record readers must retain the existing version-1 records and their outcome/fence
identities. An explicit draft checkpoint binding distinguishes a fresh same-content
draft from an earlier accepted attempt; version-8 draft occurrences add a durable
cross-tab reservation identity without inferring an old checkpoint from text.
Draft storage migration from v6 to v7 must preserve text and attachments and leave
old drafts unbound, with no inferred association or automatic dispatch. Retirement
or replacement must preserve those records and outcomes. The receipt proposals
above are references only; this patch does not depend on their unfinished wire
semantics.

Composer follow-up regressions also require canonical attachment identity through
draft normalization: accepted sends clear their image/text attachments without
clearing newer draft additions. Preserve full upload-error text, compact wrapping
sent-attachment rows and read-only inspection of sent text. Composer toolbar and
shortcut labels must stay outside chat text selection while the editor remains
selectable.

Native lifecycle and terminal settlement remain isolated in `08aca001e`. Its
focused manager/provider/workspace/terminal checks and real OpenCode v2.2.5
family fixture cover restart fencing, safe retries, exact inbox cancellation
and preservation of unrelated active work. Those checks apply to actual
resident/admitted work, not an ordinary saved conversation.

Removing the lifecycle or composer patches also requires a persistence review.
Preserve unresolved native-stop metadata for real work and queued, uncertain, or accepted
composer recovery records. An upstream merge must not automatically replay a submission or clear a marker on startup.
An explicit archive validates and clears its exact matching obsolete receipt atomically with the
committed archive after the child cascade. Migrate existing records only while preserving those outcomes
and rerun the corresponding restart/recovery tests.

Lifecycle replacement must also retain failed terminal handles for a real retry,
keep passive close/delete from erasing unresolved ownership, and prevent helper
release from stopping excluded work. OpenCode interrupt acknowledgements and old
terminal outcomes are insufficient for real work: preserve the fresh native
settlement and exact-family inbox-cancellation checks, including unrelated-sibling
survival. Do not extend those settlement requirements to ordinary saved history.

The historical 2026-11-15 overlap refresh also inspected
[#9625](https://github.com/getpaseo/paseo/pull/9625)
(`b4079906990513013979b54b54285980ff3fcd78`) and then-open
[#8650](https://github.com/getpaseo/paseo/pull/8650)
(`6334bcfbc7b10ca449647bb60f144b62b69618d3`). The former changes worktree
git-risk warnings, not native execution settlement. That proposal was later closed unmerged and superseded by #8661, which ships
in the selected release. Keep virtualization separate from selection retention
and verify their interactions. Those historical
observations do not determine what the selected v0.16.1 tag contains; inspect the
tag and run the retained behavioral checks before retiring any implementation.
