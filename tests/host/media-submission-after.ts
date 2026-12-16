import { appendFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// H0 第二个独立扩展：必须排在附件 transform 后，验证真实扩展组合。
export default function (pi: ExtensionAPI) {
  const log = (event: string) => appendFileSync(process.env.MEDIA_PROBE_LOG!, JSON.stringify({ event }) + "\n");
  pi.on("input", event => {
    if (event.text === "MEDIA_AMBIGUOUS" && event.source === "interactive") {
      pi.sendUserMessage([{ type: "text", text: event.text }, { type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFElEQVR4nGP4z8DAAMIM////ZwAAHu8E/KPItPcAAAAASUVORK5CYII=" }]);
      log("other_source_same_content");
      return { action: "handled" };
    }
    if (event.text === "MEDIA_HANDLED" || (event.source === "interactive" && event.text === "MEDIA_PRE_HANDLED")) { log("handled"); return { action: "handled" }; }
    if (event.text === "MEDIA_REPLACE") {
      log("replaced");
      return { action: "transform", text: event.text, images: [{ type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGNgYPgPhCAEJAAa8wP9N/j2EgAAAABJRU5ErkJggg==" }] };
    }
    if (event.text === "MEDIA_STRIP") { log("stripped"); return { action: "transform", text: event.text, images: [] }; }
    if (event.text === "MEDIA_THROW") { log("handler_throw"); throw new Error("H0 后置扩展故障"); }
  });
}
