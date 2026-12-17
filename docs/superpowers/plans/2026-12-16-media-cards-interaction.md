# OMP 风格附件卡片与直接删除

> 历史计划：对应 0.6.2 的两步选择删除交互。0.6.3 已由内联附件编号方案替代；本文及 `tests/host/media-cards.py` 保留用于旧版本复现，不作为当前版本的交互验收标准。当前依据见 `2026-12-17-inline-attachment-markers.md`。

依据：媒体最终计划 v1.1、用户左右对照图及本轮明确修复授权。主会话执行接线，OMP task 执行独立卡片和实机驱动，最终 reviewer 只读复审。未授权发布。

## 文件边界
- widget.ts / attachments-widget.test.ts：紧凑带边框卡片、选中态、尺寸、异常状态；维持图形帧和定向删除契约。
- commands.ts / native-editor.ts / integration/pi.ts 及对应测试：附件选中、左右切换、Backspace/Delete 删除、Escape/普通输入退出选择，移除自然导入成功通知。
- tests/host/media-cards.py：独立 Ghostty 官方 Pi 生产入口外观及键盘删除验收。
- docs/media-attachments.md：更新交互说明。

## 交互契约
- 空编辑器 Backspace 先选择最后一个可见附件，下一次 Backspace 或 Delete 删除所选；Left/Right 在选中附件间移动；Escape 取消选择；其他普通输入取消选择并原样交宿主。
- 非空草稿 Backspace/Delete 完全原生；不拦截 Enter、IME、粘贴、Ctrl+C/D。keyup 不触发选择/删除；reserved 不允许选删。
- selectedId 由 AttachmentCommands 持有；graphics 通过 labels.selectedId getter 读取；选择改变仅请求重绘，不重制备图形。
- 卡片标题图标+#n，底部尺寸，选中边框高亮；ready 不显示文件长名、ready、空闲和常驻附件说明。preparing/failed/reserved保留必要状态；status/list 命令仍完整诊断。
- 最大10行；两列/四列、窄窗文本fallback；不按DCS字符串计宽；静态重绘不得重传。

## 执行与验收
- [ ] 先补删除交互及卡片消费者失败测试，再实现。
- [ ] 运行 npm run typecheck；vitest run tests/unit/band-editor.test.ts tests/unit/attachments-commands.test.ts tests/unit/attachments-widget.test.ts tests/unit/attachments-integration.test.ts tests/unit/pi-integration.test.ts（实际文件以现有路径为准）。
- [ ] 实机至少 regular/fullscreen 单/双图卡片、真实截图媒体、空输入两次Backspace删除、非空草稿保护、左右选择、Escape、reserved保护、clear/reload定向清理。
- [ ] 独立reviewer：无P0/P1再交付。不自动提交或发布。
