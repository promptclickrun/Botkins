# Botkins Markdown

This Expo view decorates a single multiline React Native input. Build a new native client to install it. An older binary keeps the source field and formatting commands. The mobile composer contains no web view.

The main iOS chat composer uses the native text field directly, without this view or the Aa palette. Markdown stays visible while typing and renders after sending. The decoration and shortcut checks below apply to Android chat and the smaller fields that use `MessageEditor`.

The source string and UTF-16 selections stay in the input. A plan from `desktop/src/shared/authoring.ts` holds the exact source and ranges. Native code checks the buffer before applying a plan and defers styling during marked or composing text. Only the editor's own spans or attributes are changed. The desktop textarea maps visible selections back to the same source. Neither client serializes a rendered document to save a draft or send a message.

The editor recognizes a conservative subset of Markdown. Tables stay editable as source rows and render as tables after sending. Switch to Markdown source to inspect a URL or edit hidden syntax directly. The link action switches to source and selects the destination for a selected label. Use Aa for formatting and history, or Command on Apple keyboards and Control elsewhere with B, I, K, backtick, Shift-S, Shift-M, Z, or Shift-Z. These apply bold, italic, link, code, strike, source, undo, or redo respectively.

## Why a local module

The shortcut matchers in Software Mansion's react-native-enriched-markdown 1.2.0 recognize heading and list prefixes. They do not match typed inline pairs. Paste parsing and toolbar actions alone do not establish typing behavior. Keeping the original native field also preserves the app's input ref, attachment handling and existing source-based pickers.

## Checks

From mobile, run `node --import tsx --test tests/{authoring,composer-send-touch,user-markdown,share-extension}.test.ts` and `npm run typecheck`. From desktop, run `npm run build`, then `node test/authoring-smoke.mjs`. That smoke uses the clipboard and a temporary workspace. Use an isolated display.

On a native build, check these cases with a synthetic chat.

- Type each closing delimiter one character at a time. Move the caret across a boundary, backspace, undo and redo. Compare source before and after switching chat or folding.
- Use a composing keyboard, dictation and text selection. Confirm that the candidate and caret survive ordinary typing. Check VoiceOver or TalkBack labels and focus order.
- Pick a mention, paste Markdown, attach a file and open an approval. Return to the draft and send once. Check the optimistic bubble, the restored message and Copy against the original.
- Exercise the keyboard assistant where available, the contextual strip on wide or folding layouts, and Aa on a narrow phone. Check both themes and large text.
