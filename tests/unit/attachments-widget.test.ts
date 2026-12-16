import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Component, TUI } from "@earendil-works/pi-tui";
import { AttachmentStore } from "../../src/attachments/store.ts";

const mocks = vi.hoisted(() => {
  const instances: PreviewMock[] = [];
  class PreviewMock {
  options: { onChange?: () => void }; ready = new Set<string>(); submitted = new Set<string>(); pending: string[] = [];
  configure = vi.fn(); beginFrame = vi.fn(); endFrame = vi.fn(); dispose = vi.fn(() => this.retire());
  constructor(options: { onChange?: () => void }) { this.options = options; instances.push(this); }
  reconcile = vi.fn(async (entries: readonly { id: string }[], facts: { enabled: boolean }) => {
    this.ready = new Set(facts.enabled ? entries.map(entry => entry.id) : []);
    this.options.onChange?.();
  });
  render = vi.fn((id: string) => {
    if (!this.ready.has(id)) return [];
    const first = !this.submitted.has(id); this.submitted.add(id);
    return [`${first ? "UPLOAD" : ""}PLACE:${id}`, `PLACE:${id}`];
  });
  renderStatic = vi.fn((id: string) => this.submitted.has(id) ? [`PLACE:${id}`, `PLACE:${id}`] : []);
  renderedColumns = vi.fn(() => 2);
  renderDeletes = vi.fn(() => { const result = this.pending; this.pending = []; return result; });
  drainDeletes = vi.fn(() => { const result = this.pending; this.pending = []; return result; });
  get hasPendingDeletes() { return this.pending.length > 0; }
  retire = vi.fn(() => { for (const id of this.submitted) this.pending.push(`DELETE:${id}`); this.submitted.clear(); this.ready.clear(); });
  }
  return { probe: vi.fn(), instances, PreviewMock };
});
vi.mock("../../src/attachments/terminal.ts", () => ({ probeAttachmentTerminal: mocks.probe }));
vi.mock("../../src/attachments/preview.ts", () => ({ AttachmentPreview: mocks.PreviewMock }));
import * as widgetModule from "../../src/attachments/widget.ts";

const configuration = { enabled: true, maxWidthCells: 24, maxHeightCells: 8, columns: 2, maxWidgetRows: 10 };
const safe = { enabled: true, reason: "enabled", attachment: "first" };
async function fixture(count = 2, config = configuration) {
  const store = new AttachmentStore({ maxCount: 8, prepare: async () => ({ mimeType: "image/png", imageData: "payload", width: 2, height: 2 }) });
  for (let index = 0; index < count; index++) store.add(`${index}.png`);
  await Promise.resolve();
  const requestRender = vi.fn();
  expect(widgetModule.AttachmentGraphics, "必须提供图形Widget适配器").toBeTypeOf("function");
  let observer: ((data: string) => unknown) | undefined;
  const unsubscribe = vi.fn();
  const setEditorText = vi.fn();
  const handleInput = vi.fn();
  const getEditorText = vi.fn(() => "");
  const context = { ui: { onTerminalInput: vi.fn((listener: (data: string) => unknown) => { observer = listener; return unsubscribe; }), setEditorText, handleInput, getEditorText } } as unknown as ExtensionContext;
  const graphics = new widgetModule.AttachmentGraphics(store, context, () => ({ showImages: true, images: "auto" as const }), config, requestRender, undefined,
    { status: () => "提交状态", describe: item => `#${item.ordinal} ${item.name} ${item.status}` });
  let component: Component;
  const tui = { terminal: { write: vi.fn() }, renderNow: vi.fn(() => component.render(100)) } as unknown as TUI;
  component = graphics.factory(tui);
  return { store, graphics, component, tui, requestRender, preview: mocks.instances.at(-1)!, context, unsubscribe, setEditorText, handleInput, getEditorText,
    input: (data: string) => observer?.(data) };
}

beforeEach(() => { vi.clearAllMocks(); mocks.instances.length = 0; mocks.probe.mockReset().mockResolvedValue(safe); });

describe("AttachmentGraphics", () => {
  it("同步flush包围唯一帧，普通重绘静态不再上传，render不probe", async () => {
    const { graphics, component, tui, preview } = await fixture();
    await graphics.refresh();
    expect(mocks.probe).toHaveBeenCalledTimes(1);
    expect(component.render(100).join("")).not.toContain("UPLOAD");
    graphics.flush();
    expect(preview.beginFrame).toHaveBeenCalledTimes(1);
    expect(preview.endFrame).toHaveBeenCalledTimes(1);
    expect(tui.renderNow).toHaveBeenCalledTimes(1);
    for (let index = 0; index < 20; index++) {
      expect(component.render(100).join("")).not.toContain("UPLOAD");
      expect(component.render(100).join("")).toContain("PLACE:");
    }
    expect(mocks.probe).toHaveBeenCalledTimes(1);
    await graphics.close(false);
  });

  it("2列/4列按槽位并排，高度最多10行，窄于30纯文本，状态与描述透传", async () => {
    const { graphics, component, preview, tui } = await fixture(8, { ...configuration, columns: 4 });
    await graphics.refresh(); graphics.flush();
    const wide = vi.mocked(tui.renderNow).mock.results.at(-1)!.value as readonly string[];
    expect(wide.length).toBeLessThanOrEqual(10);
    expect(wide[0]).toContain("附件"); expect(wide[1]).toBe("提交状态");
    expect(wide[2]).toContain("#1"); expect(wide[2]).toContain("#4");
    expect(wide.some(line => line.includes("#8"))).toBe(true);
    preview.renderStatic.mockClear();
    const narrow = component.render(29);
    expect(narrow.join("")).not.toContain("PLACE:");
    expect(preview.renderStatic).not.toHaveBeenCalled();
    expect(narrow.length).toBeLessThanOrEqual(10);
    vi.mocked(tui.renderNow).mockImplementation(() => component.render(60));
    graphics.flush();
    const medium = vi.mocked(tui.renderNow).mock.results.at(-1)!.value as readonly string[];
    expect(medium[2]).toContain("#1"); expect(medium[2]).toContain("#2"); expect(medium[2]).not.toContain("#3");
    await graphics.close(false);
  });

  it("并排图片依据公开cell槽位补空格，不把图形控制内容长度当显示宽度", async () => {
    const { graphics, preview, store, tui } = await fixture();
    await graphics.refresh(); graphics.flush();
    const ids = store.list().map(item => item.id);
    const lines = vi.mocked(tui.renderNow).mock.results.at(-1)!.value as readonly string[];
    expect(lines[3]).toBe(`UPLOADPLACE:${ids[0]}${" ".repeat(47)} UPLOADPLACE:${ids[1]}${" ".repeat(47)}`);
    expect(preview.render).toHaveBeenCalledWith(ids[0], 24, 7);
    expect(preview.renderedColumns).toHaveBeenCalledWith(ids[1], 24, 7);
    await graphics.close(false);
  });

  it("关闭同步取消晚到probe和排队invalidate，不写quit以外的数据", async () => {
    const { graphics, component, preview, tui, requestRender } = await fixture();
    const delayed = Promise.withResolvers<typeof safe>();
    mocks.probe.mockReturnValueOnce(delayed.promise);
    const pending = graphics.refresh();
    component.invalidate();
    const closing = graphics.close(true);
    delayed.resolve(safe);
    await pending; await closing;
    expect(preview.reconcile).not.toHaveBeenCalled();
    expect(requestRender).not.toHaveBeenCalled();
    expect(tui.terminal.write).not.toHaveBeenCalled();
  });

  it("移除最后附件后仍产生可达的删除专用帧，不丢清理或占用新图槽位", async () => {
    const { graphics, tui, preview, store } = await fixture();
    await graphics.refresh(); graphics.flush();
    store.reset(); graphics.retire(); graphics.flush();
    const renderNow = vi.mocked(tui.renderNow);
    const last = renderNow.mock.results.at(-1)?.value;
    // renderNow桩返回本次Widget帧，真实宿主忽略该返回值。
    expect(last).toEqual([expect.stringContaining("DELETE:")]);
    expect(preview.renderDeletes).toHaveBeenCalled();
    await graphics.close(false);
  });

  it("窄屏和小行数保留准确+N摘要，不静默丢弃附件", async () => {
    const { graphics, component } = await fixture(8, { ...configuration, maxWidgetRows: 5 });
    await graphics.refresh();
    const lines = component.render(29);
    expect(lines).toHaveLength(5);
    expect(lines[4]).toContain("+6");
    await graphics.close(false);
  });

  it("普通render和重复invalidate不循环probe，仅viewport变化触发异步刷新", async () => {
    const { graphics, component } = await fixture();
    await graphics.refresh(); graphics.flush();
    mocks.probe.mockClear();
    for (let index = 0; index < 20; index++) { component.render(100); component.invalidate(); await Promise.resolve(); }
    expect(mocks.probe).not.toHaveBeenCalled();
    component.render(60); component.invalidate();
    await Promise.resolve(); await Promise.resolve();
    expect(mocks.probe).toHaveBeenCalledTimes(1);
    await graphics.close(false);
  });

  it("宿主先invalidate再以新宽测量时仍异步刷新一次，不在render中probe", async () => {
    const { graphics, component } = await fixture();
    await graphics.refresh(); graphics.flush();
    mocks.probe.mockClear();
    component.invalidate(); component.render(60);
    expect(mocks.probe).not.toHaveBeenCalled();
    await Promise.resolve(); await Promise.resolve();
    expect(mocks.probe).toHaveBeenCalledTimes(1);
    await graphics.close(false);
  });

  it("quit terminal.write失败是best-effort，不阻断宿主关闭且不重发", async () => {
    const { graphics, tui } = await fixture();
    await graphics.refresh(); graphics.flush();
    vi.mocked(tui.terminal.write).mockImplementation(() => { throw new Error("终端已停止"); });
    await expect(graphics.close(true)).resolves.toBeUndefined();
    await graphics.close(true);
    expect(tui.terminal.write).toHaveBeenCalledTimes(1);
  });

  it("缺少公开renderNow安全降级，不制备图形", async () => {
    const { graphics, component, preview } = await fixture();
    graphics.factory({ terminal: { write: vi.fn() } } as unknown as TUI);
    await graphics.refresh();
    expect(preview.reconcile).toHaveBeenLastCalledWith([], expect.objectContaining({ enabled: false }));
    expect(component.render(100).join("")).not.toContain("PLACE:");
    await graphics.close(false);
  });

  it("普通关闭退休后可达flush且不直写；quit仅直写自己的delete", async () => {
    const first = await fixture();
    await first.graphics.refresh(); first.graphics.flush(); await first.graphics.close(false);
    expect(first.preview.retire).toHaveBeenCalled();
    expect(first.tui.terminal.write).not.toHaveBeenCalled();
    const second = await fixture();
    await second.graphics.refresh(); second.graphics.flush(); await second.graphics.close(true);
    expect(second.tui.terminal.write).toHaveBeenCalledWith(expect.stringContaining("DELETE:"));
    expect(second.tui.terminal.write).not.toHaveBeenCalledWith(expect.stringContaining("UPLOAD"));
    await second.graphics.close(true);
    expect(second.tui.terminal.write).toHaveBeenCalledTimes(1);
  });

  it.each(["passthrough-disabled", "ambiguous-client", "hidden-pane", "new-client", "probe-failed"])("quit重新核实%s不向旧或新客户端写删除", async reason => {
    const { graphics, component, tui, preview } = await fixture();
    await graphics.refresh(); graphics.flush();
    mocks.probe.mockResolvedValueOnce(reason === "new-client" ? { ...safe, attachment: "second" }
      : { enabled: false, reason, attachment: undefined });
    await graphics.close(true);
    expect(mocks.probe).toHaveBeenCalledTimes(2);
    expect(tui.terminal.write).not.toHaveBeenCalled();
    expect(component.render(100).join("")).not.toContain("PLACE:");
    expect(preview.pending).toEqual([]);
  });

  it("quit重新probe异常不回退缓存facts，仍完成关闭并丢弃删除", async () => {
    const { graphics, tui, preview } = await fixture();
    await graphics.refresh(); graphics.flush();
    mocks.probe.mockRejectedValueOnce(new Error("probe失败"));
    await expect(graphics.close(true)).resolves.toBeUndefined();
    expect(tui.terminal.write).not.toHaveBeenCalled();
    expect(preview.pending).toEqual([]);
  });

  it("quit等待新probe期间已停用图形，并发关闭共享最终清理结果", async () => {
    const { graphics, component, tui } = await fixture();
    await graphics.refresh(); graphics.flush();
    const probe = Promise.withResolvers<typeof safe>();
    mocks.probe.mockReturnValueOnce(probe.promise);
    const closing = graphics.close(true);
    const second = graphics.close(true);
    expect(component.render(100).join("")).not.toContain("PLACE:");
    expect(tui.terminal.write).not.toHaveBeenCalled();
    probe.resolve(safe);
    await Promise.all([closing, second]);
    expect(tui.terminal.write).toHaveBeenCalledTimes(1);
  });

  it("终端刷新probe进行中不复用static或消费新上传", async () => {
    const { graphics, component, preview } = await fixture();
    await graphics.refresh(); graphics.flush();
    const probe = Promise.withResolvers<typeof safe>();
    mocks.probe.mockReturnValueOnce(probe.promise);
    const refresh = graphics.refresh();
    preview.render.mockClear(); preview.renderStatic.mockClear();
    expect(component.render(100).join("")).not.toContain("PLACE:");
    graphics.flush();
    expect(preview.render).not.toHaveBeenCalled();
    expect(preview.renderStatic).not.toHaveBeenCalled();
    probe.resolve(safe); await refresh;
    expect(component.render(100).join("")).toContain("PLACE:");
    await graphics.close(false);
  });

  it("probe竞态只应用最新结果，unsafe变化不向旧/新终端补发删除", async () => {
    const { graphics, preview, tui } = await fixture();
    const old = Promise.withResolvers<typeof safe>();
    mocks.probe.mockReturnValueOnce(old.promise).mockResolvedValueOnce({ enabled: false, reason: "hidden", attachment: undefined });
    const pending = graphics.refresh();
    await graphics.refresh(); old.resolve(safe); await pending;
    expect(preview.reconcile).toHaveBeenCalledTimes(1);
    expect(preview.reconcile).toHaveBeenLastCalledWith([], expect.objectContaining({ enabled: false }));
    expect(tui.terminal.write).not.toHaveBeenCalled();
    await graphics.close(false);
  });

  it.each(["\u0004", "\u0003", "\u001b[100;5u", "\u001b[27;5;100~", "\u001b[99;5u", "\u001b[27;5;99~"])("公开退出候选%s只观察且保持暂停，后续普通输入fresh后恢复", async data => {
    const { graphics, component, input, context, setEditorText, handleInput, unsubscribe, tui } = await fixture();
    await graphics.refresh(); graphics.flush();
    expect(component.render(100).join("")).toContain("PLACE:");
    const probe = Promise.withResolvers<typeof safe>();
    mocks.probe.mockReturnValueOnce(probe.promise);
    expect(input(data)).toBeUndefined();
    expect(component.render(100).join("")).not.toContain("PLACE:");
    expect(context.ui.onTerminalInput).toHaveBeenCalledTimes(1);
    expect(setEditorText).not.toHaveBeenCalled(); expect(handleInput).not.toHaveBeenCalled();
    await Promise.resolve(); await Promise.resolve();
    expect(mocks.probe).toHaveBeenCalledTimes(1);
    expect(tui.renderNow).toHaveBeenCalledTimes(2);
    expect(vi.mocked(tui.renderNow).mock.results.at(-1)?.value).toEqual(expect.not.arrayContaining([expect.stringContaining("PLACE:")]));
    expect(component.render(100).join("")).not.toContain("PLACE:");
    expect(input("a")).toBeUndefined();
    await Promise.resolve();
    probe.resolve(safe);
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    expect(component.render(100).join("")).toContain("PLACE:");
    await graphics.close(false);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it.each(["\u001b[100;5:3u", "\u001b[99;5:3u", "\u001b[13;1:3u"])("release事件%s不暂停也不触发probe", async data => {
    const { graphics, component, input, getEditorText } = await fixture();
    await graphics.refresh(); graphics.flush();
    getEditorText.mockReturnValue("/quit");
    expect(input(data)).toBeUndefined();
    await Promise.resolve();
    expect(component.render(100).join("")).toContain("PLACE:");
    expect(mocks.probe).toHaveBeenCalledTimes(1);
    await graphics.close(false);
  });

  it("暂停后的CtrlD release不能误当后续普通输入而恢复图形", async () => {
    const { graphics, component, input } = await fixture();
    await graphics.refresh(); graphics.flush();
    expect(input("\u0004")).toBeUndefined();
    expect(input("\u001b[100;5:3u")).toBeUndefined();
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    expect(component.render(100).join("")).not.toContain("PLACE:");
    expect(mocks.probe).toHaveBeenCalledTimes(1);
    await graphics.close(false);
  });

  it.each(["\r", "\u001b[13u"])("提交官方/quit时Enter%s仅观察并暂停图形", async data => {
    const { graphics, component, input, getEditorText, setEditorText, handleInput } = await fixture();
    await graphics.refresh(); graphics.flush();
    getEditorText.mockReturnValue("  /quit  ");
    expect(input(data)).toBeUndefined();
    expect(component.render(100).join("")).not.toContain("PLACE:");
    await Promise.resolve(); await Promise.resolve();
    expect(mocks.probe).toHaveBeenCalledTimes(1);
    expect(setEditorText).not.toHaveBeenCalled(); expect(handleInput).not.toHaveBeenCalled();
    await graphics.close(false);
  });

  it("普通Enter和非quit命令不会暂停或重新probe", async () => {
    const { graphics, component, input, getEditorText } = await fixture();
    await graphics.refresh(); graphics.flush();
    getEditorText.mockReturnValue("/status");
    expect(input("\r")).toBeUndefined();
    await Promise.resolve();
    expect(component.render(100).join("")).toContain("PLACE:");
    expect(mocks.probe).toHaveBeenCalledTimes(1);
    await graphics.close(false);
  });

  it("输入burst合并singleflight，晚到旧probe不恢复图形，close取消排队任务", async () => {
    const { graphics, component, input, unsubscribe } = await fixture();
    await graphics.refresh(); graphics.flush();
    mocks.probe.mockClear();
    const first = Promise.withResolvers<typeof safe>();
    const second = Promise.withResolvers<typeof safe>();
    mocks.probe.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    input("\u0004");
    for (let index = 0; index < 20; index++) input("x");
    await Promise.resolve();
    expect(mocks.probe).toHaveBeenCalledTimes(1);
    for (let index = 0; index < 20; index++) input("y");
    expect(component.render(100).join("")).not.toContain("PLACE:");
    first.resolve(safe);
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    expect(mocks.probe).toHaveBeenCalledTimes(2);
    expect(component.render(100).join("")).not.toContain("PLACE:");
    await graphics.close(false);
    second.resolve(safe);
    await Promise.resolve(); await Promise.resolve();
    input("z"); await Promise.resolve();
    expect(mocks.probe).toHaveBeenCalledTimes(3);
    expect(mocks.probe).toHaveBeenLastCalledWith(expect.any(Object), { timeoutMs: 250 });
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it("普通输入不启动probe风暴、不修改输入或编辑器", async () => {
    const { graphics, input, component, setEditorText, handleInput } = await fixture();
    await graphics.refresh(); graphics.flush();
    mocks.probe.mockClear();
    for (let index = 0; index < 100; index++) expect(input("x")).toBeUndefined();
    await Promise.resolve(); await Promise.resolve();
    expect(mocks.probe).not.toHaveBeenCalled();
    expect(component.render(100).join("")).toContain("PLACE:");
    expect(setEditorText).not.toHaveBeenCalled(); expect(handleInput).not.toHaveBeenCalled();
    await graphics.close(false);
  });

  it("非quit在旧probe进行中关闭仍fresh核实后排出删除，250ms单次预算", async () => {
    const { graphics, preview, tui } = await fixture();
    await graphics.refresh(); graphics.flush();
    const old = Promise.withResolvers<typeof safe>();
    mocks.probe.mockReturnValueOnce(old.promise).mockResolvedValueOnce(safe);
    const refresh = graphics.refresh();
    const closing = graphics.close(false);
    await closing;
    expect(mocks.probe).toHaveBeenLastCalledWith(expect.any(Object), { timeoutMs: 250 });
    expect(preview.pending).toEqual([]);
    expect(vi.mocked(tui.renderNow).mock.results.at(-1)?.value).toEqual(expect.arrayContaining([expect.stringContaining("DELETE:")]));
    expect(tui.terminal.write).not.toHaveBeenCalled();
    old.resolve(safe); await refresh;
  });

  it("非quit关闭fresh unsafe时放弃旧epoch删除，不使用活动帧补发", async () => {
    const { graphics, preview, tui } = await fixture();
    await graphics.refresh(); graphics.flush();
    vi.mocked(tui.renderNow).mockClear();
    mocks.probe.mockResolvedValueOnce({ enabled: false, reason: "hidden", attachment: undefined });
    await graphics.close(false);
    expect(preview.pending).toEqual([]);
    expect(tui.renderNow).not.toHaveBeenCalled();
    expect(tui.terminal.write).not.toHaveBeenCalled();
  });

  it("quit没有已提交删除时立即结束，不额外probe；retire解除在途checking", async () => {
    const first = await fixture();
    await first.graphics.close(true);
    expect(mocks.probe).not.toHaveBeenCalled();
    const second = await fixture();
    await second.graphics.refresh(); second.graphics.flush();
    const old = Promise.withResolvers<typeof safe>();
    mocks.probe.mockReturnValueOnce(old.promise);
    const pending = second.graphics.refresh();
    second.graphics.retire(); second.graphics.flush();
    expect(second.preview.pending).toEqual([]);
    old.resolve(safe); await pending;
    await second.graphics.close(false);
  });

  it("首次尺寸invalidate异步合并刷新，close后不再probe", async () => {
    const { graphics, component } = await fixture();
    component.render(100);
    component.invalidate(); component.invalidate(); component.invalidate();
    expect(mocks.probe).not.toHaveBeenCalled();
    await Promise.resolve(); await Promise.resolve();
    expect(mocks.probe).toHaveBeenCalledTimes(1);
    await graphics.close(false); component.invalidate();
    await Promise.resolve();
    expect(mocks.probe).toHaveBeenCalledTimes(1);
  });
});
