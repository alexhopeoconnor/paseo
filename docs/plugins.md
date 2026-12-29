# Plugins

The author contract lives in the [plugin API reference](../public-docs/reference/plugins.md). This page holds the rules for changing the plugin host.

Plugins are trusted, unsandboxed code. Server code runs with the daemon user's access, and client code runs inside the app. Never enable plugins for a user without their explicit permission.

## Ownership

The host owns the workflow. The plugin owns its contribution.

- Layout and router mechanics never enter SDK types. Expose behavior through a facade over the module that owns it.
- To add a composer or New workspace capability, extend the owning model. Never branch on the kind of composer in the host.
- Built-in and plugin file panels share one path for reading, watching and writing. Fix it there. Do not add a host-side loading gate for one panel. Built-in panels take the same `PluginFilePanelProps`; Source is the floor for unclaimed text files and highlights large native files in idle-time slices beginning around the opening line.

## SDK import boundaries

Classify every SDK export as shared, server or client before you add it.

- The package root is shared: plain data, Zod schemas and functions that run in both runtimes.
- Server entry points live under `server/`. Client entry points live under `client/`. Neither side imports the other.
- A type-only import is still a dependency. Shared types cannot refer to React, hooks, Node APIs or server contexts.
- Re-exports follow the same rules. Tree shaking does not create a boundary.
- React and client hooks are never reachable from the root or a server entry. Node and platform code is never reachable from the root.
- A forbidden import fails compilation. Never replace it with an empty stub.

When an author-facing import changes, update the public reference, migration guide, scaffold and examples. Keep the package export map and the host-provided module maps consistent.

## Archive

Archive is a local Paseo lifecycle operation, not a provider-native guarantee. A plugin observes the
committed archive/undo state and must not infer that an optional native stop or fingerprint proves
live execution. Native archive state synchronizes best-effort after the local commit. Plugins do not
get to force, delay or roll back that commit, and must not repair or wake archived work.

## Client editor capabilities

The workstation host advertises version-1 `client.capabilities` values `confirmedFileOpen`,
`workspacePanelRetention`, and `workspacePanelCloseProtection`, plus optional
`requestBoundPanelPlacement`, `workspacePanelVisibility`, `fileReveal`, and `textFilePanels`.
Check those values once when registering an integration that also supports stock clients. The
author API lives in the [file panel reference](../public-docs/reference/plugins.md#file-panels);
this page holds the host rules.

- `textFilePanels`: `files: { kind: "text" }` claims every file the host classifies as text using
  the same bounded stat that chooses a viewer, never an image or binary file. It is additive to
  `extensions` and `filenames`.
- `confirmedFileOpen`: resolve the host's hydrated catalog, file kind, and existing associations
  before constructing a tab. Picker selection has no side effects; Use confirms and Cancel
  preserves the active tab. Run `onOpen(request)` only after confirmation, before tab creation.
  `"handled"` means an existing editor was focused; `"render"` creates the selected panel. Keep
  `Component` for fallback and stock hosts, and disable mount-based forwarding when confirmed
  dispatch is supported, including rendered fallbacks. Show handler failures without silently
  selecting another viewer. Host identity is the same value as `props.host.id`, and cancellation
  must be treated as teardown and checked after asynchronous work. Repeated user opens get fresh
  request IDs; layout restoration never invokes `onOpen`, and line coordinates do not select a
  viewer. Preserve the request ID when queueing navigation; a cancellation signal may span several
  requests in one workspace and installation.
- `workspacePanelRetention`: `tab.setRetained(true)` protects a clean panel and its workspace from
  ordinary capacity and inactivity eviction. Release it with `false` in effect cleanup. Explicit
  close, surface failure, plugin replacement, and workspace deletion also release ownership; the
  protection lasts only for the current browser session, and refresh or process loss still needs
  normal recovery. Do not mark clean files modified to retain them.
- `workspacePanelCloseProtection`: `tab.setModified` remains the unsaved dot and default close
  protection. On capable hosts, `tab.setCloseProtectionResolver(resolver)` supplies fresh close
  evidence before individual or bulk close and viewer replacement. Return `false` only for known
  clean current state; `true`, failure, or a six-second timeout stays protected and requires unsaved
  confirmation. Cancel the decision if the owning panel changes while awaiting it; clear the
  resolver with `null` during teardown.
- `workspacePanelVisibility`: `tab.visible` reports whether the panel is actually on screen, not
  whether it is focused. Hidden panes, other active tabs, and covered compact sheets are not
  visible.
- `requestBoundPanelPlacement`: hosts also pass `source` (`explorer`, `search`, `chat`, `editor`,
  or `plugin`). `openPanel(id, { workspaceId, requestId })` accepts a request ID
  only while the confirmed host open is live. The host validates it, keeps the original workspace,
  source, and disposition, and reveals an existing live panel in place without moving or remounting
  it. A settled request changes no layout; never treat its ID as a durable route identity. Plugin
  panels have no source-specific side preference, so `preferred` and `main` target the main pane,
  while `side` reuses or creates the side pane only when the panel is not already open.
- `fileReveal`: `client.revealFile(...)` reveals a path in the Files tree only. It never opens or
  retargets a file tab; the confirmed dispatcher owns opening, line targets, and viewer choice.
  Explicit reveals open Explorer on Files; automatic reveals change selection only while Files is
  already visible and leave Explorer visibility, view, and focus alone. Hidden files stay hidden
  unless the preference is already on. The selection is ephemeral, cancellable, superseded by a
  later request, and expires after a bounded TTL. Pass `requestId` only while the confirmed host
  open is live; after a delayed editor success, call `revealFile` without it and use the editor
  panel's current cancellation signal. Keep the original request ID in the editor receipt for
  correlation, never as a host route identity.

## Lifecycle

- Emit hooks from the module that owns the operation, never from a client subscription.
- History replay must not fire live hooks.
- Never await a notification inside an agent mutation. The handler can prompt that agent or answer its permission, which deadlocks.
- The same applies inside an agent's lifecycle lane. An `agent.open.before` hook that awaits a write to the agent being opened waits on itself.

## Built-in plugins

A built-in can import only host modules and Node built-ins. It ships outside the desktop app archive, where no npm dependency resolves. The dist build test cannot catch this, because it resolves through the repository's `node_modules`.

## Provider protocol

Both sides ignore fields and event kinds they do not know. An input the provider must act on therefore needs a connection capability.
