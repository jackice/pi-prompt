import { describe, expect, it } from "vitest";
import { Editor, type EditorTheme, type TUI } from "@earendil-works/pi-tui";

const marker = "▧ #1";
function editor() {
  return new Editor({ requestRender() {}, terminal: { rows: 24, columns: 80 } } as unknown as TUI,
    { borderColor: (text: string) => text, selectList: {} } as EditorTheme);
}

describe("公开 Editor 内联附件能力探针（不接入生产）", () => {
  it("插入位于中文草稿当前光标处，公开列坐标为UTF16偏移", () => {
    const input = editor();
    input.insertTextAtCursor("中文尾");
    input.handleInput("\x1b[D");
    expect(input.getCursor()).toEqual({ line: 0, col: 2 });
    input.insertTextAtCursor(marker);
    expect(input.getText()).toBe(`中文${marker}尾`);
    expect(input.getCursor()).toEqual({ line: 0, col: 6 });
  });

  it("通过公开删除事件可在一次扩展操作中整体删标记并保留两侧草稿", () => {
    const input = editor();
    input.insertTextAtCursor(`中文${marker}尾`);
    input.handleInput("\x1b[D");
    for (const _ of marker) input.handleInput("\x7f");
    expect(input.getText()).toBe("中文尾");
    expect(input.getCursor()).toEqual({ line: 0, col: 2 });
    input.insertTextAtCursor(marker);
    for (const _ of marker) input.handleInput("\x1b[D");
    for (const _ of marker) input.handleInput("\x1b[3~");
    expect(input.getText()).toBe("中文尾");
  });

  it("原生字符串不是原子对象，生产必须维护独立身份和编辑区间", () => {
    const input = editor();
    input.insertTextAtCursor(marker);
    input.handleInput("\x7f");
    expect(input.getText()).toBe("▧ #");
  });

  it("公开鼠标定位可以落在中文后标记的右侧", () => {
    const input = editor();
    input.insertTextAtCursor(`中文${marker}尾`);
    const rows = input.render(40);
    const y = rows.findIndex(row => row.includes(marker));
    expect(y).toBeGreaterThanOrEqual(0);
    let found = false;
    for (let x = 0; x < 40; x++) {
      input.handleMouse({ type: "click", button: "left", x, y, screenX: x, screenY: y,
        width: 40, height: rows.length, shift: false, alt: false, ctrl: false });
      if (input.getCursor().col === 2 + marker.length) { found = true; break; }
    }
    expect(found).toBe(true);
    input.handleInput("\x7f");
    expect(input.getText()).toBe("中文▧ #尾");
  });

  it("原生undo可恢复被删除的字符串，生产必须清除失效标记而不恢复附件", () => {
    const input = editor();
    input.insertTextAtCursor(marker);
    for (const _ of marker) input.handleInput("\x7f");
    expect(input.getText()).toBe("");
    input.handleInput("\x1f");
    expect(input.getText()).not.toBe("");
  });
});
