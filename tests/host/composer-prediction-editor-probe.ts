import { appendFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { CustomEditor, type ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { BandEditor } from '../../src/composer/native-editor.ts';

export default function (pi: ExtensionAPI) {
  const path = process.env.PI_PREDICTION_PROBE_LOG;
  if (!path) throw new Error('缺少隔离编辑器日志');
  const log = (event: string, data: object = {}) => appendFileSync(path, JSON.stringify({ event, ...data }) + '\n');
  pi.on('session_start', (_event, ctx) => {
    ctx.ui.setEditorComponent((tui, theme, keys) => {
      const editor = new CustomEditor(tui, theme, keys);
      try {
        let submitted = 0;
        editor.onSubmit = () => { submitted++; };
        editor.setText('继续');
        assert.deepEqual(editor.getCursor(), { line: 0, col: 2 });
        editor.insertTextAtCursor('检查测试结果');
        assert.equal(editor.getText(), '继续检查测试结果');
        editor.handleInput('\x1f');
        assert.equal(editor.getText(), '继续');
        log('atomic-undo', { text: editor.getText(), cursor: editor.getCursor(), submitted });
        editor.setText('');
        editor.handleInput('\x1b[200~');
        editor.handleInput('\t');
        editor.handleInput('\x1b[C');
        editor.handleInput('\x1b[201~');
        assert.equal(submitted, 0);
        log('paste', { text: editor.getText(), autocomplete: editor.isShowingAutocomplete(), submitted });
        let shortcut = 0;
        editor.onExtensionShortcut = () => { shortcut++; return true; };
        editor.handleInput('\t');
        assert.equal(shortcut, 1);
        log('public-contract', { selectionApi: '宿主无公开原生编辑选区 API；终端拖选不是草稿选区', shortcut, submitted });
        delete editor.onExtensionShortcut;
        editor.setText('');
        void (async () => {
          editor.setAutocompleteProvider({
            getSuggestions: async () => ({ prefix: '', items: [{ value: 'native', label: 'native' }, { value: 'other', label: 'other' }] }),
            applyCompletion: (_lines, _line, _col, item) => ({ lines: [item.value], cursorLine: 0, cursorCol: item.value.length }),
          });
          editor.handleInput('\t');
          await setImmediate();
          assert.equal(editor.isShowingAutocomplete(), true);
          editor.handleInput('\t');
          assert.equal(editor.getText(), 'native');
          log('autocomplete', { text: editor.getText(), submitted });
          const band = new BandEditor(tui, theme, keys, {
            renderTitle: () => '', renderBands: () => ({ status: '' }), prefix: () => '> ', ascii: () => true,
            prediction: { candidate: () => '继续检查测试结果', isCurrent: () => true },
          });
          band.focused = true;
          band.onSubmit = () => { submitted++; };
          assert.equal(Object.getPrototypeOf(BandEditor), CustomEditor);
          band.setText('继续');
          band.render(8);
          band.handleInput('\x1b[C');
          assert.equal(band.getText(), '继续检查测试结果');
          band.handleInput('\x1b[C');
          band.handleInput('\x1f');
          assert.equal(band.getText(), '继续');
          band.handleInput('\t');
          assert.equal(band.getText(), '继续检查测试结果');
          log('band-native-insertion', { text: band.getText(), undoPrefix: '继续', submitted });
          assert.equal(submitted, 0);
          band.setText('');
          band.handleInput('\x1b[200~');
          band.handleInput('\t');
          band.handleInput('\x1b[C');
          band.handleInput('\x1b[20');
          band.handleInput('1~');
          assert.equal(band.getText(), '    [C');
          log('band-paste', { text: band.getText(), submitted });
          editor.setText('');
          log('suite-pass');
        })().catch(error => log('suite-fail', { error: String(error) }));
      } catch (error) { log('suite-fail', { error: String(error) }); }
      // 单独返回宿主 editor，避免宿主安装自己的补全 provider 覆盖隔离 API 探针。
      return new CustomEditor(tui, theme, keys);
    });
  });
}
