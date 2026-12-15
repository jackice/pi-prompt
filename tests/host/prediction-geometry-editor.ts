import { appendFileSync } from 'node:fs';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { CURSOR_MARKER, isKeyRelease, isKeyRepeat, matchesKey, renderFakeCursor, visibleWidth } from '@earendil-works/pi-tui';
import { BandEditor } from '../../src/composer/native-editor.ts';
import { freshDimensions } from './prediction-geometry-query.ts';

const SUGGESTION = '请检查合成改动并重新审阅当前本地夹具';
const EMPTY_CURSOR = CURSOR_MARKER + renderFakeCursor(' ');

export default function (pi: ExtensionAPI) {
  const path = process.env.PI_PREDICTION_PROBE_LOG;
  if (!path) throw new Error('缺少隔离几何日志');
  const log = (event: string, data: object = {}) => appendFileSync(path, JSON.stringify({ event, at: performance.now(), ...data }) + '\n');
  let arm: (() => void) | undefined;
  pi.on('session_start', (_event, ctx) => {
    ctx.ui.setEditorComponent((tui, theme, keys) => {
      let frameState = '';
      class GeometryEditor extends BandEditor {
        private offered = false;
        private proof: { width: number; height: number; padding: number } | undefined;
        offer() { this.offered = true; this.proof = undefined; tui.requestRender(); }
        override setText(text: string) { this.offered = false; this.proof = undefined; super.setText(text); }
        override handleInput(data: string) {
          const right = matchesKey(data, 'right') && !isKeyRepeat(data) && !isKeyRelease(data);
          const proof = this.proof;
          const cached = [tui.terminal.columns, tui.terminal.rows];
          const start = performance.now();
          // 只验证本轮尺寸方案；焦点/IME/生命周期仍须各自门禁，不由本实验签收。
          const dimensions = right && this.offered && proof ? freshDimensions() : undefined;
          const queryMs = performance.now() - start;
          const baselineStart = performance.now();
          process.stdout.getWindowSize();
          const cachedQueryMs = performance.now() - baselineStart;
          const accepted = Boolean(right && this.offered && proof && this.focused && !this.getText() &&
            !this.isShowingAutocomplete() && dimensions?.[0] === proof.width && dimensions[1] === proof.height &&
            proof.width === cached[0] && proof.height === cached[1] && proof.padding === this.getPaddingX());
          this.offered = false;
          this.proof = undefined;
          let nativeHandleMs: number | undefined;
          if (accepted) { this.setText(SUGGESTION); tui.requestRender(); }
          else {
            const nativeStart = performance.now();
            super.handleInput(data);
            nativeHandleMs = performance.now() - nativeStart;
          }
          log('geometry-input', { right, key: Buffer.from(data).toString('hex'), accepted, text: this.getText(),
            cached, proof, dimensions, queryMs, cachedQueryMs, nativeHandleMs, focused: this.focused });
        }
        override render(width: number) {
          const rows = super.render(width);
          const frame = this.getFrame();
          const input = frame?.mapping.findIndex(item => item.kind === 'input') ?? -1;
          const nativeRow = rows[input] ?? '';
          const mark = nativeRow.indexOf(EMPTY_CURSOR);
          const padding = this.getPaddingX();
          this.proof = undefined;
          if (!this.focused) this.offered = false;
          if (this.offered && this.focused && !this.getText() && !this.isShowingAutocomplete() && mark >= 0 &&
            frame?.mapping.filter(item => item.kind === 'input').length === 1) {
            const start = mark + EMPTY_CURSOR.length;
            const tail = nativeRow.slice(start);
            const cells = visibleWidth(SUGGESTION);
            if (/^ *$/.test(tail) && tail.length >= cells + padding) {
              const overlaid = nativeRow.slice(0, start) + ctx.ui.theme.fg('dim', SUGGESTION) + tail.slice(cells);
              if (visibleWidth(overlaid) === visibleWidth(nativeRow)) {
                rows[input] = overlaid;
                this.proof = { width, height: tui.terminal.rows, padding };
              }
            }
          }
          const state = { width, height: tui.terminal.rows, visible: Boolean(this.proof), offered: this.offered,
            text: this.getText(), rowCount: rows.length, widthPreserved: visibleWidth(rows[input] ?? '') === visibleWidth(nativeRow) };
          const encoded = JSON.stringify(state);
          if (encoded !== frameState) { frameState = encoded; log('geometry-frame', state); }
          return rows;
        }
      }
      const editor = new GeometryEditor(tui, theme, keys, { renderTitle: () => 'GEOMETRY_PROBE',
        renderBands: () => ({ status: '仅本地几何实验' }), prefix: () => '> ', ascii: () => true });
      arm = () => editor.offer();
      return editor;
    });
  });
  pi.registerCommand('geometry-offer', { description: '仅本地实验：显示合成候选', async handler() { arm?.(); } });
  pi.on('session_shutdown', () => { arm = undefined; });
}
