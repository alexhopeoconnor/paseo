# Workstation 0.21.5

This guide covers the Linux amd64 release `0.21.5-workstation.6`. The package
was built from `74b8500b8eeae1128ae992f380ab681ab0c09099` on upstream
0.21.5. See the [maintenance ledger](upstream-maintenance.md) for the selected
backports and the [dependency guide](workstation-dependencies.md) for package checks.

## Draft images and provider switches

Wait for the image thumbnail before reloading. While the draft reference is
being saved, the composer shows the pending image with a spinner. If saving
fails, leave the draft open and address the storage error before reloading.
An attachment marked Chat history uses the previous conversation as context.
Open the attachment to inspect it. Its collapsed label omits protocol markup.

## Projects on several hosts

In a host's project settings, search for another copy of the project. Matches by name
or path are suggestions. Check the host and root on each row before selecting it.
Use the action in **Project grouping** to link or unlink the selected rows. That action
takes effect immediately. The separate Save button writes the project configuration.

Each host keeps its own files, agents and workspaces. Connecting two empty projects
therefore creates zero workspaces. An empty host is distinct from one whose workspaces
are still loading or unavailable. Use the workspace action on the desired host and
check the destination and profile before creating anything. Other copies of the
project stay outside the explicit group until selected. If the outcome of a grouping
operation is uncertain, inspect its existing operation and refresh the affected hosts
before attempting another change.

The sidebar's Project filter controls which projects are visible in both project
and status views. Clearing a selected group also clears any previously selected
individual members. Choosing All projects leaves grouping unchanged.

## Z.ai Coding Plan

The bundled `zai-usage-source` reads the active OpenCode 2 `zai-coding-plan` key at
refresh time. Keep using the existing OpenCode login. The usage plugin does not create
a second credential store. A remote OpenCode server, a different integration or an
unsupported login type cannot establish this account's credit limits. Existing
`Z_AI_API_KEY`, `ZAI_API_KEY`, `GLM_API_KEY` and GLM agent file discovery remain
available for local accounts. Do not put keys in usage settings or evidence.

For hosts using a single verified account, operators can set the same nonsecret
`ZAI_USAGE_ACCOUNT` value in each daemon environment, for example
`ZAI_USAGE_ACCOUNT=workstation-plan`. Use 1–64 letters, digits, dots, underscores or
hyphens. This explicitly associates only the default OpenCode store's Coding Plan
login. Choose a different value for a different account. Review the association after
any account change. Identical paths alone do not establish shared ownership.

Open Usage on the host, or find the report ID and refresh that report with the CLI.

```sh
paseo usage ls --json
paseo usage inspect <report-id> --json --refresh
```

Read the five-hour and weekly balances separately. Both limits apply at once.
A second host using the same plan provides another observation of the same credits.
Never add the windows or the host readings. The provider's reported credit balance
can differ from capacity minus consumed credits because of rounding. A reset time
appears only when supplied. The plan name can be missing even with good quota data.

For monitoring, check the last successful fetch time, refresh errors or deferral and
the presence of each usable window and balance. A cached reading can survive a failed
refresh. A missing value is unknown. The quota endpoint is an observed service response
and its schema can change. Review any new limit types before relying on them.

## Messages, tabs and recovery

Codex follow-ups can arrive while the initial request is still running.
The provider adapter matches each echo to its submission so an accepted
follow-up appears once in history, even when two follow-ups have the same
text. If delivery is uncertain, check the stored conversation before retrying.

A pending draft has its own submission identity. Reopening it and starting a fresh
occurrence are different actions. If a required image is unreadable, resolve it
explicitly before sending. An uncertain delivery needs inspection before retrying.
Changing the selected provider while an earlier submission finishes should preserve
the newer choice.

Adding or removing an attachment starts a checkpoint immediately, including pending
text. Closing the browser while storage is blocked or a write is still in flight can
still interrupt that write. Keep the page open if it reports a storage error.

Recently closed tabs can be reopened where recovery is possible. Dirty editors keep
their close safeguards. Closing a child tab affects its local visibility. Bulk archive
results are applied per confirmed item. A killed terminal or discarded draft cannot be
recovered by reopening tabs. Workspace archive undo is separate. During a close,
the tab stays reserved through confirmation so an earlier daemon notification
cannot remove it before the recovery entry is recorded.

For packaged use pair Overview 0.12.9 with this core. On a workstation with the
editor integration use Codium 0.4.6 and bridge 0.2.0. Before rollback, preserve and
verify a stopped copy of post-upgrade state. Restore the verified pre-upgrade snapshot
with its original core and compatible companion policies. Reconcile newer work
separately without automatically replaying messages.
