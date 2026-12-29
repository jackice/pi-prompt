import { appendFileSync, readFileSync, openSync, fstatSync, closeSync, constants, readSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { resizeImage, convertToPng, type ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { AttachmentPreview } from '../../src/attachments/preview.ts';

export default function (pi: ExtensionAPI) {
  pi.registerCommand('media-h0-image-stages', {
    handler: async (args) => {
      let source: Buffer;
      if (args.trim()) {
        const path = JSON.parse(args) as string;
        const descriptor = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
        try {
          const info = fstatSync(descriptor);
          if (!info.isFile() || info.size > 3 * 1024 * 1024) throw new Error('输入须为不超过3MiB的常规PNG');
          source = Buffer.allocUnsafe(info.size);
          let offset = 0;
          while (offset < source.length) {
            const count = readSync(descriptor, source, offset, source.length - offset, null);
            if (!count) throw new Error('读取期间输入已变化');
            offset += count;
          }
          const after = fstatSync(descriptor);
          if (after.dev !== info.dev || after.ino !== info.ino || after.size !== info.size
            || after.mtimeMs !== info.mtimeMs || after.ctimeMs !== info.ctimeMs) {
            throw new Error('读取期间输入已变化');
          }
        } finally { closeSync(descriptor); }
      } else source = Buffer.from(process.env.MEDIA_H4_IMAGE!, 'base64');
      if (!source.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) throw new Error('输入不是PNG');
      const started = performance.now();
      const model = await resizeImage(source, 'image/png', { maxWidth: 2000, maxHeight: 2000, maxBytes: 4.5 * 1024 * 1024 });
      if (!model) throw new Error('宿主模型图规范化失败');
      const modelReady = performance.now();
      const preview = await resizeImage(Buffer.from(model.data, 'base64'), model.mimeType,
        { maxWidth: 384, maxHeight: 160, maxBytes: 1024 * 1024 });
      if (!preview) throw new Error('宿主预览缩放失败');
      const resized = performance.now();
      const png = await convertToPng(preview.data, preview.mimeType);
      if (!png || png.mimeType !== 'image/png') throw new Error('宿主预览PNG转换失败');
      const finished = performance.now();
      const runtime = new AttachmentPreview();
      let budgetPrepareMs: number;
      let firstRenderMs: number;
      let cachedRenderMs: number;
      try {
        const entry = { id: 'host-probe', generation: 1, mimeType: model.mimeType, data: model.data };
        const facts = { enabled: true, attachment: 'offscreen-host-probe', cellSize: { widthPx: 9, heightPx: 18 } };
        const beforeBudget = performance.now();
        await runtime.reconcile([entry], facts);
        budgetPrepareMs = performance.now() - beforeBudget;
        const render = () => {
          runtime.beginFrame();
          try { return runtime.render(entry.id, 80, 10).join(''); }
          finally { runtime.endFrame(); }
        };
        const beforeRender = performance.now();
        if (!render().includes('_Ga=t,')) throw new Error('生产预览未生成首次上传指令');
        firstRenderMs = performance.now() - beforeRender;
        const beforeCache = performance.now();
        await runtime.reconcile([entry], facts);
        if (render().includes('_Ga=t,')) throw new Error('生产预览发生重复上传');
        cachedRenderMs = performance.now() - beforeCache;
      } finally { runtime.dispose(); }
      appendFileSync(process.env.MEDIA_H4_LOG!, JSON.stringify({ event: 'host-image-stages',
        scope: 'host image APIs and production preview class offscreen; excludes terminal visibility',
        budgetPrepareMs, firstRenderMs, cachedRenderMs,
        firstUploadObserved: true, cachedUploadObserved: false,
        normalizeMs: modelReady - started, previewResizeMs: resized - modelReady,
        previewConvertMs: finished - resized,
        inputSha256: createHash('sha256').update(source).digest('hex'),
        modelWidth: model.width, modelHeight: model.height,
        previewWidth: preview.width, previewHeight: preview.height,
        outputSha256: createHash('sha256').update(Buffer.from(png.data, 'base64')).digest('hex'),
        fixtureSha256: createHash('sha256').update(readFileSync(new URL(import.meta.url))).digest('hex'),
      }) + '\n');
    },
  });
}
