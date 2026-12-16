import { convertToPng, resizeImage } from "@earendil-works/pi-coding-agent";
import { calculateCellSize, createImageBudget, KITTY_MAX_PLACEHOLDER_CELLS, validatePng, type CellSize, type ImageView } from "@jackice/pi-ui/image";

export interface AttachmentPreviewEntry {
  readonly id: string;
  readonly generation: number;
  readonly mimeType: string;
  readonly data: string;
}

export interface AttachmentPreviewTerminalFacts {
  readonly enabled: boolean;
  readonly attachment: string | undefined;
  readonly cellSize?: CellSize;
}

export interface AttachmentPreviewConfiguration {
  readonly enabled: boolean;
  readonly maxWidth?: number;
  readonly maxHeight?: number;
}

interface PreviewRecord {
  readonly generation: number;
  readonly key: string;
  readonly epoch: number;
  view: { height: number; value: ImageView } | undefined;
  job: Promise<void>;
  ready: boolean;
  owner: ImageView | undefined;
  dimensions: { width: number; height: number } | undefined;
}

interface PreviewFrame {
  readonly rendered: Map<PreviewRecord, Map<string, readonly string[]>>;
  readonly uploads: Map<PreviewRecord, string>;
  deletes: readonly string[] | undefined;
}

const MAX_PREVIEW_BYTES = 1024 * 1024;
const EMPTY: readonly string[] = Object.freeze([]);

/** 只管理本扩展图片；宿主负责同步帧和唯一获批的 quit 定向写入。 */
export class AttachmentPreview {
  private readonly budget = createImageBudget({ maxActive: 8, maxQueue: 8, maxPreparedBytes: 32 * 1024 * 1024 });
  private readonly records = new Map<string, PreviewRecord>();
  private readonly onChange: (() => void) | undefined;
  private enabled = true;
  private maxWidth = 384;
  private maxHeight = 160;
  private facts: AttachmentPreviewTerminalFacts = { enabled: false, attachment: undefined };
  private epoch = 0;
  private sequence = 0;
  private disposed = false;
  private pendingDeletes: string[] = [];
  private frame: PreviewFrame | undefined;

  constructor(options: { onChange?: () => void } = {}) {
    this.onChange = options.onChange;
  }

  configure(options: AttachmentPreviewConfiguration): void {
    if (this.disposed) return;
    const width = options.maxWidth ?? 384;
    const height = options.maxHeight ?? 160;
    if (!Number.isInteger(width) || width < 1 || width > 384 || !Number.isInteger(height) || height < 1 || height > 160) {
      throw new RangeError("预览像素尺寸须在384×160以内。");
    }
    if (this.enabled !== options.enabled || this.maxWidth !== width || this.maxHeight !== height) this.retire();
    this.enabled = options.enabled;
    this.maxWidth = width;
    this.maxHeight = height;
  }

  async reconcile(entries: readonly AttachmentPreviewEntry[], terminalFacts: AttachmentPreviewTerminalFacts): Promise<void> {
    if (this.disposed) return;
    const cell = terminalFacts.cellSize;
    const safe = terminalFacts.enabled && terminalFacts.attachment !== undefined
      && (cell === undefined || (Number.isFinite(cell.widthPx) && cell.widthPx > 0 && Number.isFinite(cell.heightPx) && cell.heightPx > 0));
    const changed = this.facts.attachment !== terminalFacts.attachment || this.facts.enabled !== safe;
    const geometryChanged = this.facts.cellSize?.widthPx !== cell?.widthPx || this.facts.cellSize?.heightPx !== cell?.heightPx;
    if (changed || geometryChanged) {
      this.retire();
      // 旧客户端未收到的清理只能放弃；同客户端几何变化仍可定向清理。
      if (changed) this.pendingDeletes = [];
      this.budget.reset();
    }
    this.facts = { ...terminalFacts, enabled: safe };
    if (!safe || !this.enabled) return;

    const wanted = new Map<string, AttachmentPreviewEntry>();
    for (const entry of entries) {
      if (wanted.size >= 8) break;
      wanted.set(entry.id, entry);
    }
    for (const [id, record] of this.records) {
      if (wanted.get(id)?.generation !== record.generation) this.release(id, record);
    }
    const jobs: Promise<void>[] = [];
    for (const [id, entry] of wanted) {
      let record = this.records.get(id);
      if (record === undefined) {
        record = { generation: entry.generation, key: `preview:${++this.sequence}`, epoch: this.epoch,
          view: undefined, ready: false, owner: undefined, dimensions: undefined, job: Promise.resolve() };
        this.records.set(id, record);
        record.job = this.prepare(id, entry, record);
      }
      jobs.push(record.job);
    }
    await Promise.all(jobs);
  }

  private async prepare(id: string, entry: AttachmentPreviewEntry, record: PreviewRecord): Promise<void> {
    try {
      const resized = await resizeImage(Buffer.from(entry.data, "base64"), entry.mimeType,
        { maxWidth: this.maxWidth, maxHeight: this.maxHeight, maxBytes: MAX_PREVIEW_BYTES });
      if (!this.current(id, record) || resized === null) return;
      const png = await convertToPng(resized.data, resized.mimeType);
      if (!this.current(id, record) || png === null || png.mimeType !== "image/png"
        || Buffer.byteLength(png.data, "base64") > MAX_PREVIEW_BYTES) return;
      const info = validatePng(png.data, 384 * 160 * 4 + 160);
      if (info.widthPx > this.maxWidth || info.heightPx > this.maxHeight) return;
      record.dimensions = { width: info.widthPx, height: info.heightPx };
      await this.budget.prepare(record.key, png);
      if (!this.current(id, record)) return;
      record.ready = true;
    } catch {
      // 预览失败不改变原附件状态，也不保留包含载荷的底层异常。
      return;
    }
    this.onChange?.();
  }

  private current(id: string, record: PreviewRecord): boolean {
    return !this.disposed && this.enabled && this.facts.enabled && record.epoch === this.epoch && this.records.get(id) === record;
  }

  /** 所有测量和最终输出须位于同一同步帧；帧外读取不消费上传。 */
  beginFrame(): void {
    if (this.frame !== undefined) throw new Error("预览帧不能嵌套。");
    this.frame = { rendered: new Map(), uploads: new Map(), deletes: undefined };
  }

  render(id: string, width: number, maxHeight: number): readonly string[] {
    const frame = this.frame;
    const record = this.records.get(id);
    if (frame === undefined || record === undefined || !record.ready || !this.current(id, record)
      || !Number.isFinite(width) || !Number.isFinite(maxHeight)) return EMPTY;
    const columns = Math.floor(width);
    const rows = Math.floor(maxHeight);
    if (columns < 1 || rows < 1) return EMPTY;
    let rendered = frame.rendered.get(record);
    if (rendered === undefined) {
      rendered = new Map();
      frame.rendered.set(record, rendered);
    }
    const signature = `${columns}:${rows}`;
    const cached = rendered.get(signature);
    if (cached !== undefined) return cached;

    // 宽度只交给同一个 view.render，避免多宽测量反复退休 view 和偷走上传。
    // 高度变更由独立 view 接管，同一图片始终仅占一个预算记录和默认分配的 ID。
    let view = record.view?.height === rows ? record.view.value : undefined;
    if (view === undefined) {
      view = this.budget.view(record.key, { maxWidthCells: 384, maxHeightCells: rows,
        ...(this.facts.cellSize === undefined ? {} : { cellSize: this.facts.cellSize }) });
      record.view = { height: rows, value: view };
    }
    const first = view.render(columns);
    let lines = first;
    if (first.length > 0) {
      record.owner = view;
      if (!frame.uploads.has(record)) {
        // 用公开 render 的首传/复用差值缓存上传，不解析或重编码 Kitty 协议。
        const reused = view.render(columns);
        const initial = first[0]!;
        const suffix = reused[0]!;
        if (initial !== suffix && initial.endsWith(suffix)) frame.uploads.set(record, initial.slice(0, initial.length - suffix.length));
      } else {
        const upload = frame.uploads.get(record)!;
        lines = [upload + first[0]!, ...first.slice(1)];
      }
    }
    rendered.set(signature, lines);
    return lines;
  }

  /** 并排布局使用明确图片 cell 槽位，不读取图形控制序列的显示宽度。 */
  renderedColumns(id: string, width: number, maxHeight: number): number {
    const record = this.records.get(id);
    if (record === undefined || !record.ready || record.dimensions === undefined || !this.current(id, record)
      || !Number.isFinite(width) || !Number.isFinite(maxHeight) || width < 1 || maxHeight < 1) return 0;
    return calculateCellSize(record.dimensions.width, record.dimensions.height, Math.min(384, KITTY_MAX_PLACEHOLDER_CELLS, Math.floor(width)), Math.min(KITTY_MAX_PLACEHOLDER_CELLS, Math.floor(maxHeight)),
      this.facts.cellSize ?? { widthPx: 9, heightPx: 18 }).columns;
  }

  /** 宿主的普通测量和重绘只复用已提交 view，绝不触发首传或排出删除。 */
  renderStatic(id: string, width: number, maxHeight: number): readonly string[] {
    const record = this.records.get(id);
    if (record === undefined || !record.ready || !this.current(id, record)
      || !Number.isFinite(width) || !Number.isFinite(maxHeight)) return EMPTY;
    const columns = Math.floor(width);
    const rows = Math.floor(maxHeight);
    const view = record.view?.height === rows ? record.view.value : undefined;
    if (columns < 1 || rows < 1 || view === undefined || !view.submitted) return EMPTY;
    const lines = view.render(columns);
    if (lines.length > 0) record.owner = view;
    return lines;
  }

  renderDeletes(): readonly string[] {
    if (this.frame === undefined || !this.facts.enabled) return EMPTY;
    this.frame.deletes ??= this.pendingDeletes.length === 0 ? EMPTY : this.pendingDeletes.slice();
    return this.frame.deletes;
  }

  /** 调用者仅在真实同步 renderNow 完成后结束帧，不将其视作终端 ACK。 */
  endFrame(): void {
    const count = this.frame?.deletes?.length ?? 0;
    if (count > 0) this.pendingDeletes.splice(0, count);
    this.frame = undefined;
  }

  private release(id: string, record: PreviewRecord): void {
    if (record.owner !== undefined) this.pendingDeletes.push(...record.owner.delete());
    this.budget.release(record.key);
    this.records.delete(id);
    this.frame = undefined;
  }

  /** 换终端前可先退休，再通过仍可达的旧安全帧排出删除。 */
  retire(): void {
    this.epoch++;
    for (const [id, record] of this.records) this.release(id, record);
    this.frame = undefined;
  }

  get hasPendingDeletes(): boolean {
    return this.facts.enabled && this.pendingDeletes.length > 0;
  }

  /** 只返回本预算 view.delete 的结果；主会话仅在 quit 获准直写。 */
  drainDeletes(): readonly string[] {
    const pending = this.facts.enabled ? this.pendingDeletes : EMPTY;
    this.pendingDeletes = [];
    return pending;
  }

  dispose(): void {
    if (this.disposed) return;
    this.retire();
    this.disposed = true;
    this.budget.dispose();
  }
}
