import { describe, expect, it } from "vitest";

import { MediaPasteParser, parseMediaPaths, type MediaPasteEvent } from "../../src/attachments/paste.ts";

const START = "\x1b[200~";
const END = "\x1b[201~";
const wrap = (payload: string) => START + payload + END;
const input = (events: MediaPasteEvent[]) => events.filter(event => event.type === "input").map(event => event.data).join("");
const media = (events: MediaPasteEvent[]) => events.filter(event => event.type === "media");

function stream(chunks: string[], options?: ConstructorParameters<typeof MediaPasteParser>[0]) {
  const parser = new MediaPasteParser(options);
  const events = chunks.flatMap(chunk => parser.feed(chunk));
  return { parser, events };
}

describe("parseMediaPaths", () => {
  it("在调用方已证明的粘贴边界复用同一严格完整payload契约", () => {
    expect(parseMediaPaths("/tmp/截图\\ 空格.png '/tmp/录屏 a.mp4'")).toEqual(["/tmp/截图 空格.png", "/tmp/录屏 a.mp4"]);
    expect(parseMediaPaths("请看 /tmp/a.png")).toBeUndefined();
    expect(parseMediaPaths("/tmp/未引用 空格.png")).toBeUndefined();
    expect(parseMediaPaths("file:///tmp/a.png")).toBeUndefined();
  });
});

describe("MediaPasteParser", () => {
  it("只识别明确的完整paste事件，不扫描普通输入或消息路径", () => {
    const plain = "/Users/me/Desktop/截图.png";
    const parser = new MediaPasteParser();
    expect(parser.feed(plain)).toEqual([{ type: "input", data: plain }]);
    expect(parser.feed("请看 " + plain)).toEqual([{ type: "input", data: "请看 " + plain }]);
    expect(parser.feed(wrap(plain))).toEqual([{ type: "media", paths: [plain], raw: wrap(plain) }]);
  });

  it("解码截图式反斜杠空格、引号、中文及多个本地媒体路径", () => {
    const payload = "/Users/me/Desktop/截屏\\ 2026-12-16\\ 下午3.41.59.png '/tmp/中文 空格.jpg'\n\"./录屏 clip.MOV\" ../a.webp ~/b.jpeg";
    expect(new MediaPasteParser().feed(wrap(payload))).toEqual([{
      type: "media", paths: ["/Users/me/Desktop/截屏 2026-12-16 下午3.41.59.png", "/tmp/中文 空格.jpg", "./录屏 clip.MOV", "../a.webp", "~/b.jpeg"], raw: wrap(payload),
    }]);
  });

  it("按shell规则保留引号内的字面反斜杠与转义单引号", () => {
    const payload = "'/tmp/a\\b.png' '/tmp/it'\\''s.jpg' \"/tmp/a\\ b.webp\"";
    expect(media(new MediaPasteParser().feed(wrap(payload)))[0]?.paths).toEqual(["/tmp/a\\b.png", "/tmp/it's.jpg", "/tmp/a\\ b.webp"]);
  });

  it.each([
    "请看 /tmp/a.png", "/tmp/a.png 然后分析", "/tmp/a.png /tmp/readme.txt", "/tmp/a.gif", "", "   ",
    "file:///tmp/a.png", "https://example.com/a.png", "sftp://host/a.png", "file\\:///tmp/a.png",
    "/tmp/a.png; touch /tmp/pwn", "/tmp/$(touch pwn).png", "/tmp/`touch pwn`.png", "\"/tmp/$HOME.png\"",
    "/tmp/*.png", "/tmp/a.png\x00", "/tmp/a\x1b[31m.png", "/tmp/a\x07.png", "/tmp/a\x85.png", "/tmp/a\u202e.png",
    "'/tmp/a.png", "/tmp/a.png\\", "'/tmp/a\n.png'", "/tmp/a\\\n.png",
  ])("完整原样回退混合文字、非媒体、URI或不安全语法 %#", payload => {
    const raw = wrap(payload);
    const events = new MediaPasteParser().feed(raw);
    expect(media(events)).toEqual([]);
    expect(input(events)).toBe(raw);
  });

  it("起止marker任意分块都不丢失字节或重复识别", () => {
    const raw = wrap("/tmp/中文\\ 空格.png");
    for (let start = 1; start < START.length; start++) {
      for (let end = 1; end < END.length; end++) {
        const endAt = raw.length - END.length;
        const { parser, events } = stream([raw.slice(0, start), raw.slice(start, endAt + end), raw.slice(endAt + end)]);
        expect(events).toEqual([{ type: "media", paths: ["/tmp/中文 空格.png"], raw }]);
        expect(parser.pending).toBe(false);
      }
    }
    expect(media(stream([...raw]).events)).toEqual([{ type: "media", paths: ["/tmp/中文 空格.png"], raw }]);
  });

  it("保留同块paste前后的普通文字及多个独立paste的顺序", () => {
    const a = wrap("/tmp/a.png");
    const b = wrap("/tmp/b.mp4");
    expect(new MediaPasteParser().feed("前" + a + "中" + b + "后")).toEqual([
      { type: "input", data: "前" }, { type: "media", paths: ["/tmp/a.png"], raw: a },
      { type: "input", data: "中" }, { type: "media", paths: ["/tmp/b.mp4"], raw: b }, { type: "input", data: "后" },
    ]);
  });

  it("取消或截断通过flush完整回退，并能立即处理下一paste", () => {
    for (const raw of ["\x1b", START.slice(0, 4), START + "/tmp/a.png", START + "/tmp/a.png" + END.slice(0, 4)]) {
      const parser = new MediaPasteParser();
      const events = [...parser.feed(raw)];
      expect(parser.pending).toBe(true);
      events.push(...parser.flush());
      expect(input(events)).toBe(raw);
      expect(media(events)).toEqual([]);
      expect(parser.pending).toBe(false);
      expect(parser.flush()).toEqual([]);
      expect(media(parser.feed(wrap("/tmp/b.png")))[0]?.paths).toEqual(["/tmp/b.png"]);
    }
  });

  it("大payload超限立即释放并流式回退，终止marker跨块后恢复识别", () => {
    const parser = new MediaPasteParser({ maxPayloadLength: 32 });
    const huge = "/tmp/" + "a".repeat(1024 * 1024) + ".png";
    const beforeEnd = parser.feed(START + huge);
    expect(input(beforeEnd)).toBe(START + huge);
    expect(media(beforeEnd)).toEqual([]);
    const tail = [...parser.feed(END.slice(0, 3)), ...parser.feed(END.slice(3) + wrap("/tmp/a.png"))];
    expect(input(tail)).toBe(END);
    expect(media(tail)).toEqual([{ type: "media", paths: ["/tmp/a.png"], raw: wrap("/tmp/a.png") }]);
    expect(parser.pending).toBe(false);
  });

  it("payload预算在分块及临界marker下相同，并限制路径数量", () => {
    const payload = "/tmp/a.png";
    expect(media(stream([...wrap(payload)], { maxPayloadLength: payload.length }).events)[0]?.paths).toEqual([payload]);
    const over = stream([...wrap(payload)], { maxPayloadLength: payload.length - 1 }).events;
    expect(media(over)).toEqual([]);
    expect(input(over)).toBe(wrap(payload));
    const many = wrap("/tmp/a.png /tmp/b.jpg");
    const events = new MediaPasteParser({ maxPaths: 1 }).feed(many);
    expect(media(events)).toEqual([]);
    expect(input(events)).toBe(many);
  });


  it("启用 textPaste 后完整非媒体帧发 text-paste，普通输入和分块仍为 input", () => {
    const parser = new MediaPasteParser({ textPaste: true, maxPayloadLength: 8 * 1024 * 1024 });
    const raw = wrap("普通文本\n第二行");
    expect(parser.feed(raw)).toEqual([{ type: "text-paste", text: "普通文本\n第二行", raw }]);
    expect(parser.feed("前文" + raw + "后文")).toEqual([
      { type: "input", data: "前文" },
      { type: "text-paste", text: "普通文本\n第二行", raw },
      { type: "input", data: "后文" },
    ]);
    expect(parser.feed(START.slice(0, 3))).toEqual([]);
    expect(parser.feed(START.slice(3) + "a" + END.slice(0, 2))).toEqual([]);
    expect(parser.feed(END.slice(2))).toEqual([{ type: "text-paste", text: "a", raw: wrap("a") }]);
  });

  it("maxPayloadBytes 按 UTF-8 字节而非 UTF-16 长度限制文本帧", () => {
    const raw = wrap("中中");
    const parser = new MediaPasteParser({ textPaste: true, maxPayloadLength: 100, maxPayloadBytes: 5 });
    const events = parser.feed(raw);
    expect(events.some(event => event.type === "text-paste")).toBe(false);
    expect(input(events)).toBe(raw);
    const ok = new MediaPasteParser({ textPaste: true, maxPayloadLength: 100, maxPayloadBytes: 6 });
    expect(ok.feed(raw)).toEqual([{ type: "text-paste", text: "中中", raw }]);
  });

  it("textPaste 仍优先识别媒体路径，超限帧流式回退为 input", () => {
    const parser = new MediaPasteParser({ textPaste: true, maxPayloadLength: 32 });
    expect(parser.feed(wrap("/tmp/a.png"))).toEqual([{ type: "media", paths: ["/tmp/a.png"], raw: wrap("/tmp/a.png") }]);
    const huge = wrap("x".repeat(64));
    const beforeEnd = huge.slice(0, huge.length - END.length);
    const events = parser.feed(beforeEnd);
    expect(events.some(event => event.type === "text-paste")).toBe(false);
    expect(input(events)).toBe(beforeEnd);
    expect(input(parser.feed(END))).toBe(END);
  });

  it("普通转义序列与伪marker不丢字节，嵌套start不劫持原paste", () => {
    for (const plain of ["\x1b[A", "x\x1b[20x", "\x1b\x1b[20x", END]) {
      const { parser, events } = stream([...plain]);
      expect(input([...events, ...parser.flush()])).toBe(plain);
      expect(media(events)).toEqual([]);
    }
    const nested = wrap("/tmp/a.png" + START + "/tmp/b.png");
    const events = new MediaPasteParser().feed(nested);
    expect(input(events)).toBe(nested);
    expect(media(events)).toEqual([]);
  });
});
