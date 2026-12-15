import { appendFileSync } from 'node:fs';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { CURSOR_MARKER, isKeyRelease, isKeyRepeat, matchesKey, renderFakeCursor, visibleWidth } from '@earendil-works/pi-tui';
import { BandEditor } from '../../src/composer/native-editor.ts';

const SUGGESTION = '请检查合成改动并重新审阅当前本地夹具';
const EMPTY_CURSOR = CURSOR_MARKER + renderFakeCursor(' ');

export default function (pi: ExtensionAPI) {
  const path = process.env.PI_PREDICTION_PROBE_LOG;
  if (!path) throw new Error('缺少 Ghost 探针日志路径');
  const log = (event: string, data: object = {}) => appendFileSync(path, JSON.stringify({ event, ...data }) + '\n');
  let arm: (() => void) | undefined;
  let inputState = '';
  pi.on('session_start', (_event, ctx) => {
    ctx.ui.setEditorComponent((tui, theme, keys) => {
      class GhostProbeEditor extends BandEditor {
        private offered = false;
        private visibleAt: { width: number; height: number; padding: number } | undefined;

        offer(): void {
          this.offered = true;
          this.visibleAt = undefined;
          tui.requestRender();
        }

        override setText(text: string): void {
          this.offered = false;
          this.visibleAt = undefined;
          super.setText(text);
        }

        override handleInput(data: string): void {
          const right = matchesKey(data, 'right') && !isKeyRepeat(data) && !isKeyRelease(data);
          const proof = this.visibleAt;
          const accept = right && this.offered && this.focused && this.getText() === '' && !this.isShowingAutocomplete() &&
            proof?.width === tui.terminal.columns && proof.height === tui.terminal.rows && proof.padding === this.getPaddingX();
          this.visibleAt = undefined;
          this.offered = false;
          if (accept) {
            this.setText(SUGGESTION);
            tui.requestRender();
          } else {
            super.handleInput(data);
          }
          log('ghost-input', { key: Buffer.from(data).toString('hex'), right, accepted: accept, text: this.getText() });
        }

        override render(width: number): string[] {
          const rows = super.render(width);
          const frame = this.getFrame();
          const input = frame?.mapping.findIndex((item) => item.kind === 'input') ?? -1;
          const nativeRow = rows[input] ?? '';
          const mark = nativeRow.indexOf(EMPTY_CURSOR);
          const padding = this.getPaddingX();
          this.visibleAt = undefined;
          if (!this.focused) this.offered = false;
          if (this.offered && this.focused && !this.getText() && !this.isShowingAutocomplete() && mark >= 0 &&
            frame?.mapping.filter((item) => item.kind === 'input').length === 1) {
            const start = mark + EMPTY_CURSOR.length;
            const tail = nativeRow.slice(start);
            const columns = visibleWidth(SUGGESTION);
            if (/^ *$/.test(tail) && tail.length >= columns + padding) {
              const overlaid = nativeRow.slice(0, start) + ctx.ui.theme.fg('dim', SUGGESTION) + tail.slice(columns);
              if (visibleWidth(overlaid) === visibleWidth(nativeRow)) {
                rows[input] = overlaid;
                this.visibleAt = { width, height: tui.terminal.rows, padding };
              }
            }
          }
          const state = {
            width, text: this.getText(), offered: this.offered, visible: this.visibleAt !== undefined, focused: this.focused,
            rows: rows.length, widthPreserved: visibleWidth(rows[input] ?? '') === visibleWidth(nativeRow),
            cursorColumn: mark < 0 ? null : visibleWidth(nativeRow.slice(0, mark)),
          };
          const key = JSON.stringify(state);
          if (key !== inputState) {
            inputState = key;
            log('ghost-frame', state);
          }
          return rows;
        }
      }
      const editor = new GhostProbeEditor(tui, theme, keys, {
        renderTitle: () => 'GHOST_PROBE', renderBands: () => ({ status: 'GHOST_PROBE_STATUS' }),
        prefix: () => '> ', ascii: () => true,
      });
      arm = () => editor.offer();
      return editor;
    });
  });
  pi.on('session_shutdown', () => { arm = undefined; });
  pi.registerCommand('probe-ghost', {
    description: 'Show a synthetic candidate in the test editor',
    async handler() { arm?.(); },
  });
  pi.registerCommand('probe-ghost-host', {
    description: 'Replace the candidate with a native host draft',
    async handler(_args, ctx) {
      arm?.();
      ctx.ui.setEditorText('主机草稿');
    },
  });
  pi.registerCommand('probe-ghost-overlay', {
    description: 'Observe Right while an overlay owns focus',
    async handler(_args, ctx) {
      arm?.();
      await ctx.ui.custom<void>((_tui, _theme, _keys, done) => ({
        render: () => ['GHOST_PROBE_OVERLAY'], invalidate() {}, focused: false,
        handleInput(data: string) {
          log('ghost-overlay-input', { right: matchesKey(data, 'right'), text: ctx.ui.getEditorText() });
          if (matchesKey(data, 'escape')) done();
        },
      }), { overlay: true });
    },
  });
}
