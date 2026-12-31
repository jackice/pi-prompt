# 长文本粘贴视觉与行为契约

来源：`pi-prompt × pi-sources × pi-ui` 长文本粘贴设计与实施计划 v1.2 §4、§5、§13、§17、§18。实现范围仅限 text-paste；媒体粘贴、原生 `shape=native`、RPC/print/json 保持既有行为。

## 触发与配置

```json
{
  "paste": {
    "enabled": true,
    "menuThresholdLines": 50,
    "menuThresholdBytes": 8192
  }
}
```

- 规范化换行后按行数或 UTF-8 字节达到阈值弹菜单；末尾单个换行不额外计空行。媒体路径优先于文本菜单。
- 非法 `paste` 子项单独回退默认并报告配置诊断，不破坏其他配置。
- `paste.enabled=false` 完全走既有输入路径；`shape=native` 不安装 BandEditor，不弹菜单；非 TUI 模式不弹菜单。
- 菜单不改变草稿直到选择确认；Esc 固定回退 Inline，不丢文本；Enter 只确认菜单，不发送消息。
- 同一编辑器同时仅一个菜单；菜单期间到达的完整帧进入有界 FIFO（最多 4 帧、总计 8 MiB）。超限前关闭当前菜单并以 Inline 结算当前与排队帧，再交还后续输入。切换会话取消旧菜单且不向新会话注入文本。
- 菜单可见时普通可打印输入进入 FIFO，即使 overlay 已聚焦；Enter、Esc、选择键不进入 FIFO。同块尾随 Enter 不会在菜单确认后自动提交；Esc 取消菜单并回退 Inline。
- Editor 替换（如 `/prompt-ui preset`）时，宿主转移的展开正文中的 Local file reference 会重新绑定为 marker，不重复写入引用。

## 菜单

`ChoiceListView` 只负责绘制；`PasteMenuController` 与 `PasteMenuComponent` 负责键盘、队列和生命周期。

```text
╭─ Pasted 153 lines · 8.0 KiB ───────────────────────────────────────────────╮
│ › Attach as a wrapped block                                                │
│   Wrap text with boundaries, collapsed                                     │
│   Attach as local file                                                     │
│   Save as a file; agent reads on demand                                    │
│   Paste inline                                                             │
│   Use native collapsed paste                                               │
│   Insert as editable text                                                  │
│   Insert full text into editor                                             │
│ ↑↓ Select · Enter Confirm · Esc Paste inline                                │
╰─────────────────────────────────────────────────────────────────────────────╯
```

- 选项固定顺序：Wrapped、Local file、Inline、Editable；默认 Wrapped。
- 菜单 overlay 固定在底部居中，底部边距最多 4 行并按终端实际可用高度扣除；极低高度时缩减边距，优先保证当前选项可见。
- 标题 `Pasted N lines · <size>`；大小低于 1024 字节显示整数 B，否则显示一位小数 KiB。
- 标准布局 11 行：单层圆角 `Panel`、水平 padding 1、垂直 padding 0、正文 8 行、帮助位于正文末行。
- width 24–39 或终端高度 7–10：单行选项、隐藏描述、短标签 `Wrapped block` / `Local file` / `Paste inline` / `Editable text`，帮助 `↑↓ Enter Esc`。
- 高度 3–6：无框单行视口，保留标题与帮助，至少一个可见选项且焦点跟随。
- width < 24 或高度 1–2：单行显示当前选项及可容纳的按键提示，优先当前选项。
- width 0 或可用行 0：不打开并回退 Inline；打开后缩到不可见时关闭并 Inline。
- 选中态为 accent `›`（ASCII `>`）+ accent bold label，描述 muted；不新增背景色 API 或不透明填充。
- 四项循环导航；上下键仅移动菜单焦点，不泄漏到底层编辑器。

## 四种模式

| 模式 | 编辑器草稿 | 模型收到 | Sources |
|---|---|---|---|
| Wrapped | Pi 原生折叠 marker | 随机不冲突边界包裹的完整原文 | 无新增 |
| Local file | `▧ #N` / ASCII `[file #N]` marker | 唯一序列化引用（真实绝对路径） | Attached；成功 read 后 Accessed |
| Inline | Pi 原生折叠 marker | 完整原文 | 无新增 |
| Editable | 完整可编辑正文 | 编辑后的正文 | 无新增 |

Wrapped 边界为独立成行的 `--- BEGIN ATTACHMENT paste-<uuid> ---` / `--- END ATTACHMENT paste-<uuid> ---`，不对原文做实体转义；UUID 冲突时重新生成。插入时根据展开后的光标前文本与后续输入在块前后补齐换行，保证边界不与周边正文粘连；Inline/Wrapped 通过公开 `ctx.ui.pasteToEditor` 进入原生折叠处理；Editable 通过 `insertTextAtCursor` 一次插入，单次 Undo 恢复原草稿。重入使用作用域 bypass guard，不调用宿主私有 API。粘贴正文中形如 `[paste #N ...]` 的字面文本会被保护，不参与宿主 native paste marker 展开。Pi 公共编辑器 API 会对 Inline/Wrapped/Editable 文本做原生规范化（CRLF→LF、Tab→4 空格及控制字符过滤）；Local file 始终按原始 UTF-8 字节保存，不应用该规范化。

交互模式展示持久化用户消息时，Wrapped 完整边界块折叠为单行 `` `[wrapped paste · N lines · <size>]` ``；这是仅用于展示的 Markdown transformer，不改写持久化消息与模型输入，重新打开会话时保持一致折叠。摘要按边界内正文统一统计，`countPasteLines` 自行处理末尾换行，保留真实空行。

## Local file 存储与引用

- 根目录：`<getAgentDir()>/attachments/pastes/<sha256(sessionId)>/<uuid>.md`。
- 目录 0700、文件 0600；独占临时文件完整写入后同目录原子发布，不覆盖既有文件；拒绝 symlink、非普通文件与越界路径。
- 单文件上限 8 MiB；单草稿最多 32 个文本文件；失败回退 Inline 并保留原文，不留下可提交的失败 chip。
- 存在任何 Local file 附件时，`/prompt-attach send` 与编辑器纯图发送入口均在预留快照前拒绝，保留正文和全部附件，并提示通过 Enter 正常提交。
- 文件路径与引用按原始 UTF-8 2048 字节上限校验；Sources 侧允许对应 `file://` URI 的百分号编码膨胀，但继续约束 envelope 16 KiB 预算。
- 唯一引用格式：

```text
[Local attachment: paste-<uuid>.md; read path: "<JSON-escaped absolute path>"]
```

- 文件保存原始 UTF-8 文本，不要求 Markdown；不记录正文到诊断日志。
- 文件卡片：`#N · File`，正文首行展示别名 `paste-N.md`，最多三行有界预览（省略符计入其中一行），footer 展示行数与大小；窄屏降级为 `#N · File · N lines · <size>` 并按宽度从右侧逐段省略；无图形协议时仍显示纯文本卡片，不触发 Kitty 探测或上传；混合附件无图形协议时文本卡片继续显示，媒体以元数据卡片降级。
- 准备中显示 `Preparing…`；失败回退 Inline。文本文件不进入 `Image[]`、图片数量限制、视觉能力 gate 或 Kitty 图像预览。卡片预览先清洗 Tab、C0/C1 控制字符与双向控制字符，原文文件内容不受影响。
- paste-only 模式（`attachments.enabled=false`、`paste.enabled=true`）仍支持 `/prompt-attach discard-unconfirmed` 以解除待确认提交占用。
- 删除 marker 解除草稿引用；Undo 可恢复引用，文件不立即删除。删除过程中每一步 Undo 的显示文本与模型展开文本保持一致；不可恢复的失败/归档丢弃项经 Undo 不会重新留下可提交的字面 marker。已提交文件视为不可变，保留至用户显式清理。

## 提交证据

- 正常提交时文本文件引用与媒体附件共享唯一提交快照；`pi-prompt.attachments` 协议不变。
- 新增 `pi-prompt.pastes` version 1 custom entry：仅元数据（`id,path,title,sha256,bytes,lines,reference`），不存正文；每条最多 32 个文件、64 KiB。
- 仅当最终持久化用户消息含精确完整引用单元时写入；写入前后核对 session 与 user 祖先；失败只诊断，不重发。
- 提交前有界异步校验文件存在与 sha256；缺失或变化阻止该次提交并提示恢复或移除引用。
- 校验失败恢复草稿时以完整展开正文为基础并重映射 marker 范围与光标，Inline 原文不因宿主 paste 注册表清空而丢失；若异步校验期间用户已输入新草稿，则按原草稿在前、新输入在后的顺序合并并保留双方 marker 与展开文本，不静默覆盖；恢复后可再次提交，删除 marker 后只提交剩余正文。

## 测试映射

- `tests/unit/paste-menu.test.ts`：四模式、队列上限、8 MiB、取消/切换会话、组件宽度/高度与按键。
- `tests/unit/paste-editor.test.ts`：阈值分流、Wrapped/Inline/Editable、Undo、跨块帧、溢出交还原生、文本文件 marker 与引用展开。
- `tests/unit/paste-file.test.ts`：引用唯一序列化、0700/0600、原子发布、symlink/超限拒绝、预览预算。
- `tests/unit/paste-record.test.ts`、`paste-store.test.ts`、`paste-submission.test.ts`：schema、快照、提交校验与双 custom entry。
- `tests/host/paste-pty-probe.py`：真实 Pi 1.9.1 PTY 验证四种模式、实际消息、文本文件与 `pi-prompt.pastes`。
