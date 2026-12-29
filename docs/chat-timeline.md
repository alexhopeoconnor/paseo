# Chat timeline

Rules for expanding rows, scrolling and streaming text in the chat.

## Disclosures hold still

Expanding or collapsing anything keeps the tapped trigger at the same screen y in the first painted frame, with no animation.

- Every disclosure goes through `useDisclosureHold()`. A direct `setState` paints the expanded content over the next row for one frame on Android.
- A row remounts when it scrolls back or its container is reused. Keep open state outside the row, and decide its first painted shape in the commit that mounts it.
- The trigger can move only when the list has no scroll room for the change.

## Assistant response previews

- Web previews long assistant replies by capping Markdown source before rendering; native renders the complete reply. See [markdown rendering](markdown-renderer.md).
- **Show full response** expands the complete reply once. Manual expansion belongs to the current host, agent, timeline and preview limit: it survives row remounts and retained-tab hiding, and resets when the stream view is destroyed or that scope changes. Find temporarily renders the complete source of its selected message through the same renderer without enabling manual expansion.
- Settings → Chat & panes (`/settings/chat`) disables the preview limit or sets a different positive whole-number threshold for that browser or desktop app. Re-enabling or changing the limit clears manual expansion.
- Open `/settings/chat` directly in a browser, or `paseo://settings/chat` in the desktop app, to reach the setting without restoring the remembered workspace. A plain desktop relaunch can still restore a crashing conversation; use the direct settings link.

## Who owns the offset

One owner moves the scroll offset at a time: the end pin, the list's anchor row or the user's finger.

The keyboard owns nothing. It translates the list with the composer and never changes the list's size, padding or offset. A keyboard-sized inset commits after the motion and makes rows jump.

Do not use LegendList's `maintainScrollAtEnd`. It scrolls from JS after the mount, so new output paints below the viewport for a frame and the scroll lands short.

The native draw distance starts small and expands to 2000 px once the chat is placed. At 500 px, flinging over an expanded long turn blanked the viewport. Measure on a loaded host before lowering it.

## Scroll view corrections

`modules/paseo-scroll` subclasses React Native's scroll view on Android and iOS. Each correction, its upstream issue and its removal condition are commented in the source. iOS has no native test harness.

Delete an upstream workaround, including a LegendList patch hunk, when its fix ships.

## Streaming text

Providers deliver text in uneven lumps. A shorter daemon coalescing window only makes the lumps smaller and costs more messages, so the app paces what it renders.

- The store keeps the full text. Only the rendered slice is paced, so scroll geometry matches what you see.
- Text seen for the first time renders whole. Only growth is paced.
- Cost per delta must not grow with reply length or revealed history.
- A turn ending commits queued text before the turn status changes.
- The coalescer flushes a burst's first chunk at once, which adds a canonical timeline row. Tests on raw rows must allow for it.
- A new `StreamLayoutItem` field must be added to `areLayoutItemsEquivalent`, or rows stop being shared and re-render on every delta.
- Sum the length of every `assistant-message` element when you measure streaming. The last element changes identity during a turn.
