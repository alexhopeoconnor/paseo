# Data Model

Un-encodable persistence, downgrade, caching, and priority-lane invariants across the daemon (`$PASEO_HOME`) and client stores.

## Store surface and identity rules

- **Store surface:** Each store method maps to one SQL statement or transaction. Callers never coordinate read-merge-write locks, queues, or uniqueness races outside the store.
- **Opaque IDs and lexical roots:** Normalize project roots with `path.resolve`, never `realpath`. New `projectId` (`prj_<16 hex>`) and `workspaceId` (`wks_<hex>`) values are opaque; never parse or rekey them. Legacy path- or remote-shaped IDs remain readable without merging.
- **`projectKey`:** Persisted cross-host equivalence metadata. Consumers never derive it from live Git.
- **`cwd` vs `worktreeRoot`:** Intentionally differ for subprojects inside a worktree. Archive runs lifecycle teardown from `cwd` and removes `worktreeRoot` only after its last active reference disappears.
- **Memory caching:** Only unarchived agents and active workspaces stay cached in memory (long-lived hosts carry roughly 100 archived rows per active row). Queries that include archived records must use SQLite indexes; never load the whole table.

### Explicit cross-host membership

A user can link exact host/project pairs even when their paths or Git remotes differ. The
daemon owns membership for projects on that host in `$PASEO_HOME/projects/project-groups.json`.
It advertises support through `logicalProjectGroups`. A group has an opaque `lpg_<uuid>` ID and
at most one member on each daemon. Workspace settings, launch directories and project updates
continue to use each member's host and project ID. An explicit group takes precedence over
automatic `projectKey` grouping in the combined display.

The UI and the `list_projects`, `inspect_project_group`, `link_projects` and `unlink_projects`
tools read membership from the owning daemon. Mutations require `workspace.manage`, an exact
project, its expected revision and a stable operation and mutation identity. Unlink includes
the group being left and preserves the revision for the next edit. The sidecar retains a bounded
receipt history. A retry reads current state so it can report a concurrent change or an
unreachable host. The UI retains uncertain or unavailable operations with their original
members, revisions and operation identity for deliberate retry after reload. Terminal
conflicts and failures remain visible as results and require a fresh user decision. An
authoritative inspection can settle a pending unlink after its exact targets leave the
original group, including when the selected project is now ungrouped or belongs to another
group; an unavailable host never proves absence. A mutation retry still reaches the daemon
with the original request. Only acknowledged daemon state supplies group membership to
other clients.

## Daemon database

`$PASEO_HOME/paseo.db` uses `node:sqlite` (requires Node 22.16 or newer) and stores agents, workspaces, timelines, message queues, receipts, subscriptions, access control, and MCP tokens.

- **Migrations and downgrades:** Pending migrations run in one startup transaction. Mark destructive changes `breaking` so `schema_versions.min_reader_version` stops older daemons with `DatabaseSchemaTooNewError`. Additive migrations keep older daemons working.
- **Open failures:** `DatabaseOpenError` stops the daemon. Never delete or recreate `paseo.db`.
- **Permissions and durability:** Enforce mode `0600` on `paseo.db`, `-wal`, and `-shm` on every open. Use WAL with `synchronous = NORMAL`.
- **Checkpointing:** SQLite auto-checkpoint stalled the event loop for up to 100 ms during streaming. Keep auto-checkpoint disabled in favor of the worker thread (re-enable only if the worker exits).
- **Synchronous callbacks:** `read` and `write` callbacks must stay synchronous so transactions never span an `await` or interleave.
- **JSON-string columns:** Store text and structured payloads as JSON strings so NUL bytes and lone surrogates round-trip through `node:sqlite`.
- **Legacy migration and rollback:** Validate every selected source before committing its import. Malformed records, conflicting identities, or a missing database beside retired migration sources stop startup; never silently skip an agent and then purge its queue. Rollback restores a coherent pre-upgrade home backup, including its database and sidecars. Do not mix renamed legacy agent files with newer queues, receipts or subscriptions. The copy helpers are export tools, not a whole-home rollback procedure.
- **Downgrade boundary:** Wire compatibility does not authorize opening a newer home with an older binary. This fork marks incompatible queue and creation migrations as breaking. Restore the pre-upgrade backup when reverting; do not lower `min_reader_version` or selectively copy newer tables into an older home.
- **Receipts retention:** Retain completed and pending receipt identities and fingerprints. There is no age-based expiry in this fork: an old receipt still fences a repeated occurrence. Failed receipt completion retains durable ownership; uncertainty must not turn into automatic retry.

### Daemon-private archive intent (no persistence handle)

Before a provider supplies a persistence handle, the private root-level
`paseoArchiveStopIntent` guard preserves pending stop intent across record writes. It carries no
native identity or settlement proof and stays out of wire payloads and launch configuration.
The same resident owner, or this daemon’s receipt for its completed release, may retry. Stored-only
records without a native identity create no new stop intent. After unproven owner loss or restart, provider-session loading, resume,
and new work remain blocked pending separately verified recovery; passive reads of stored history
remain available. See the
[archive contract](agent-lifecycle.md#archive) for records with an exact provider handle.

The guard belongs to actual resident or admitted work. An ordinary stored conversation commits
locally without a new native stop or guard, and native archive state synchronizes best-effort after
that commit. A matching obsolete receipt is validated and cleared atomically with the committed
archive.

Use a guard-aware daemon. The database reader fence and whole-home rollback boundary apply; an older binary must not rewrite unresolved intent.

### Agent message queues

Undelivered per-recipient messages persist in `paseo.db` as JSON strings so NUL bytes and lone surrogates survive restarts. Queue schema v3 imports both the published fork and upstream v2 layouts, preserving IDs, payloads, authors and uncertain dispatch state. Preparation is not provider delivery: mark dispatch only at the awaited pre-provider boundary. A timed-out handoff without explicit pre-write rejection remains uncertain and ineligible for automatic drain. Passive inspection may read hidden preparation rows; the visible queue omits them. See [agent-lifecycle.md](agent-lifecycle.md).

### Agent subscriptions

Durable subscriber-to-target edges in `paseo.db` are unique per `(subscriber_agent_id, target_agent_id, COALESCE(target_server_id, ''))`. Legacy `finish-subscriptions.json` and its retained migration variant are imported through an exact-byte journal; source files remain intact. Unlinked one-shot watches stay `needs_review`, retaining their IDs and outcomes, rather than becoming permanent subscriptions or resending tasks. Initialization imports only; producer access, notice delivery and watch restoration start after that barrier. Notices have stable IDs and receipt-backed acknowledgement across restart. See [agent-lifecycle.md](agent-lifecycle.md#relationships).

## Daemon config and compound commits

- **`config.json` strict parsing:** `PersistedConfigSchema` parses strictly, so older daemons drop unknown fields on write. Gate new config UI on `server_info.features.*`.
- **Profile list semantics:** `terminalProfiles` and `agentProfiles` replace wholesale (never merge). For `terminalProfiles`, absent means defaults while `[]` means none; for `agentProfiles`, both mean none.
- **`paseoTools` scope:** Controls catalog visibility only. It is not a security boundary for agents with shell access.
- **Skill selection:** `agents.skills.selection` does not persist installed state; installed state is derived from disk.
- **Workspace label compound commit:** `workspace-labels.transaction.json` flipping to committed is the durable commit point. Recovery rolls back prepared-only transactions and never reapplies stale after-images over later mutations. If state is uncertain live, writes freeze with `workspace_label_storage_uncertain` until restart.

## Client stores

### Replica row store

IndexedDB (web/Electron) and `expo-sqlite` (native) store typed `(serverId, kind, id)` rows. The store is unencrypted at rest.

- **Cap and eviction:** 32 MiB budget with whole-host LRU eviction. Track `(key, utf8ByteSize)` only in memory, never payloads.
- **IndexedDB size index:** Opening an IndexedDB written before the size index existed drops its rows so uncounted rows cannot bypass the budget.
- **Cross-tab safety:** Tabs commit directory deltas only when the persisted checkpoint revision matches the revision they read or wrote.
- **Schema stability:** Add new row kinds without bumping the schema version; a bump drops every cached row. Older builds skip unknown kinds and delete them on the next baseline replacement, so new kinds must be optional on read.
- **Atomicity:** Directory changes and their checkpoint commit together. Invalid directory rows repair together with their checkpoint so a launch cannot accept a partial baseline.
- **Accounts row:** Holds host account metadata for prompt authors across disconnects; permissions, devices, and invites are never saved.

### Saved hosts

`@paseo:daemon-registry` is shared across all builds on a device (including downgrades) and holds passwords. Never remove this key. Read entries individually, skip unreadable ones, and write them back on every save.

### Draft Store

The workstation app writes draft envelope version 9 to `paseo-drafts-owned`.
On first use, it reads the existing `paseo-drafts` envelope and imports supported
records. Both keys remain in the profile. A still-open 0.19 editor writes to the
legacy key. Its later edits remain available there for explicit reconciliation.
Candidate windows share the new key. Back up both keys and their attachment bytes
before reverting to an older app.

Version 7 introduced the optional submission checkpoint association. Migration
preserves v6 text and attachments without inferring a checkpoint; valid v7
associations survive later schema-version changes. A checkpoint belongs to the
exact draft occurrence, not merely matching text or a reused draft key. Deliberate
edits and plugin text replacement invalidate the old association, including a
same-byte replacement.

Version 8 adds an immutable occurrence identity for shared submission reservation.
Browser tabs reserve one recovery record and client message ID atomically for the
same owner and occurrence through IndexedDB. An already accepted, uncertain or
actively dispatched reservation cannot become a fresh attempt merely because a
stale tab holds a different local checkpoint. A deliberate new edit gets a new
occurrence, even when its text matches an earlier draft. Legacy occurrence
derivation must be deterministic across tabs and must not infer a v6 checkpoint.
Native storage retains its existing single-runtime serialization; this does not
claim cross-process atomicity for AsyncStorage.

Version 9 admits `agent_attachment`, the host-owned wire attachment returned when
editing a queued message. Migration retains v6/v7/v8 contents, checkpoint bindings
and occurrence identities. An older reader must preserve the unsupported envelope
and refuse writes; silently dropping the new attachment variant is not a downgrade.
When promoting a legacy scoped New Workspace draft, `agent_attachment` entries are
dropped with checkout-owned `github_pr` context: host-queue ownership belongs to a
specific agent and is not transferable to the New Workspace surface.

Selective downgrade is therefore read-only preservation, not usability: a v8 app
keeps v9 bytes but cannot hydrate that draft, and a v2 recovery reader refuses v3
records rather than discarding them. Do not copy v9 draft or v3 recovery bytes into
an older app expecting a usable checkpoint; only the current app can inspect or
settle them.

Draft storage uses a preserving adapter rather than the settings store's invalid
value deletion path. Unsupported or malformed raw envelopes are retained, and
ordinary writes/removals remain blocked after a compatibility failure. An explicit
durability barrier reports the failure instead of claiming that replacement bytes
were saved. Loading or migrating drafts never dispatches a submission. Attachment
cleanup must also refuse when persisted draft references cannot be established.
Overlapping hydration reads keep that reference state unknown until the current
generation finishes legacy attachment conversion for both workspace and create-modal
drafts. Deferred writes and removals
remain ordered behind the read; a stale hydration callback cannot release them
over an unread envelope. A failed attachment conversion preserves the original
envelope rather than saving a draft with the failed image removed.

Reference collection captures a specific safe hydration generation. Garbage collection and
explicit attachment deletion revalidate that same authority after asynchronous work and at each
store deletion boundary. A newer read or completed draft write invalidates the old snapshot even
if the store becomes safe again before the collector resumes. Startup collection waits for the
actual safe handoff; an early skipped attempt must not strand cleanup indefinitely.

On the web, deletion also compares the current origin-local draft bytes synchronously with the
exact bytes established by successful hydration or a canonical commit. Missing, unreadable or
changed bytes refuse deletion, including a different tab's supported or future-version envelope.
This is an admission check, not a transaction spanning localStorage and IndexedDB: it cannot
revoke already issued I/O or protect against another tab writing after that check. Native stores
use the local hydration authority and make no cross-process guarantee.

### Attachment Store (Web)

**IndexedDB database:** `paseo-attachment-bytes`, object store: `attachments`

Stores binary attachment blobs keyed by attachment ID.

### Composer paste and submission recovery

`pasted_text` is a durable user-input attachment, not `chat_history`: it is submitted as
`type: "text"`, `mimeType: "text/plain"`, with its exact text payload, while
`chat_history` remains contextual input and is not synthesized for a paste. On the web, a text
paste becomes `pasted_text` at the inclusive boundary of 8,000 Unicode code points or 100 logical
lines (a CRLF is one line break); shorter text remains a native editor paste.

Once a paste has been intercepted, its bytes and the captured origin draft's attachment reference
must commit before the source input is consumed. A failed reference flush leaves that attachment
pending for a reference-only retry rather than inserting the text or uploading the file again.

Before a submission clears its origin draft, the app writes an immutable recovery record containing
the stable client message ID, exact submission snapshot, origin draft snapshot, and dispatch state.
Recovery schema v3 also retains the exact staged provider switch; v1/v2 records remain readable.
Keyboard, long-press and dictation queue actions reserve and claim that record before calling the
host. A failed reservation leaves the original draft available. The recovery record ID identifies
the durable occurrence reservation; it is distinct from the client message ID sent to the daemon.
Inspection, discard and dispatch claims address that same local recovery record.
Claims are atomic per record and use a dispatch fence so a late acknowledgement can settle the
original attempt even after another window observes an expired claim. Hydration only exposes
queued, stale, or uncertain records for manual inspection; it never claims or auto-resends them.
Host queue acceptance settles the local recovery record without claiming provider dispatch.
The host owns the durable queued message and uploaded attachments; the app's queue track is a
projection, not a reconnect-driven local send queue. The settled record remains as evidence that
the occurrence was accepted even if draft cleanup later fails. An uncertain enqueue retains its
dispatch fence and requires an explicit inspect/copy/restore decision, never an automatic retry.

The final send and provider-switch paths recheck the captured target's live admission block after
archive settlement and image preparation. Refusal before the RPC retains the exact claimed
checkpoint as known unsent; it cannot roll back an accepted or superseded attempt.

Queue Edit also retains its payload before requesting withdrawal. Until the host confirms removal,
that copy is `needs_review` and cannot be sent automatically. Confirmation changes the exact retained
record to known unsent. Restoration compares the captured draft and provider revisions; a newer
draft remains intact and the withdrawn payload stays in Previous submissions. No new recovery
schema or server protocol is required. A lost withdrawal reply preserves uncertainty instead of
assuming the host queue is empty.

Attachment garbage collection retains bytes referenced by live drafts or unresolved recovery
records, as well as temporary local consumers such as previews. It does not delete shared bytes
merely because one UI pill is removed. Temporary consumer holds are local to one runtime; unlike
durable recovery records, they do not advertise ownership to another browser tab. The raw
draft-byte admission check does not cover that separate cross-tab ownership boundary.

**Start a fresh draft** persists an empty, editable occurrence after checking the
current owner, revision, occurrence and checkpoint binding. It works when the
checkpoint is missing and when delivery is uncertain. An existing attempt keeps
its message ID, payload and attachment references. An exact later receipt settles
that attempt independently of newer typing. **Previous submissions** opens the
retained history.

Discarding a known-unsent checkpoint checks the inspected revision and state and
persists a retirement record. A proven pre-write failure can also retire its exact
claim. The pre-send lease alone gives no evidence that a frame reached the daemon.
Receipts distinguish host queue admission from delivery completion.

IndexedDB version 4 adds indexes for owner-scoped reads, retained attachment
references and unreadable records. The recovery payload keeps its own schema
version. Legacy settled rows can still fence an old occurrence against duplicate
dispatch. Keep their identities and payloads during migration and rollback.

## Git process limits

Every daemon Git command shares global rate (default 64 starts/s) and concurrency (default 8) limits across three priority lanes: `high` (worktree create/archive), `normal` (caller-waited operations such as diffs), and `background` (reconciliation, watcher/poll refreshes, fetches).

Daemon-initiated fan-out must run in `background`. One rescan over ~90 worktrees queues over 1,000 commands and starved cold diffs when run in `normal`.
