import { WriteStream } from 'node:tty';

// 仅宿主实验：getWindowSize 本身读缓存；新构造实例才在本次 Node 实现中同步查询内核。
// 只在有待接受候选的 Right 上调用，不在普通键入、render 或定时器中调用。
// 借用标准输出 1，不打开 /dev/tty，不碰私有 handle/binding；destroy 释放新建资源。
export function freshDimensions(): readonly [number, number] | undefined {
  if (!process.stdout.isTTY || process.stdout.fd !== 1) return undefined;
  const terminal = new WriteStream(1);
  try {
    const dimensions = terminal.getWindowSize();
    const [columns, rows] = dimensions;
    return Number.isInteger(columns) && columns > 0 && Number.isInteger(rows) && rows > 0
      ? dimensions : undefined;
  } finally {
    terminal.destroy();
  }
}
