import { appendFileSync } from "node:fs";
import { createHash } from "node:crypto";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { resizeImage } from "@earendil-works/pi-coding-agent";
import { fauxProvider, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { prepareLocalAttachment } from "../../src/attachments/input.ts";
import { AttachmentStore } from "../../src/attachments/store.ts";

export default function (pi: ExtensionAPI) {
  const provider = fauxProvider({ provider: "media-h2", models: [{ id: "local", input: ["text", "image"] }] });
  provider.setResponses([fauxAssistantMessage("H2_DONE")]);
  pi.registerProvider(provider.provider);
  pi.on("session_start", async (_event, ctx) => {
    const path = process.env.MEDIA_H2_INPUT!;
    for (const count of [1, 2, 8]) {
      const ready = Promise.withResolvers<void>();
      const store = new AttachmentStore({ maxCount: 8, prepare: (source, signal) => prepareLocalAttachment(source, signal, 20 * 1024 * 1024) });
      store.subscribe(() => {
        const items = store.list();
        if (items.some(item => item.status === "failed")) ready.reject(new Error("图片准备失败"));
        if (items.length === count && items.every(item => item.status === "ready")) ready.resolve();
      });
      try {
        const ids = Array.from({ length: count }, () => store.add(path));
        await ready.promise;
        const snapshot = store.snapshotReady()!;
        if (snapshot.attachmentIds.some((id, index) => id !== ids[index])) throw new Error("顺序错误");
        const result = snapshot.images[0]!;
        const decoded = await resizeImage(Buffer.from(result.data, "base64"), result.mimeType);
        if (!decoded || decoded.width > 2000 || decoded.height > 2000 || decoded.data !== result.data || result.data.length >= 4718592) throw new Error("模型预算或独立解码失败");
        store.dispose();
        appendFileSync(process.env.MEDIA_H2_LOG!, JSON.stringify({ count, width: decoded.width, height: decoded.height,
          mime: result.mimeType, base64Bytes: result.data.length, sha256: createHash("sha256").update(Buffer.from(result.data, "base64")).digest("hex"),
          order: true, released: store.list().length === 0 }) + "\n");
      } finally { store.dispose(); }
    }
    ctx.shutdown();
  });
}
