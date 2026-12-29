import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const [modulePath, output] = process.argv.slice(2);
const { Editor } = await import(pathToFileURL(modulePath).href);
const cases = [];
for (const largePaste of [false, true]) {
  const editor = new Editor({ requestRender() {}, terminal: { rows: 24, columns: 100 } }, { borderColor: text => text, selectList: {} });
  let submits = 0;
  editor.onSubmit = () => { submits++; };
  const text = largePaste ? '中文草稿🙂\n'.repeat(100) : '中文草稿🙂';
  editor.handleInput(`\x1b[200~${text}\x1b[201~`);
  editor.insertTextAtCursor('尾');
  const snapshot = () => ({ text: editor.getText(), expanded: editor.getExpandedText(), cursor: editor.getCursor() });
  const before = snapshot();
  editor.disableSubmit = true;
  editor.handleInput('\r');
  assert.deepEqual(snapshot(), before);
  assert.equal(submits, 0);
  editor.handleInput('\x1f');
  assert.equal(editor.getExpandedText(), text);
  editor.disableSubmit = false;
  editor.handleInput('\r');
  assert.equal(submits, 1);
  cases.push({ largePaste, blockedEnterPreservesTextCursorExpandedPaste: true, undoPreserved: true, reenabledEnterSubmitsOnce: true });
}
const result = { status: 'PASS', scope: 'official Editor public disableSubmit capability; not production gate or complete A24', cases, notCovered: ['重绑与反斜杠入口', '补全优先级', 'CustomEditor followUp', '生产Store全批次gate', '真实PTY及IME'] };
writeFileSync(output, JSON.stringify(result, null, 2) + '\n');
console.log(JSON.stringify(result, null, 2));
