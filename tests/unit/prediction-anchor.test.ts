import { describe, expect, it, vi } from "vitest";
import { resolvePredictionAnchor } from "../../src/prediction/anchor.js";

const assistantEntryId = "assistant";
const leafId = "metrics";
const metadata = () => ({
  id: leafId,
  parentId: assistantEntryId,
  type: "custom",
  customType: "jackice.message-metrics.v1",
  data: { version: 1, messageEntryId: assistantEntryId },
});

describe("resolvePredictionAnchor", () => {
  it("accepts the assistant leaf without reading any entry", () => {
    const getEntry = vi.fn(() => { throw new Error("unexpected read"); });
    expect(resolvePredictionAnchor({ leafId: assistantEntryId, assistantEntryId, getEntry }))
      .toEqual({ leafId: assistantEntryId, assistantEntryId, metadataVisits: 0 });
    expect(getEntry).not.toHaveBeenCalled();
  });

  it("accepts exactly one metrics v1 leaf bound to the assistant", () => {
    const getEntry = vi.fn(() => metadata());
    expect(resolvePredictionAnchor({ leafId, assistantEntryId, getEntry }))
      .toEqual({ leafId, assistantEntryId, metadataVisits: 1 });
    expect(getEntry.mock.calls).toEqual([[leafId]]);
  });

  it.each([
    [null, assistantEntryId],
    ["", assistantEntryId],
    [leafId, ""],
    ["", ""],
  ])("rejects empty identities without lookup (%s, %s)", (leafId, assistantEntryId) => {
    const getEntry = vi.fn(() => metadata());
    expect(resolvePredictionAnchor({ leafId, assistantEntryId, getEntry })).toBeUndefined();
    expect(getEntry).not.toHaveBeenCalled();
  });

  it.each([
    ["missing entry", undefined],
    ["wrong entry id", { ...metadata(), id: "other" }],
    ["message entry", { ...metadata(), type: "message" }],
    ["unknown custom", { ...metadata(), customType: "unknown" }],
    ["missing custom type", { ...metadata(), customType: undefined }],
    ["wrong parent", { ...metadata(), parentId: "other" }],
    ["null parent", { ...metadata(), parentId: null }],
    ["missing data", { ...metadata(), data: undefined }],
    ["null data", { ...metadata(), data: null }],
    ["array data", { ...metadata(), data: Object.assign([], { version: 1, messageEntryId: assistantEntryId }) }],
    ["empty data", { ...metadata(), data: {} }],
    ["primitive data", { ...metadata(), data: "metrics" }],
    ["wrong version", { ...metadata(), data: { version: 2, messageEntryId: assistantEntryId } }],
    ["string version", { ...metadata(), data: { version: "1", messageEntryId: assistantEntryId } }],
    ["wrong binding", { ...metadata(), data: { version: 1, messageEntryId: "other" } }],
    ["missing binding", { ...metadata(), data: { version: 1 } }],
  ])("rejects %s after exactly one lookup", (_label, entry) => {
    const getEntry = vi.fn(() => entry);
    expect(resolvePredictionAnchor({ leafId, assistantEntryId, getEntry })).toBeUndefined();
    expect(getEntry.mock.calls).toEqual([[leafId]]);
  });

  it("rejects two metadata records without traversing to the assistant", () => {
    const entries = new Map([
      [leafId, { ...metadata(), parentId: "previous-metrics" }],
      ["previous-metrics", { ...metadata(), id: "previous-metrics" }],
    ]);
    const getEntry = vi.fn((id: string) => entries.get(id));
    expect(resolvePredictionAnchor({ leafId, assistantEntryId, getEntry })).toBeUndefined();
    expect(getEntry.mock.calls).toEqual([[leafId]]);
  });

  it("does not read or propagate other entry or metadata fields", () => {
    const entry = metadata();
    Object.defineProperty(entry, "message", { get() { throw new Error("message read"); } });
    Object.defineProperty(entry.data, "tokens", { enumerable: true, get() { throw new Error("metadata read"); } });
    const getEntry = vi.fn(() => entry);
    expect(resolvePredictionAnchor({ leafId, assistantEntryId, getEntry }))
      .toEqual({ leafId, assistantEntryId, metadataVisits: 1 });
    expect(getEntry.mock.calls).toEqual([[leafId]]);
  });
});
