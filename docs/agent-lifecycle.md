# Agent lifecycle

Cross-cutting invariants for agent state, recovery, residency, parentage, settlement, archive, and queue tracks. For agent record storage see [data-model.md](data-model.md#daemon-database); for history sync see [timeline-sync.md](timeline-sync.md#owned-history).

## Recovery, residency, and cancellation

- **Restart recovery:** Off by default (`agents.resumeOnStartup`). Selects `running`-only candidates before anything repairs persisted status. Continuation is best-effort (a crash between saving intent and dispatching can lose or repeat a turn). Disabling recovery consumes pending intent; re-enabling does not revive old work. Consumption is guard-aware and atomic per record: unresolved archive-stop intent blocks resume and new work, including provider switching.
- **Idle runtime cleanup:** `closed` means resumable without a live runtime, not archived or deleted. Reload closes the old runtime before resuming because an idle provider can hold an exclusive writer lock; close failure retains the runtime and blocks replacement.
- **Provider veto rules:** Optional `canStopRuntime()` can only veto collection (errors and timeouts keep ownership); returning `true` cannot override daemon blockers. A fresh idle hour starts once protected work ends, with no deadline overriding a veto.
- **Cancellation contract:** `AgentSession` interrupt is idempotent and resolves only when the prior foreground turn can no longer run. If interruption rejects or times out, keep the active turn; accepting new work after an ambiguous interrupt creates a split-brain session.
- **Claude session identity:** A changed non-system event ID does not replace a confirmed resume identity. A new `system/init` confirms a legitimate rotation. Stale or failed-resume events cannot rewrite the persisted handle; this is an identity fence, not an automatic retry.
- **Process ownership on connect:** Provider `connect()` must dispose any process it spawned if initialization, resume, or hydration fails before registration with `AgentManager`.

## Relationships

- **Tab vs archive split:** Closing a root-agent tab archives globally. Closing a subagent tab is layout-only (clears that client's `paseo.open-agent-tab.<client-id>` label). Parent archive detaches instead of cascading any child in another workspace or with any `true` open-tab label.
- **Detach semantics:** Detach clears `paseo.parent-agent-id`, `paseo.parent-server-id`, and every open-tab label, and deletes parent-bound subscriptions (`boundToParent: true`) while preserving explicit peer subscriptions. Closing a still-open detached tab therefore archives it immediately.
- **Workspace ancestry:** `parentWorkspaceId` is informational only; archiving a parent workspace preserves its children's records and parentage.
- **Setup ownership:** Setup belongs to the workspace, never the chat timeline. Output is read from per-command snapshots, never concatenated into timeline rows.
- **Subscription settlement:** Durable edges live in `paseo.db` ([data-model.md](data-model.md#agent-subscriptions)). `finished` emits only when a target settles to `idle` with `waitingOn === 0` (no active turn, pending permission, provider background work, active watch, queued prompts, or reachable awaited work). Reachability is cycle-safe so mutual watches cannot inflate `waitingOn`. Heartbeats (`countsAsRunning: false`) do not hold settlement. Canceled foreground turns do not emit a successful `finished` notice. Uncertain-only queues are not advertised as ready follow-ups, but retain their recovery evidence.
- **Loop and noise controls:** A turn triggered solely by an `agent-notification` from subscriber `S` does not emit `finished` back to `S`. Direct reporting via `send_agent_prompt` with no further non-reporting tool calls skips the redundant `finished` notice while keeping the subscription. Errors, permissions, and active closures are never suppressed. Permission requests are checkpoints, not the end of the subscription.
- **Delivery and queue invariants:** Messages persist with a receipt before provider dispatch (cap 100 per recipient). One ordered queue per recipient prevents overtaking. Direct human `steer` or `interrupt` uses the same durable receipt and preparation owner, without sweeping queued rows. Hidden preparation rows preserve ordering until dispatch is possible; preparation must revalidate ownership after awaits. A timeout after handoff keeps uncertainty unless the provider explicitly proves pre-write rejection. Receipt-write failure retains the queue fence. Stop holds admitted messages until reopened by a direct non-command prompt, a new message, or Send now. Out-of-band slash commands run alone without ending the turn.
- **Provider switches and compatibility:** `agent.provider.switch.request` sends no prompt. A pending permission always blocks the switch. A running turn blocks it unless the caller requests an interrupt, which waits for target availability (not a Stop, does not hold the queue). A queued `send_agent_message_request` with `providerSwitch` (`activeTurnBehavior: "queue"`) splits the queue around the switch. Shutdown sends nothing new (waits only for in-flight dispatches). Hosts without `agentActiveTurnBehaviors` read an agent sender's `steer` as `queue`. Hosts without `nonAgentMessageQueue` refuse non-agent `queue` before sending.
- **Provider-switch admission:** Recheck persistent archive-stop guards before opening and before committing a replacement. App admission also runs after queue reads and after switch settlement. A completed switch followed by a refused or unknown prompt is a composite outcome; preserve the changed provider and uncertain submission instead of restoring the old draft as if nothing happened.
- **Provider-managed children:** Providers own their native runtime; Paseo records a row only for tracking and archive cascade. Do not treat provider thread IDs as Paseo agent IDs.

## Background visibility

`background` (`agent.background || workspace.background`) is fixed at creation and controls discovery only. Background agents remain ordinary durable agents for history, hooks, parentage, notifications, archive, and recovery.

- **Capability gating:** Sources without `background_agents` receive workspace-only visibility on inclusive reads (older apps auto-open a tab per root agent and would spam tabs per helper run).
- **Canonical collections:** Sequenced directories keep complete collections; filtered reads must never replace them. Inclusive and default observations use separate cursor scopes.

### Private daemon helpers

Branch-name and commit-message generators use disposable unpersisted runtimes excluded from public discovery and plugin hooks. Exact-ID results remain briefly after archive to cover completion before a waiter attaches.

## Archive

- **Shared archive lane:** One lane per workspace across all connections. Requests enqueue before their first `await` so arrival order wins (an undo sent right behind an archive cancels it).
- **Point of no return:** Deleting the worktree directory is irreversible on undo; later undo recreates the worktree through workspace recovery.
- **Projectless folder order:** On restore or undo of a projectless workspace, recreate `$PASEO_HOME/workspaces/<workspaceId>` **before** unarchiving the record. The reconciler immediately re-archives an active managed workspace whose folder is missing.
- **Archive heads invariant:** `archive.agent` and `workspace.archive` heads rebuild only on row-affecting mutations. Streaming agent writes must never read or rebuild heads.
- **History resume purpose:** Catch-up may use a runtime-only `history` resume that releases the provider process after replay and never loads or unarchives a native thread.

### Archive ownership and guarded recovery

Persist exact native stop intent before stopping resident or admitted work. The same owner or a verified completed-release receipt may retry; losing the owner without proof blocks resume and new work. Stored-only history reads remain passive. An ordinary stored conversation can archive locally without inventing a native stop, with native archive synchronization best-effort afterward.

Confirm each item separately in bulk operations. Retain failed or uncertain items and operation-bound recovery receipts; a successful sibling does not settle them. Repeated parent archive still processes newly discovered eligible children. Provider child roster observations are passive and host-qualified; terminal reactivation must be newer than the archive projection.

Dirty editor close uses fresh asynchronous protection and rechecks panel identity, current target and recovery epoch after awaits. Undo belongs to the exact settled close operation. It must neither resurrect unrelated tabs nor overwrite a later selection, and projectless route completion must preserve navigation that changed while the archive was pending.

## Workspace activity

- **Per-workspace status:** Compute workspace status per `workspaceId`, never `cwd`. Root agents and cross-workspace subagents contribute normally; same-workspace descendants contribute only `running` to their nearest ancestor.
- **Provider child liveness:** Only the parent's live runtime makes a provider child `running`. Stored `running` status does not count toward workspace activity or keep the parent alive.
- **Attention and `updatedAt` trap:** Background resume must never forge `attention` or `updatedAt`. Persisted `updatedAt` is used to re-derive `statusEnteredAt` on the next daemon start.
- **Failed bucket:** Follows unread `error` attention, not lifecycle status. Every new failure raises `error` attention and replaces unread `finished` attention. Subagent track marks follow lifecycle status instead.

## The queue track

The queue track is the host-owned `agent.queue` synced collection for the open agent. Hidden panels release their subscription while retaining last rows.

- Direct sends leave queued rows in place.
- Send now promotes as `interrupt` only when send behavior is `interrupt`, and as `steer` otherwise.
- Edit first persists the exact payload as review-only, then requests withdrawal. Failed persistence sends no withdrawal. Only confirmed host removal makes the retained occurrence known unsent. Restore text, attachments and provider choice only if captured draft and provider revisions still match; changed or remounted owners retain their newer draft and expose the withdrawn payload in Previous submissions. A lost reply stays review-only; dispatch winning the race never restores a duplicate.
- Hosts without `server_info.features.agentMessageQueue` omit the queue track and send `queue` as `steer`.
