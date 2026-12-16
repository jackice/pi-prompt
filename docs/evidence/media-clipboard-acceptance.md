# 0.6.1 系统剪贴板实机验收

2026-12-16，macOS、官方 Pi 1.9.1、独立真实 Ghostty/tmux 窗口。源码入口和隔离安装的 0.6.1 发布包入口各执行一轮，均退出 0，**32/32 断言通过**，截图已目视复核。未修改用户配置或现有 pane。

## 执行方式

```sh
uv run --with pillow python tests/host/media-clipboard.py --production-frozen
uv run --with pillow python tests/host/media-clipboard.py --production-frozen \
  --entry "$INSTALLED_PI_PROMPT_ENTRY" \
  --out docs/evidence/clipboard/installed/result.json
```

`INSTALLED_PI_PROMPT_ENTRY` 指向隔离安装发布包的 `index.ts`。需安装 Swift/AppKit、Ghostty、tmux、ffmpeg、ffprobe，且系统允许窗口截图。生产入口须先冻结；驱动不改生产代码。

发布包 SHA-256：`dd433e0a37b6560f0fd0cda08ba0d2e3296e7f740983ce4efa9537ce75e18529`。

## 结果

| 场景 | 验收结果 |
| --- | --- |
| 原生 PNG 字节 | 真实 NSPasteboard 图像，经官方 Ctrl+V 回调生成临时 PNG，再由生产附件链显示缩略图 |
| 复制 PNG 文件 | 含中文、空格的文件 URL 被导入为附件，缩略图可见 |
| 复制视频文件 | 开启视频后显示六帧彩色 contact sheet；不直接发送视频 |
| 已有草稿与 Enter | 三种媒体均完整保留已有草稿；provider 实收一个 image，hash 匹配独立准备基准，正文不含源路径或临时路径 |
| 普通文本 | 精确追加到原有草稿，不创建附件 |
| 默认视频关闭 | 警告并保留官方回调产生的完整路径文本，不创建附件 |
| clear / reload | owned image ID 均有定向 delete，缩略图与附件状态消失 |
| 剪贴板恢复 | 两轮均完整恢复原有全部 items/types/data，恢复后逐项逐字节比对 `verified=true` |

## 证据与边界

本地完整证据位于 `docs/evidence/clipboard/`；安装包轮位于其 `installed/` 子目录，包含结果 JSON、原始终端/事件归档、窗口截图、视觉复核 JSON 和截图拼图。原始大体积证据不随本记录提交。

- 输入是 tmux 发送的原始单字节 `0x16`；公开只读输入观察器确认官方收到 Ctrl+V。未用 bracketed paste、主动 `insertText` 或替换官方回调。
- Swift/AppKit 助手将原剪贴板全部表示仅保存在内存；Python `finally` 请求恢复，助手也会在 EOF/等待超时后恢复。日志不包含原用户剪贴板内容、类型名或摘要。不承诺恢复原数据提供者的惰性行为或所有权，只验证读取到的全部字节。
- 独立本地 provider 观察生产提交后的实际消息，不是远端模型验收。未覆盖物理键盘、Finder 菜单自身、其他操作系统/终端、强杀或 Kitty 终端 ACK。
- owned delete 指终端图像 ID 清理；不将官方剪贴板临时文件删除作为生产扩展责任。
