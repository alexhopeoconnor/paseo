# Notifications

Use `notification-open` for OS notification taps. It owns delivery, parsing,
process-local deduplication, startup readiness, and native acknowledgement.
Keep agent and workspace navigation in their existing navigation modules.
Import the pure API from `@/notification-open` and the app-shell component from
`@/notification-open/react`; senders must not load the React routing runtime.

Agent payloads name a host and agent. Ignore their workspace hint when opening:
the agent can move after a notification is sent. Use `navigateToAgent`, which
uses the current store record or the agent route to resolve the workspace from
the host. Terminal payloads name their workspace and use `navigateToWorkspace`.
Plugin payloads carry `kind: "plugin"`, `serverId`, `pluginId`, `notificationId`,
and optional `open` and `data`; `openPluginNotification` in
`packages/app/src/plugins/notification-open.ts` waits up to 8 seconds for the
target host's plugin catalog to settle on cold launch, runs registered
`client.onNotificationOpen` handlers with caught error isolation, and falls back
to declarative `open` (`agent`, `workspace`, `screen`) or the host root route.

See [agent targets and deferred opens](expo-router.md#agent-targets) for route
ownership and workspace recovery. Per-device notification preferences
(`@getpaseo/protocol/notification-preferences`) sync with mobile push tokens via
`register_push_token` (gated on `server_info.features.pushNotificationPreferences`)
so the daemon filters Expo pushes per token, while desktop and web clients filter
in-app OS notifications locally before calling `sendOsNotification`. Notification
generation and presence remain daemon concerns.

`hidePreviews` is one of those preferences. When it is on, the daemon strips
previews and paths from that token's push at `packages/server/src/server/push/`
and keeps only the routing IDs above. Older daemons ignore it, so the app warns
when a connected host lacks `server_info.features.pushNotificationHidePreviews`.

## Native delivery

Keep the router instance at module scope. Android's `singleTask` Activity can
finish on Back while its JS context remains alive. A React ref is lost when the
root remounts; process-local handled IDs must survive that remount.

Clear `lastNotificationResponse` after dispatch. Reading a launch response does
not acknowledge it. Without clearing it, a later Activity launch can reopen the
old agent.

With expo-notifications 57, Android also replays its pending response list to
new native listeners. Clearing the last response does not drain that list.
Deduplication covers listener registration within one JS context. A development
JS reload creates another context and can replay a cold-launch response; do not
add persisted handled IDs to compensate. Recheck this limitation when upgrading
expo-notifications.

iOS drains pending responses when its delegate first handles them. Push data
read by Expo arrives under `userInfo.body`; simulator payloads must match:

```json
{
  "aps": { "alert": { "title": "Agent finished", "body": "Open the agent" }, "sound": "default" },
  "body": {
    "serverId": "host",
    "workspaceId": "workspace",
    "agentId": "agent",
    "reason": "finished"
  }
}
```

An Android FCM launch intent needs `google.message_id` and a JSON `body` extra.
An arbitrary Activity launch with data extras does not exercise Expo's FCM path.

Foreground pushes remain in Notification Center without a banner or sound.
This preserves notifications sent with stale presence information.

Native clients have no DOM events, so presence comes from `@/hooks/native-user-activity`: touches on the root `GestureHandlerRootView` and edits in the native `EditingTextInput` refresh `lastActivityAt`. Touches inside a native `Modal` open a separate window and do not reach the root.

## Startup and verification

Wait for the root navigator, host registry, remembered selection, and startup
redirects before handing off a tap. A compact agent route must demand the host's
directory itself; its sidebar can be closed for the entire cold launch.

Verify warm and cold taps, stale and missing workspace hints, two distinct taps,
and Android Back followed by launcher reopen or a different notification tap. Check the focused tab and every
workspace's saved layout, since a foreign pinned tab survives navigation.
Use the daemon's payload shape on both iOS and Android; a browser event alone
does not test native replay or acknowledgement.

Existing foreign pins belong to the reconciliation fix in
[#6900](https://github.com/getpaseo/paseo/issues/6900). Desktop main-process window
selection is tracked separately in
[#6875](https://github.com/getpaseo/paseo/issues/6875).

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
