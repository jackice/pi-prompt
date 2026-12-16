import { appendFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// 独立前置扩展：真实异步 transform；边缘用例在附件 reserve 前发送同内容。
const png = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFElEQVR4nGP4z8DAAMIM////ZwAAHu8E/KPItPcAAAAASUVORK5CYII=";
export default function (pi: ExtensionAPI) {
  const log = (event: string, data: object = {}) => appendFileSync(process.env.MEDIA_PROBE_LOG!, JSON.stringify({ event, ...data }) + "\n");
  let interleave = false;
  let mutation: "clone" | "text" | undefined;
  pi.registerCommand("media-mutate-image", { handler: async args => { mutation = args === "clone" ? "clone" : "text"; log("mutation_armed", { mutation }); } });
  pi.registerCommand("media-interleave-image", { handler: async () => { interleave = true; log("interleave_armed"); } });
  pi.on("input", async event => {
    await Promise.resolve();
    if (event.source === "interactive" && event.text.startsWith("MEDIA_PRE_")) {
      pi.sendUserMessage([{ type: "text", text: event.text }, { type: "image", mimeType: "image/png", data: png }], { deliverAs: "followUp" });
      log("preceding_same_content", { text: event.text });
    }
    if (event.source === "extension" && !event.text && interleave) {
      interleave = false;
      // 使用独立对象，不能让观察器按共享图片对象把另一来源误当成本次发送。
      pi.sendUserMessage([{ type: "image", mimeType: "image/png", data: png }], { deliverAs: "followUp" });
      log("preceding_image_interleave");
    }
    if (event.source === "extension" && !event.text && mutation) {
      const mode = mutation;
      mutation = undefined;
      log("preceding_mutation", { mode });
      return { action: "transform", text: mode === "text" ? "前置扩展改写纯图文字" : event.text,
        ...(event.images ? { images: mode === "clone" ? event.images.map(value => ({ ...value })) : event.images } : {}) };
    }
    return { action: "transform", text: event.text, ...(event.images ? { images: [...event.images] } : {}) };
  });
}
