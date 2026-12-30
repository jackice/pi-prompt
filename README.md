# @jackice/pi-prompt

An OMP-style composer for Pi: activity and session status above the native input, with no reserved blank line below it.

```text
Working…                                                    Session title
◷ 12s > GPT-6.2 high > ~/dev/pi-prompt > develop > 01a20bd5  2% ───── 500K
╰─ your input
```

- The example uses `footerMode: "none"`. The session title stays right-aligned when idle and during activity. Native activity appears on the left and takes priority in narrow terminals.
- While a run is active, the conversation timer takes the leading band slot in place of the brand; at settlement it disappears and the brand returns. It counts from the start of the run through retries, compaction, approval waits and queued continuation, and resets on a new run or session branch.
- Only Pi's native session name is shown. The right side stays empty until the session has a displayable name.
- `footerMode: "native"` is the default. Pi's own footer follows the input with no fixed blank row between them.
- The editor still handles the cursor, autocomplete, history, undo, paste, attachments, IME, and mouse input.

## Compatibility

| Component | Verified version |
|---|---|
| Pi | Media attachments: official 1.9.1; older status-band validation in compatibility docs |
| Node | v25.9.0 |
| `@jackice/pi-ui` | Media implementation dependency range `^0.11.6` |
| Platform | macOS arm64 (Ghostty/tmux PTY, 100×24 and 120×30) |

The extension uses Pi's public editor hooks, native activity indicator, `setEditorComponent`, `getContextUsage`, and session APIs. Only `footerMode: "none"` calls `setFooter`, to install a zero-row component. No private fields, `Reflect`, deep imports, or monkey patching.

## Installation

```bash
pi install npm:@jackice/pi-prompt
```

`@jackice/pi-ui` is a regular runtime dependency (current range `^0.11.6`) resolved by the Pi installer; Pi itself remains an open peer range. Version ranges do not mean every combination has been verified; media functionality is currently tested on official Pi 1.9.1.

## Configuration

The default config path is `${PI_CODING_AGENT_DIR:-~/.pi/agent}/pi-prompt.json`. Missing or invalid config falls back to safe defaults and reports the errors once.

```json
{
  "enabled": true,
  "shape": "band",
  "separator": "ascii",
  "transparent": true,
  "icons": "unicode",
  "prefix": "╰─ ",
  "brand": { "text": "φ" },
  "sessionTitle": { "autoName": true },
  "conversationTimer": { "enabled": true },
  "composerPredictions": { "enabled": false },
  "paste": { "enabled": true, "menuThresholdLines": 50, "menuThresholdBytes": 8192 },
  "footerMode": "native",
  "segments": {
    "left": ["brand", "model"],
    "right": ["token_rate"]
  },
  "metaSegments": [],
  "detailSegments": [],
  "context": { "enabled": true, "style": "embedded", "warning": 70, "critical": 90 },
  "git": {
    "enabled": false,
    "dirty": true,
    "ttlMs": 5000,
    "refresh": "event",
    "pollIntervalMs": 10000
  },
  "clock": { "enabled": false },
  "cost": { "enabled": false }
}
```

 - `shape`: `band` and `borderless` use the same stacked layout with different input prefixes. `native` leaves the Pi editor unchanged; `footerMode` is independent.
- `paste`: long plain-text pastes reaching 50 normalized lines or 8192 UTF-8 bytes open a four-mode menu; invalid values fall back independently to these defaults with a warning. `shape=native` and non-TUI modes keep native paste behavior.
- `conversationTimer.enabled`: defaults to `true` for the `band` and `borderless` editors. Set it to `false` and reload Pi to hide it. It is separate from the optional `elapsed` status segment, which reflects response timing.
- `footerMode`: `native` keeps Pi's built-in footer and all its fields; `none` removes it. Set `none` to keep the input as the last row when no completion menu or other extension widget is open. After changing this setting, use `/reload` in Pi 1.7.0 or restart Pi.
- `segments.left` and `segments.right` select the main status band's fields. With `footerMode: "none"`, `metaSegments` merges fields into that band, and `detailSegments` puts fields on a separate line above the input. The detail line is omitted when none of its fields can be displayed. A field appears once: explicitly placed main-band fields take priority, then detail fields, then metadata.
- With `icons=ascii`, the prefix and brand must be ASCII; separators and the gauge use ASCII glyphs.
- The Git provider starts only when a `git` segment is in use or `git.enabled` is `true`.

 ### Long text paste (0.8.0)

When a plain-text paste reaches `paste.menuThresholdLines` (default 50) or `paste.menuThresholdBytes` (default 8192), the band/borderless editor opens a single-frame menu: **Attach as a wrapped block**, **Attach as local file**, **Paste inline**, or **Insert as editable text**. Default is wrapped; Esc always falls back to inline. Enter only confirms the menu, and new pastes during an open menu enter a bounded 4-frame / 8 MiB FIFO. Media paths keep the existing media attachment path; `shape=native`, RPC, print, and JSON modes do not open the menu.

- Wrapped uses random non-XML boundary lines and does not entity-escape the original text. Inline and Editable keep the original text; Wrapped/Inline use Pi's native collapsed paste, Editable inserts the full text and Undo restores the previous draft.
- Local file writes the original UTF-8 text to `<agentDir>/attachments/pastes/<sha256(sessionId)>/<uuid>.md` with 0700/0600 permissions, 8 MiB per file and 32 files per draft. It creates one stable marker plus a unique reference; text files never enter `Image[]`, the vision gate, or Kitty image preview.
- Submitted file references are verified before submission and recorded in a `pi-prompt.pastes` version 1 custom entry only after the persisted user message contains the exact reference. Failures are diagnosed without resending. Existing image/video protocol is unchanged.
- Retention: submitted files are immutable and retained until explicit user cleanup; drafts and crash leftovers are not auto-deleted. Disabling the menu (`paste.enabled=false`) restores the previous input path.

See [paste UI contract](docs/paste-ui-contract.md).

### Image attachments and optional video contact sheets (0.6.0)

`/prompt-attach add "<path>"` imports images; `list/remove/clear/retry/status` manage session-local drafts. Plain-text Enter preserves the original text and native images and appends the ready attachments; use `/prompt-attach send` for images only. Attachments are released only when a persisted session record can be uniquely attributed. In an unconfirmed state, attachments are retained without automatic resend; `discard-unconfirmed` discards the local copies after explicit confirmation.

Attachment management is enabled by default; set `attachments.enabled=false` to disable it. Video is disabled by default. Explicitly enable `attachments.video.enabled=true` and install FFmpeg/ffprobe to sample six frames evenly into one 960×360 PNG by default; the image contains no audio or full video and may miss unsampled moments.

**Version 0.6.0 supports thumbnails in verified Ghostty/tmux environments and conservatively falls back to text elsewhere; production-entry and installed-package acceptance are complete.** Native Ctrl+V auto-preview, large native-history images, and sending images directly from an empty editor with Enter are not supported. Post-processing extensions that strip or replace images are unsupported; retaining attachments does not guarantee blocking text-only sends. Session/branch switches, reload, and exit discard unsent drafts. Read [media attachments](docs/media-attachments.md) before use for model capabilities, resource budgets, unconfirmed recovery, and video configuration.

### Composer predictions (0.5.0 opt-in trial)

`composerPredictions.enabled` is disabled by default and accepts only explicit boolean values. Invalid fields disable predictions and report configuration errors; loading another hard error also disables predictions separately, while other fields keep the last valid configuration as before and do not inherit stale prediction enablement.

Single-candidate gray text, prefix continuation, and independent request metering are implemented. When the draft is a strict single-line prefix of the suggestion and the cursor is at the end, Tab/Right inserts only the complete remaining suffix; native completion takes priority, Enter submits the real draft, and undo restores the pre-accept prefix. When gray text is partially visible on narrow screens, the full suffix can still be accepted; if it is completely invisible, or Pi has detected a size change but the new frame has not been drawn yet, keys are passed back to the native editor. Hiding gray text while a CJK IME is composing is not guaranteed; composition is handled by the terminal/OS.

**Version 0.5.1 no longer pins a fixed Pi version or model allowlist; availability is determined by public host capabilities and does not imply every combination is verified or quality-accepted.** Select the current model and set `"composerPredictions": { "enabled": true }`, then reload extensions. It sends a small amount of recent conversation to the current provider through Pi's existing authentication, which may add requests and cost; it is disabled by default and makes zero prediction requests when off. It remains off when the public registry streaming interface is unavailable, outside TUI mode, or when provenance cannot be verified; different models may abstain, error, or generate inaccurate suggestions.

Known limits: on the latest development set, positives are 15/22 and negative abstentions 6/8, below the gate; suggestions may repeat an answered question, mix roles, or be inaccurate—always review before accepting, and only Enter submits. Official Pi 1.9.1 may crash when accepting wide characters in extremely narrow viewports; avoid that case. Usage without a proven source of DeepSeek measurements is recorded as unknown and is not treated as free or zero usage. This release was explicitly accepted by the user with these limits; it is not a quality sign-off.

`/prompt-ui status` shows off, unsupported, or running/blocked/ledger-error states, plus logical requests, known/unknown usage, and provider call counts; unobserved physical requests and internal retries are unknown. Independent logs live under agentDir at `pi-prompt/prediction-usage/` and contain no conversation or candidate text. Unknown historical provenance is conservatively skipped rather than guessed from roles or identical text.

When coexisting with the metrics extension, only a single known metrics record immediately adjacent to that assistant and precisely bound to the same reply is treated as metadata; metrics content is not included in predictions. Other new messages, unknown custom entries, or branch changes still revoke eligibility and never retroactively guess an older assistant message.

### Session names

The first eligible task received by an idle Pi TUI can set a short native session name. pi-prompt extracts a line locally and uses no model requests or extra tokens. Greetings, commands, queued inputs, extension and RPC inputs, and `--no-session` are skipped. A TUI startup prompt can qualify when Pi reports it as interactive. An earlier input hook can change the text used for the title.

An existing name visible to the active Pi instance takes priority. Use `/name <name>` to override an automatic name. Name changes through the selector or another Pi process follow Pi's own behavior. A title may be set before an input is accepted or saved. When a new session is saved, its native name is available in the session selector and terminal title.

The title is limited to 48 terminal columns. Common credential patterns are excluded within the inspected input window. Other input text can become a saved title. Set `"sessionTitle": { "autoName": false }` and reload or restart Pi to disable future automatic naming. Existing names remain available.

### Upgrading from 0.1.x

Before updating, replace removed `footerMode` values with `"none"`:

| Old value | Settings to preserve the information you want |
|---|---|
| `hidden` | Set `metaSegments` to `[]` if the old config specified it. The old `hidden` mode ignored this list. |
| `inline` | Keep `metaSegments`. If it was implicit, set `["path", "git", "session", "cost"]`. |
| `compact` | Set `metaSegments` to `["path", "git", "session", "token_in", "token_out", "cache_read", "cache_write", "cost"]`. Model and context are already in the default band. |
| `replace` | Use the recipe below for the old defaults. Keep your existing explicit segment and status-key overrides where needed. |

For `replace` with no custom field overrides:

```json
{
  "footerMode": "none",
  "metaSegments": ["path", "git", "session", "workflow", "subagents", "extension_statuses"],
  "detailSegments": ["token_in", "token_out", "cache_read", "cache_write", "cost"],
  "extensionStatusKeys": { "workflow": "jackice:workflow", "subagents": "jackice:subagents" },
  "cost": { "enabled": true }
}
```

If you already placed a field in `segments`, remove it there to move it to the detail row. Keep any explicit `cost.enabled` override.

`native` does not change. The extension warns on old values rather than silently reinterpreting them. See [migration and rollback](docs/migration.md).

### Segments

| ID | Description |
|---|---|
| `brand` | Configured brand text |
| `hostname` | Hostname clipped to 8 columns, middle-truncated |
| `model` | Model name plus thinking level |
| `path` | cwd with `~` shortening and compact/min variants |
| `git` | Branch plus dirty marker; hidden outside a repo |
| `session` | Short session ID; the title is in the top row |
| `workflow` / `subagents` | Extension statuses mapped through `extensionStatusKeys` |
| `extension_statuses` | Aggregated unmapped extension statuses |
| `token_in` / `token_out` / `token_total` | Session-file totals |
| `cache_read` / `cache_write` | Session-file totals |
| `token_rate` | Live output rate while streaming and trustworthy |
| `elapsed` | Duration of the current response |
| `cost` | `$` for provider-billed cost, `≈$` for catalog estimate |
| `time` | Clock; requires explicit config or `clock.enabled` |

`context` is not a left/right segment ID. It is the elastic center gauge.

## Commands

- `/prompt-ui status`: current owner, editor preset, footer mode, config path, and data sources.
- `/prompt-ui refresh`: refresh state and Git on demand.
- `/prompt-ui preset band|native|borderless`: switch the editor at runtime without changing `footerMode`.

## Data semantics

- **title**: Pi's native session name only, read from the current session manager on start, switch, and resume. Terminal escape sequences (CSI, OSC, DCS, SOS, PM, APC, including unclosed ones), C0/C1 control characters, and bidi control characters are removed; line breaks become spaces. Zero-width joiners, variation selectors, and combining marks are preserved. The text is then truncated by grapheme cluster to the columns left of the activity indicator, with the ellipsis counted. An empty result leaves the right side blank and uncolored.
- **usage**: `session_file` scope. All persisted entries of the current session file across all branches, using the same five entry classes as the Pi 1.7.0 native footer (`usage`, assistant message, toolResult, `branch_summary`, and `compaction`). It is not an account total and not a current-branch total.
- **context**: only from `ctx.getContextUsage()`. Unknown is rendered as `?`; nothing is guessed.
- **token_rate**: accumulated output tokens for the current response divided by monotonic time. Hidden when not trustworthy.
- **git**: asynchronous `git --no-optional-locks status --porcelain=v2 -z --branch`, 2 s timeout, at most one child process plus one merged pending refresh. External changes are visible on the next event or `/prompt-ui refresh`.
- No periodic polling by default, no extra LLM requests, and no extra token usage.

## Fallback and coexistence

- For a fully native layout, set `shape: "native"` and `footerMode: "native"`.
- `/prompt-ui preset native` only reverts the editor. To restore the footer, set `footerMode: "native"` and reload or restart.
- If another extension already owns the editor, pi-prompt refuses to take over and reports it. The old Powerline and pi-prompt must not both own the active editor/footer. Installing without loading is allowed.
- Pi's native widgets (TODO, Goal, Subagent, approval) remain managed by Pi.

## Known limitations

- With `footerMode: "none"`, the configured band is not a replica of the native footer. Use `native` for fields such as CH%, subscription status, and routed model/effort.
- Real CJK IME, wide characters, and mouse selection still need manual Ghostty/tmux verification. PTY smoke tests cover normal input, multi-line drafts, scrolling, presets, reload, and narrow/wide resizes.
- Automatic session naming is not part of 0.2.2. The Pi 1.7.0 public contract cannot attribute an accepted, persisted interactive message to a stable input ID, so it stays blocked; see [compatibility](docs/compatibility.md).
- External Git changes do not trigger a refresh by themselves.
- Legacy Powerline extras such as queue, stash, sticky bash, delayed send, and welcome are not implemented.

## Development

```bash
npx vitest run
npx tsc -p tsconfig.json --noEmit
npx tsx examples/gallery.ts
npx tsx scripts/bench.ts
```

Evidence lives in `docs/implementation-status.md`, `docs/compatibility.md`, `docs/footer-parity.md`, `docs/performance.md`, and `docs/migration.md`.
