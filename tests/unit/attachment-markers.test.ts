import { describe, expect, it } from "vitest";
import { AttachmentMarkers } from "../../src/composer/attachment-markers.ts";

describe("AttachmentMarkers", () => {
  it("strips only registered ID ranges, not identical handwritten text", () => {
    const model = new AttachmentMarkers();
    model.add("image", 1, 5);
    expect(model.strip("▧ #1 ▧ #1尾")).toBe("▧ #1 尾");
  });

  it("uses UTF16 offsets and the actual insertion cursor for repeated text", () => {
    const model = new AttachmentMarkers();
    model.add("image", 1, 1);
    model.observe("a▧ #1", "aa▧ #1", 0, 1);
    model.observe("aa▧ #1", "😀\n中文aa▧ #1", 0, 5);
    expect(model.ranges).toEqual([{ id: "image", start: 7, end: 11 }]);
    expect(model.strip("😀\n中文aa▧ #1")).toBe("😀\n中文aa");
  });

  it("reports surviving marker fragments after a deletion crossing the range", () => {
    const model = new AttachmentMarkers();
    model.add("image", 1, 2);
    const change = model.observe("前文▧ #1尾", "前#1尾", 4, 1);
    expect(change.removed).toEqual(["image"]);
    expect(change.fragments).toEqual([{ start: 1, end: 3 }]);
    expect(model.ranges).toEqual([]);
  });

  it("retains range provenance for undo without recreating attachments", () => {
    const model = new AttachmentMarkers();
    model.add("old-id", 1, 0);
    model.remember("▧ #1");
    model.clear();
    expect(model.historical("▧ #1")).toEqual([{ id: "old-id", start: 0, end: 4 }]);
    expect(model.ranges).toEqual([]);
    expect(model.historical("手写#1")).toBeUndefined();
  });
});
