import { appendFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const mode = process.env.MEDIA_H2_THIRD_PARTY_MODE ?? "propagate";

function log(event: string, data: object): void {
  const path = process.env.MEDIA_H2_THIRD_PARTY_LOG;
  if (!path) return;
  appendFileSync(path, JSON.stringify({ event, mode, ...data }) + "\n");
}

export default function thirdParty(pi: ExtensionAPI): void {
  pi.on("input", async event => {
    log("third_party_input", {
      source: event.source,
      text: event.text,
      images: event.images?.length ?? 0,
    });
    if (event.source !== "interactive") return;
    if (mode === "handled") return { action: "handled" };
    if (mode === "strip") return { action: "transform", text: event.text, images: [] };
    if (mode === "propagate") {
      return { action: "transform", text: event.text, ...(event.images ? { images: [...event.images] } : {}) };
    }
  });
}
