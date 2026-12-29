# Notifications

Use `notification-open` for OS notification taps (module-scope router, process-local dedup, startup readiness, native acknowledgement).

## Native Delivery Traps

- **Android `singleTask` Activity:** Back can finish the Activity while JS stays alive. Keep router state and handled IDs at module scope, not in React refs.
- **`expo-notifications` 57 Android replay:** `clearLastNotificationResponse()` does not drain the pending response list replayed to new native listeners. Dev JS reloads replay cold-launch responses; do not persist handled IDs to compensate.
- **Foreground pushes:** remain in Notification Center without a banner or sound to handle stale presence.
- **Native presence gap:** touches inside a native `Modal` open a separate window and do not reach the root `GestureHandlerRootView`.

## QA Payload Shapes

- **iOS simulator:** push data must live under `userInfo.body`:
  `{ "aps": { "alert": { "title": "Agent finished", "body": "Open the agent" }, "sound": "default" }, "body": { "serverId": "host", "workspaceId": "workspace", "agentId": "agent", "reason": "finished" } }`
- **Android FCM launch intent:** include `google.message_id` and a JSON `body` extra. Arbitrary data extras do not exercise Expo's FCM path.

## GPUI Limits

- Permission prompts on the first send (no `getDesktopHost()`).
- `data` (the open target) is retained only in-process for the 128 most recent notifications; older or cross-run taps open nothing. Unbundled macOS AppleScript notifications report no taps.
- No notification id is passed, so every send creates a separate notification.
- Plugin notifications are excluded on GPUI (`session-context` subscribes only when `!isNative`).

## Legacy agent finish watches

Agent subscriptions migrate ordinary `finish-subscriptions.json` watches into
SQLite using their original IDs. An existing modern subscription keeps its ID,
ownership and last-notified turn. Removing that edge later does not cause the
same legacy file to recreate it on restart.

Message-specific follows are one-shots. Their legacy records name a message but
do not record which durable turn answered it. Migration preserves each original
record in `agent_subscriptions_legacy_records` with `needs_review` and
`message_turn_not_recorded`; it does not infer an answer from a later reply,
resend the task, or convert the follow into a permanent subscription. The
subscription service exposes passive `listLegacyFollows()` and
`resolveLegacyFollow({ recoveryId, outcome, evidence })` operations. Resolution
requires an observed receipt/turn or explicit operator decision, is idempotent,
retains the original record and sends nothing. These are service APIs; this
change does not add a client RPC or CLI command for recovery.

Known legacy undelivered outcomes retain their reason and original message ID.
Their notification is admitted using a stable ID before its recovery record is
acknowledged. A restart in between retries that same notification ID through the
durable message queue. An inactive caller is recorded as an explicit suppressed
outcome. Without a receiver, the notice remains `notice_pending`.

Importing a source and its valid ordinary watches is one SQLite transaction.
The journal retains exact source bytes, unknown record fields and invalid rows;
malformed JSON or UTF-8 also has a durable parse-failure record. Source files are
kept unchanged, including an existing `.migrated` file that an older migration
may have skipped one-shots into. The byte inventory makes repeated imports
idempotent. Unresolved rows and malformed sources produce a recovery warning
with their IDs. They are recovery obligations, not active permanent waits.

A remote session can initialize and return idle without starting another turn.
That transition refreshes the subscription and clears the parent's wait while
leaving the subscription in place. On older hosts, initialization retains the
previous settlement token so changing a session timestamp cannot repeat its
finish notification. Actual running work starts a new settlement identity.
