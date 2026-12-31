# Changelog

## 0.8.3 — 2026-12-31

- Rebind Local file references transferred to a replacement editor by `setText()` so `/prompt-ui preset` switches do not duplicate submitted references.
- Keep Undo states coherent after text-file marker deletion and prevent discarded/failed markers from being restored as submittable literal tokens.
- Protect literal `[paste #N ...]` text from Pi native paste-marker expansion in Editable/Wrapped/Inline modes.
- Prevent same-chunk trailing Enter/Esc from being replayed as editor input after menu selection; queue printable keys even when the paste menu overlay is focused.
- Sanitize Tab and C0/C1/bidi control characters in Local file preview cards without changing saved file bytes.
- Allow `/prompt-attach discard-unconfirmed` in paste-only mode and document Pi public editor normalization and literal-token protections.
- Test suite: 953 unit tests (1 skipped).

## 0.8.2 — 2026-12-31

- Reject legacy `/prompt-attach send` and editor pure-image send before snapshot reservation whenever any Local file attachment exists, preserving the draft and all attachments and guiding the user to submit via Enter.
- Pass paste-specific compact help through `ChoiceListView.compactHelp` and require `@jackice/pi-ui ^0.11.13` so generic UI components stay free of paste business wording.
- Align the producer-side 2048-byte UTF-8 path contract with the Sources `file://` URI encoding allowance through a shared long-path fixture.
- Test suite: 947 unit tests (1 skipped).

## 0.8.0 — 2026-12-30

- Add long-text paste handling with configurable 50-line / 8192-byte threshold and a four-mode menu: wrapped block, local file, inline collapsed native paste, and editable full text. Esc always falls back to inline; Enter only confirms the menu.
- Route text pastes through the existing single MediaPasteParser with a `text-paste` event, scoped `pasteToEditor` bypass guard, session/editor checks, and a bounded 4-frame / 8 MiB FIFO.
- Add controlled local paste files under agentDir with atomic publish, 0700/0600 permissions, reference serialization, sha256 verification, text-file markers, bounded previews, and non-image submission/evidence handling.
- Extend attachment snapshots and evidence with `pi-prompt.pastes` version 1 metadata while leaving `pi-prompt.attachments` unchanged; add mixed media/text tests and real Pi PTY coverage.
- Harden paste lifecycle: keep Applying in FIFO scheduling, block Enter/Alt+Enter during Applying, fall back Inline on menu failure, restore rejected drafts from fully expanded inline text with remapped markers and cursor, merge concurrent new drafts without overwriting them during async validation, validate controlled store ancestors and non-regular files, enforce complete single-block references and the 64 KiB evidence budget, and keep text-file cards visible in mixed no-graphics layouts.
- Test suite: 939 unit tests (1 skipped).

## 0.8.1 — 2026-12-30

- Collapse sent Wrapped blocks in TUI transcript display via a user-only Markdown transformer while keeping persisted messages and model input unchanged.
- Anchor the paste mode menu bottom-center above the composer, size it from available rows after bottom margin, and shrink margin at tiny heights.
- Ensure Wrapped boundaries stay on independent lines around existing prefix/suffix text, including mixed and consecutive wrapped blocks.
- Preserve blank lines in Wrapped display summaries by using the canonical body statistic without double-trimming trailing newlines.
- Test suite: 945 unit tests (1 skipped).

## 0.7.1 — 2026-12-29

- Allow a failed or empty per-frame extraction to fall back to the remaining valid video frames, reporting the actual frame count while still failing when no valid frame remains. Keep cancellation, timeout, source-change, budget, tool-missing, and process-cleanup failures global.
- Bound child pipe closure after process exit so descendants outside the process group cannot keep video preparation pending indefinitely.
- Clarify media attachment documentation for partial-frame degradation, follow-up/steer blocking, and attachment evidence timing.

## 0.7.0 — 2026-12-29

- Add a synchronous attachment submission gate in front of native editor submission. Failed, preparing, reserved, non-vision, busy, and follow-up attachment submissions are refused before the host clears the draft, preserving text, cursor, labels, expanded paste, Undo, and attachments.
- Preserve extension shortcut, autocomplete, slash command, bracketed paste, keybinding rebinding, and IME behavior. Ignore Kitty keyboard release events and reject runtime native preset switches while attachments are enabled.
- Write identity-bound `pi-prompt.attachments` custom entries on `assistant` `message_start` after the user message is persisted. Mapping failures fall back to anonymous sources; evidence write failures are diagnosed without resending.
- Update video contact sheets to midpoint-seek thumbnails with bounded workers and process-group cleanup, and include third-party notices.

## 0.6.3 — 2026-12-17

- Insert identity-bound attachment labels at the editor cursor. Backspace/Delete removes the entire label and its image without the previous empty-editor selection mode; handwritten labels remain ordinary text.
- Strip attachment labels from native text, follow-up, and autocomplete submissions. Allow image-only Enter through one explicit image submission path, without synthetic prompt text.
- Verify real mouse positioning and deletion in official Pi 1.9.1 fullscreen mode. Regular mode supports keyboard positioning only because the host does not route mouse input there.
- Keep attachment undo restoration unsupported. Beyond the bounded 256-entry provenance window, native history may restore ordinary stale label text without restoring an image. Refuse submissions when native large-paste offsets cannot be mapped safely, preserving the draft instead of corrupting it. This release accepts these documented limitations; it does not claim unrestricted history or regular-mode mouse support.

## 0.6.2 — 2026-12-17

- Add compact, theme-aware image and video attachment cards with direct keyboard selection and deletion. Protect non-empty drafts and reserved submissions, and keep navigation within visible text-fallback items.
- Clear stale attachment selection on paste and suppress repeated legacy Backspace/Delete events from long-pressing into multiple deletions.

## 0.6.1 — 2026-12-16

- Import media from explicit terminal paste boundaries and native clipboard insertion into the pending attachment list without replacing the existing draft. Preserve ordinary text, mixed input, Bash input, and rejected imports.
- Recognize genuine Ghostty clients reporting xterm-256color by checking their same-TTY process ancestry, without trusting inherited TERM_PROGRAM alone or changing terminal settings.
- Send owned-image deletion before the old widget is removed during reload, and preserve immediate native Escape handling.
- Keep video opt-in and retain the existing image submission, resource limits, and conservative terminal fallback rules.

## 0.6.0 — 2026-12-16

- Add session-local image attachments with stable labels, bounded preparation, and `add/list/remove/clear/retry/status` commands.
- Append ready attachments to native text submissions without duplicating messages. Support explicit image-only `send`; retain unconfirmed batches without automatic retries and require confirmation before discarding them.
- Show budgeted thumbnails above the editor in verified Ghostty/tmux environments, with responsive layout, text fallback, and owned-image cleanup on removal, reload, session changes, and normal exit.
- Add default-off video Contact Sheets: FFmpeg generates one 960×360 PNG from six uniformly sampled frames, with cancellation, timeouts, and temporary-resource cleanup. Audio and unsampled moments are not included.
- Validate the release on official Pi 1.9.1. Native clipboard auto-preview, empty-Enter image submission, and native historical image cards are not supported. External terminal-state changes have a detection window; abrupt termination and unobserved shutdown paths remain best-effort.

## 0.5.3

- Pin each prediction ledger file's device and inode after its first durable write. Reject later appends if the file was rotated or replaced, preventing terminal events from being written without their original request start.

## 0.5.2

- Resolve the configured agent directory to its real path before opening the prediction ledger, supporting symlinked agent directories without relaxing descendant symlink checks or private file permissions.
- Pin the resolved directory for each ledger instance so retargeting an entry symlink cannot redirect an active ledger.

## 0.5.1

- Remove fixed Pi version and model allowlists for opt-in predictions. Keep public capability checks, current-model identity validation, default-off configuration, isolated requests and existing safety limits.
- Unverified hosts and models are available for user testing only; this change does not claim compatibility or quality acceptance for every combination.

## 0.5.0

- Enable opt-in predictions for Pi 1.9.1 with deepseek/deepseek-flash only, at the user's explicit request for self-testing. Quality gates remain failed (15/22 positive, 6/8 negative); this release does not claim quality acceptance. Predictions remain disabled by default and may consume additional provider quota.
- Keep the known Pi 1.9.1 extremely narrow viewport crash limitation documented; no global host patch is installed.

- 新增默认关闭的 `composerPredictions.enabled` 配置；非法预测字段仅关闭预测并提示配置路径。
- 接入 OMP 风格单候选灰字：前缀续显、Tab/Right 补完整后缀、原生撤销与补全优先，窄屏裁剪显示；新增独立安全计量日志。仅授权的 DeepSeek 组合允许显式启用试用。
- 配置重载遇到硬错误时单独关闭预测，不再保留旧的启用状态；其它配置继续沿用原策略。`/prompt-ui status` 显示预测关闭或尚不支持。
- 修正下一步补全与消息指标共存时始终跳过的问题：仅允许紧邻且绑定同一回复的已知指标记录，继续拒绝未知叶子和额外条目链，指标内容不进入预测上下文。

## 0.4.3

- Use `@jackice/pi-ui ^0.11.6` so Pi installations keep one UI copy instead of nesting an older one under the status band.

## 0.4.2

- Show the conversation timer in the leading status-band slot in place of the brand while a run is active, and restore the brand at settlement; no frozen timer remains.

## 0.4.1

- Move the conversation timer into the leading status-band segment, before the brand, matching OMP's position instead of the activity/title row.

## 0.4.0

- Show an elapsed conversation timer beside native activity in `band` and `borderless`. It includes retry, compaction, approval and queue waits, freezes when the run settles, and can be disabled with `conversationTimer.enabled`.

## 0.3.1

- Use `@jackice/pi-ui ^0.10.1` so Pi installations keep one UI copy.

## 0.3.0

- Name an unnamed session from the first eligible input received by an idle Pi TUI. The title uses Pi's native name API and requires no model request. Set `sessionTitle.autoName` to `false` to disable it.
- Preserve manual names visible in the current Pi instance. Input acceptance and cross-process name changes follow Pi's native behavior.

## 0.2.2

- Show only Pi's native session name in the right-aligned title. Unnamed sessions and names that are empty after cleaning leave the right side blank instead of falling back to the working directory or the brand text.
- Clean the title locally: terminal escape sequences (CSI, OSC, DCS, SOS, PM, APC, including unclosed ones), C0/C1 control characters, and bidi control characters are removed, while zero-width joiners, variation selectors, and combining marks survive. Titles are truncated by grapheme cluster to the free columns before coloring, with the ellipsis counted.
- Re-read the name from the current session manager on start, switch, and resume, and ignore delayed `session_info_changed` events from a previous session.
- Require Pi 1.7.0 for development and `@jackice/pi-ui` 0.9.0 at runtime.
- Automatic session naming remains unavailable: the Pi 1.7.0 contract still cannot tie an accepted, persisted interactive message to a stable input ID.

## 0.2.1

- Keep the session title or working directory right-aligned when idle. Activity stays on the left and takes priority in narrow terminals.

## 0.2.0

- Stack Pi's native activity indicator, session title, and configurable status above the editor in both `band` and `borderless`.
- Remove the fixed blank row below single-line input. The native footer, when selected, starts immediately below it.
- Keep only `footerMode: "native"` and `"none"`. Existing `hidden`, `inline`, `compact`, and `replace` settings need an explicit [migration](docs/migration.md).
- Merge `metaSegments` into the band and use `detailSegments` for an optional, deduplicated line above the input.

## 0.1.3

- In `footerMode=inline`, the meta row falls back to Pi's footer branch and starts the async Git provider when `metaSegments` contains `git`.
- Branch changes from the footer provider invalidate the meta cache.
- 83 tests pass; no config changes.

## 0.1.2

- Add `footerMode=inline`: zero footer plus one `metaSegments` line inside Pi's reserved editor row. The composer stays 3 rows with no blank line.
- Add `metaSegments` config with right-aligned SegmentBar rendering, priority truncation, and cost/git/session hiding rules.
- Keep `hidden` and `compact` unchanged; `inline` is the recommended no-blank mode.
- `/reload` restores the native footer in Pi 1.6.0; restart remains the safe fallback.
- Add inline config/segment/frame/editor tests; 83 tests pass.

## 0.1.1

- Add `footerMode=compact`: one custom footer line with path/branch, context, and model.
- Add `footerMode=hidden`: zero-line footer via the official empty footer component.
- Keep `footerMode=native` as the default; `/reload` restores the built-in footer in Pi 1.6.0, with restart as the safe fallback.
- Add footer rendering and config tests; 68 tests pass.

## 0.1.0

- 新增 OMP 风格单行状态带：替换原生 editor 顶边、移除底边，保留原生输入/补全/光标。
- 新增 `╰─ ` 前缀、多行续行 gutter、合并 `↑N ↓M` 滚动提示。
- 新增 `band` / `borderless` / `native` 三种 preset；默认 native footer 完整保留。
- 新增配置 schema、安全默认值、一次性诊断与 ASCII 校验。
- 新增 Session 文件 usage ledger（五类 entry，与原生 footer 同口径）、Context、live token rate、异步 Git provider。
- 新增分段：brand/model/path/git/session/context/token/cache/rate/cost/time/workflow/subagents/extension_statuses。
- 新增 `/prompt-ui status|refresh|preset`。
- 使用 `@jackice/pi-ui@^0.5.0` 的 `SegmentBar`、`InlineGauge`、`renderSeparator`。
- 真实 Pi 1.6.0 PTY 冒烟：band/borderless/native、ASCII、非法配置回退、多行滚动、preset 热切换、reload、窄/宽 resize、原生 footer A/B。
- `footerMode=replace` 仅实验：默认关闭，未完成逐字段 parity。
