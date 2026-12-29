# Markdown rendering

All Markdown surfaces use one engine, `MarkdownRenderer`. Callers supply Markdown and, when needed, its file location. Source adaptation and renderer configuration stay in `components/markdown`.

## Invariants

- A completed message is one text view, so selection crosses blocks. Keep it in one row.
- Blocks are separated by one gap, `density.blockGap`. Change the gap. Do not give a block type its own margins.
- Both engines reparse the whole `markdown` prop on each update. A streaming reply must seal closed blocks and grow only a tail, or it gets quadratic.
- Web caps automatic assistant Markdown rendering before parsing at 32,000 UTF-16 code units by default, cut at a grapheme boundary, or the positive limit configured in Settings → Chat & panes (`/settings/chat`); native renders the complete message. The cap guards against oversized Markdown trees crashing the web renderer, and leaving it off can expose the same pressure. It limits automatic rendering only: `Show full response` and Find render the full source through the same renderer, so it is not a memory ceiling. User prompts clip rendered height instead; clipping an assistant reply would not reduce its Markdown parsing cost.
- On web, a row must have content in its first commit, or list measurement breaks. Preload the WASM parser or gate on `useMarkdownParserReady()`.
- Workspace images are read over session RPC. Relay, SSH and local sockets expose no HTTP endpoint. Each mounted renderer owns its image acquisition identity, so a later reply reads a rewritten path again while the earlier mounted reply retains its snapshot; image taps open the attachment lightbox and HTTP(S) images pass through unchanged.
- A held web selection owns the viewport: new streamed text does not scroll the timeline, and the web virtualizer keeps the selected history interval mounted so the selection and its copy survive edge scrolling. The browser owns the edge scroll itself. The web scroll frame explicitly allows text selection; inheriting the panel chrome’s selection suppression prevents Firefox from scrolling a held selection. During a mouse selection drag, editable fields temporarily ignore hit testing so crossing the composer cannot discard the chat range. Composer toolbar and shortcut labels do not participate in text selection, so they do not get copied with the message. Release, cancellation, blur, hiding the document or deactivating the chat removes that guard; clearing the selection releases the retained rows.
- Streaming calls `stabilizeStreamingMarkdown` in `components/markdown/streaming-stabilize.ts` (re-exported by `streaming.ts`) to close unfinished inline constructs (code spans, emphasis, strikethrough, links) and withhold incomplete block prefixes (headings, Setext underlines after paragraphs, list/task markers, empty quotes and admonitions, opening and partial closing code fences, unconfirmed tables, images and HTML tags/comments) before `prepareMarkdownSource` runs. Incomplete links render with link styling through `PENDING_MARKDOWN_LINK` without becoming interactive anchors or opening link actions until their destination closes. Find and scroll-to-message address source message ids; selection-copy understands semantic HTML and the web code component's copy metadata.
- Selection copy distinguishes links Paseo recognized in the text (paths, forge references, code spans) from links in the Markdown. Plain-text paste carries them as the text the reply showed, and rich paste keeps them as links only when they point to an `http` or `https` URL. Authored links and parser autolinks such as a bare `www.example.com` copy as links.
- Keep native link variants color-only. Other styles stop paths from wrapping.

## Native selection limits

- Selection stops at a Mermaid diagram. A diagram in a list or quote renders outside it until the library has a native block renderer.
- iOS table cells are not selectable. Android selects within one cell.
- A raster image at the start of a paragraph becomes a block on native, even with text after it. Only a native library change and a new app build can fix it.

## The fork

`packages/react-native-enriched-markdown` is our unpublished fork of [enriched-markdown](https://github.com/software-mansion/enriched-markdown). Keep the package name, because autolinking, Gradle and CocoaPods use it.

- Metro, Vitest and TypeScript load `lib/`, not `src/`. A JavaScript change edits both.
- Codegen output (`android/generated`, `ios/generated`) is checked in. Regenerate both after a spec change.
- The web WASM parser is checked in, under `src/web/wasm` and `lib/module/web/wasm`. After a parser change, rebuild it with `cpp/wasm/build.sh`, `OUT_DIR` set to `src/web/wasm`, in `emscripten/emsdk:4.0.10`, with `-s GROWABLE_ARRAYBUFFERS=0` removed. Then regenerate the `lib/module` copy.
- Do not add `packages/core` or a root `vendor/`. Upstream build scripts detect them and assume upstream's monorepo.
- CI does not build native code or run the fork's Robolectric suites. Run `npm run test:android --workspace=@getpaseo/app` for Android changes.
- Some changes are backports ([#924](https://github.com/software-mansion/enriched-markdown/pull/924), [#1012](https://github.com/software-mansion/enriched-markdown/pull/1012), [#1015](https://github.com/software-mansion/enriched-markdown/pull/1015), [#1023](https://github.com/software-mansion/enriched-markdown/pull/1023)). An upstream sync that includes one takes upstream's code.

## GPUI bridge

- Do not hash re-serialized props. `serde_json` and `folly::toJson` write floats differently, so measure and render would never share a layout.
- Do not lower the cache count limit below the number of views a chat can mount. A resize measures them all in turn.
- After touching the bridge or shadow node, run `desktop/cpp/tests/run-sanitized.sh <address|thread> <rn-gpui cmake build dir>`.

## Verification

Follow [QA](qa.md) and [mobile testing](mobile-testing.md). Check chat, file preview, plan and pull request content on iOS, Android and web. Include cross-paragraph selection, progressive streaming, a file-link tap, code copy/highlighting, quote copy (nested quote, code block in a quote, admonition, large font on native), a table and a workspace image. On iPad, repeat preview selection after opening and closing Explorer and after rotation. Check web find, selection-copy and source-message navigation after DOM changes.

Run the edge-drag cases in both engines through the existing browser runner: `E2E_BROWSER=firefox npm run test:e2e --workspace=@getpaseo/app -- assistant-selection-edge-scroll.spec.ts --grep "dragging|restores composing" --workers=1` (omit `E2E_BROWSER` for Chromium). Use the pinned Docker check environment. Dispatched blur/cancel tests verify guard cleanup only; actual OS and attended browser behavior still need acceptance.
