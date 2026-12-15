import { appendFileSync } from 'node:fs';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { CURSOR_MARKER, isKeyRelease, isKeyRepeat, matchesKey, visibleWidth,
  type TuiMouseEvent } from '@earendil-works/pi-tui';
import { BandEditor } from '../../src/composer/native-editor.ts';

export default function (pi: ExtensionAPI) {
  const path = process.env.PI_PREDICTION_PROBE_LOG!;
  const log = (event: string, data: object = {}) => appendFileSync(path, JSON.stringify({ event, ...data }) + '\n');
  let lastFrame = '';
  pi.on('session_start', (_event, ctx) => {
    ctx.ui.setEditorComponent((tui, theme, keys) => {
      class ObservedBandEditor extends BandEditor {
        override handleInput(data: string) {
          const before = this.getText();
          const beforeCursor = this.getCursor();
          const started = performance.now();
          super.handleInput(data);
          const nativeHandlerMs = performance.now() - started;
          log('input', { data: Buffer.from(data).toString('hex'), right: matchesKey(data, 'right'),
            repeat: isKeyRepeat(data), release: isKeyRelease(data), focused: this.focused,
            before, beforeCursor, text: this.getText(), cursor: this.getCursor(), nativeHandlerMs });
        }
        override handleMouse(event: TuiMouseEvent) {
          const result = super.handleMouse(event);
          log('mouse', { type: event.type, x: event.x, y: event.y, screenY: event.screenY,
            text: this.getText(), cursor: this.getCursor(), handled: result?.handled });
          return result;
        }
        override render(width: number) {
          const rows = super.render(width);
          const mapping = this.getFrame()?.mapping.map((entry) => entry.kind);
          const state = {
            width, text: this.getText(), focused: this.focused, mapping,
            rowWidths: rows.map(visibleWidth),
            cursorMarkers: rows.flatMap((row, y) => {
              const index = row.indexOf(CURSOR_MARKER);
              return index < 0 ? [] : [{ y, column: visibleWidth(row.slice(0, index)), count: row.split(CURSOR_MARKER).length - 1 }];
            }),
          };
          const fingerprint = JSON.stringify(state);
          if (fingerprint !== lastFrame) { lastFrame = fingerprint; log('frame', state); }
          return rows;
        }
      }
      return new ObservedBandEditor(tui, theme, keys, {
        renderTitle: () => 'PREDICTION_EDITOR', renderBands: () => ({ status: 'PREDICTION_STATUS' }),
        prefix: () => '> ', ascii: () => true,
      });
    });
  });
  pi.registerCommand('probe-focus', {
    description: 'Observe native editor focus loss',
    async handler(_args, ctx) {
      await ctx.ui.custom<void>((_tui, _theme, _keys, done) => ({
        render: () => ['PREDICTION_FOCUS_OVERLAY'], invalidate() {}, focused: false,
        handleInput(data: string) {
          log('overlay-input', { right: matchesKey(data, 'right') });
          if (matchesKey(data, 'escape')) done();
        },
      }), { overlay: true });
      log('focus-restored');
    },
  });
  pi.registerCommand('probe-set-text', {
    description: 'Observe public host setEditorText',
    async handler(_args, ctx) { ctx.ui.setEditorText('主机草稿'); log('host-set-text', { text: ctx.ui.getEditorText() }); },
  });
}
