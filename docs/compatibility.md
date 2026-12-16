# 兼容性与动态探针

## 媒体附件（0.6.0，指定环境有限验收）

图片/视频附件的当前实测宿主为官方Pi1.9.1、Node25.9.0、macOS arm64；图片准备的开发依赖类型仍为Pi/pi-tui1.7.0，不以静态类型检查代替实际宿主。运行依赖范围为pi-ui `^0.11.6`，图形候选使用公开 `/image`，G0-V仅在H0探针层有限签收。文本G0-S/G1/G2/G4/G5/G6历史签收保持；图形H3/H6已完成实际安装包GUI、回滚、微基准及独立双评审；702项测试通过、1项既有opt-in跳过。验收只覆盖明确记录的环境，不代表全平台或任意退出路径。

图形候选只在确认安全的 Ghostty 单层tmux、单client可见pane、auto/showImages和passthrough启用时提供缩略图，其余纯文本降级；图片/视频拼图可提交；原生Ctrl+V自动缩略图、空白Enter纯图、原生历史大图不在支持范围。无确认回执、同内容来源歧义、宿主重编码或超64MiB会话/48MiB行时保守保留，不自动重发。后置剥图组合不fail-closed。详细配置及边界见[媒体附件说明](media-attachments.md)，阶段证据保留在本地 `docs/evidence/media-*.json`（不随npm包发布）。

## 0.3.0 自动命名 v1.2

在 `aa27c66` 加候选工作树改动上验证。依赖使用 npm 发布包 Pi / pi-tui 1.7.0、pi-ui 0.9.0，Node 25.9.0。旧版空标题的既有 93 个测试保留，候选共有 135 个测试通过。类型检查、性能门禁和打包预检通过。

| 范围 | 验证结果 |
|---|---|
| TUI 初次任务 | 问候不命名，首条符合条件的输入写入一次，第二条任务保留名称。启动时由 Pi 标记为 interactive 的初始任务也可触发 |
| 恢复和切换 | 正常退出后，自动标题在新进程的 `/resume` selector 及 composer 可见。恢复无名会话后可以命名，`/new` 从空标题开始。实机打开 `/tree` 并执行 `/fork`，保留宿主的名称语义 |
| 手动名称 | `/name` 能覆盖自动名称。测试扩展通过公开 setter 清空后，同一打开会话不再自动写入。先有手动名称和旧上下文延迟事件由集成测试覆盖 |
| 并行实例改名 | 两个隔离的 Pi 1.7.0 实例打开同一合成无名会话。第二个实例先用 `/name` 设置手动标题，第一个实例未感知该修改，随后按其内存状态追加自动标题。磁盘按顺序记录两个名称，符合当前实例可见性边界 |
| 输入来源和资格 | 扩展注入、排队输入、RPC、`--no-session` 和显式关闭均未写入名称。原生和 borderless 预设可切换 |
| 输入扩展链 | 前序 transform 后使用转换文本；后序 handled 可以截断消息。后置拦截和认证预检拒绝均可在本次运行显示标题，两个新会话都未生成磁盘文件 |
| 请求变化 | 本地固定响应模型对同一任务分别执行打开和关闭测试，各收到一次请求，请求体均为 5476 字节 |

真实宿主使用 115×28 的隔离 tmux PTY、临时 agent/session 目录以及固定的本机测试模型。旧设计对逐消息持久化确认和跨进程名称保护的要求由 v1.2 的输入触发和当前实例名称保护语义替代。自动名称可能先进入内存，随首条成功保存的对话入盘。当前实例未感知的 selector 或其他进程改名沿用宿主行为。

中文 IME 候选框未实测。旧上下文、setter 异常和抑制状态由集成测试覆盖。

## 0. 0.2.2 空标题与依赖升级

### 0.1 环境与依赖解析

| 项 | 值 |
|---|---|
| Pi | 1.7.0（`devDependencies` 精确锁定，实测包路径 `node_modules/@earendil-works/pi-coding-agent`） |
| `@earendil-works/pi-tui` | 1.7.0（同上，锁文件解析） |
| `@jackice/pi-ui` | 0.9.0（运行依赖精确锁定；`latest` 仍指向 0.4.2，`next` 为 0.9.0） |
| Node / npm | v25.9.0 / 11.15.0 |
| 锁文件 | `package-lock.json` SHA-256 `6a9041a66800dc28da2ab7681e5566a4ec02a0ea2c8311e0fc4b6d079b1c0e7d` |
| 隔离依赖树 | 基线与候选各在临时检出中 `npm ci`，`npm ls --all` 输出一致 |
| 平台 | macOS arm64，tmux + Ghostty PTY |

基线为 `5e9006a07d7d177098336aaf031f35929a8097e6` 的源码副本，候选提交 `9e657bb8f2707be97d574e20d1e1020f06c18c7e`（门禁与 PTY 验收在该提交的工作树上执行）；两者使用同一锁文件与同一依赖树，生产验收通过实际包路径与版本核验，未使用全局包或工作区软链接。

### 0.2 门禁

| 项 | 基线 | 候选 |
|---|---|---|
| `npm run typecheck` | 通过 | 通过 |
| `npm test` | 7 文件 / 75 用例通过 | 9 文件 / 91 用例通过 |
| `npm run bench`（既有 3 场景，2 轮） | 状态带 p95 0.022–0.025、紧凑 0.010–0.013、`BandEditor.render` 0.013–0.018 ms | 状态带 p95 0.023–0.025、紧凑 0.013、`BandEditor.render` 0.018–0.021 ms |
| `git diff --check` | — | 无输出 |
| `npm pack --dry-run` | — | 24 个文件 / 201 kB 解包，包含 `src/session-title.ts`，不含 `tests`/`scripts`/`node_modules` |

新增标题路径测量见 [性能记录 §0](performance.md)。

### 0.3 标题行为（U01–U04）

| ID | 输入 | 结果 |
|---|---|---|
| U01 | 无名、空白名、仅含控制字符的名称 | 右侧为空；无目录、品牌、占位文本或颜色转义；状态行与输入行保持 |
| U02 | 宽度 1/2/20/40/80/120/200；中文、`e´`、`👩‍💻`、长名称；CSI/OSC/未闭合序列 | 行宽不超过输入宽度；组合字符与 ZWJ 整簇保留或整簇省略；控制序列不进入标题 |
| U03 | band、borderless、native、禁用、非 TUI、第三方编辑器占用、多行草稿、滚动、补全 | 各形态正确；baseline 与候选逐行对比只差异 heading 行（基线显示 cwd，候选为空） |
| U04 | `/name 任务甲` → `/new` → 提交任务 → `/resume` 选择任务甲 | 依次显示任务甲、空、空（提交任务后仍为空）、任务甲 |

U03 对比方法：同一 tmux 尺寸（120×30 / 100×24）、同一 mock provider 与隔离 agent 目录，分别加载基线与候选入口，逐行 `diff` 捕获结果。除 heading 行与扩展路径行外无差异：多行草稿 gutter、`↑N ↓M` 滚动行、补全缩进、borderless `❯`、native 上下边框均一致。

### 0.4 U04 操作记录

| 项 | 值 |
|---|---|
| 启动 | `PI_CODING_AGENT_DIR=/tmp/pp-tui/agent node_modules/.bin/pi --no-extensions -e <candidate>/index.ts --session-dir /tmp/pp-tui/sessions --provider mock --model mock-1 --no-skills --no-prompt-templates --no-context-files` |
| 测试模型 | 本机 `127.0.0.1:8787` 的 OpenAI 兼容 mock，固定回复，无外部请求 |
| 会话目录 | `/tmp/pp-tui/sessions`，两个会话 |
| 名称条目 | 已命名会话 `session_info` = 1（来自 `/name 任务甲`）；未命名会话 = 0 |
| 结论 | 扩展未写入任何名称；恢复到无名称会话时右侧为空 |

### 0.5 未运行

| 项 | 状态 | 原因 |
|---|---|---|
| 真实鼠标点击/拖选位置 | PASS（后续复测） | Pi 1.7.0、100×24 隔离 tmux PTY。注入 SGR 按下与释放后，`abcdef` 在第 7 列点击处插入 `X` 得到 `abcXdef`；注入拖动后，终端捕获显示目标字符范围反显 |
| 真实 CJK IME 候选框 | NOT RUN | 无图形输入法自动化；宽字符与组合字符由 U02 单测覆盖 |
| 真实宿主延迟 `session_info_changed` 注入 | NOT RUN | 宿主无公开注入入口；由 `tests/unit/extension.test.ts` 用旧上下文事件验证零更新，真实 switch/resume 无串扰 |
| 0.2.2 自动命名 | 未包含 | 此行记录旧版范围。后续自动命名按上面的 v1.2 方案交付 |

后续复测覆盖了控制串终止边界和重新打开同 ID 会话后旧 manager 的消息刷新。隔离依赖下类型检查、93 个测试、标题路径性能门禁和打包预检通过。真实 PTY 中用 `/name` 写入包含 ZWJ emoji 的名称，标题保留完整字素；`/new` 后右侧为空。

### 0.6 0.2.0 堆叠输入区（历史）

Pi 1.6.0、macOS arm64、隔离配置，使用 tmux 全屏 120×26、48×26、36×26 和 80×4。测试模型只连接本机临时 HTTP 服务，未使用外部模型。

| 场景 | 实际结果 |
|---|---|
| `none` 空闲 | 无标题显示 cwd，有标题显示标题；状态之下是最末输入行，无预留空白 |
| `none` 运行／重试 | 原生 `Working` 或 `Retrying` 和标题同在首行；48 列先截断标题，保留 Escape 取消提示；取消后恢复空闲 |
| 详情／36 列／补全 | 非零输出量在输入上方单列；窄屏保留模型摘要及 `272K`；补全在输入之后 |
| 80×4 裁剪 | 详情和输入可见时点击正文，再按键，`abcdef` 在点击处变为 `abcXdef` |
| `borderless` | 保持相同行序，输入前缀改为 `❯` |
| `none` → `native` | `/reload` 恢复 Pi 原生底栏；空闲和运行时均紧接着输入、无固定空行 |
| 旧值 | `inline` 会在启动／重载给出改为 `none` 的诊断 |
| 编辑器冲突 | 外部扩展已拥有编辑器时保留底栏、显示告警，`/prompt-ui status` 标明 `none` 未安装 |

以下 §1–6 保留为 0.1.x 历史记录。

## 1. 环境

| 项 | 值 |
|---|---|
| Pi | 1.6.0（`faac585884ae2c013a6b1400f3e9e77f10b34bac` tag 对应版本） |
| Node | v25.9.0 |
| OS | macOS 25.6.0 arm64 |
| 终端 | tmux 3.x + Ghostty（PTY 冒烟） |
| `@jackice/pi-ui` | 0.5.0（本地构建产物） |
| 隔离配置 | `PI_CODING_AGENT_DIR=/tmp/pi-prompt-agent` |

真实 Pi PTY 使用本地包 `/Users/jackice/dev/src/github.com/jackice/pi-prompt`，未连接付费模型、未发送 LLM 请求。启动时无可用模型，只验证 UI 与生命周期。

## 2. 使用的公开契约

| 契约 | 来源 | 用途 |
|---|---|---|
| `CustomEditor` | `@earendil-works/pi-coding-agent` | 保留 app keybindings 与原生编辑行为 |
| `Editor.renderTopBorder/renderBottomBorder` | `protected` 公共类型 | 在一次同步 render 内捕获原生边界 |
| `Editor.render(handleMouse/getPaddingX/setPaddingX)` | `@earendil-works/pi-tui` | 宽度布局与鼠标坐标映射 |
| `EditorComponent` / `EditorFactory` | extension types | `setEditorComponent` 安装/恢复 |
| `ctx.ui.getEditorComponent()` | extension UI | 所有权检查与 reload 重装 |
| `ctx.getContextUsage()` | ExtensionContext | Context Gauge |
| `ctx.sessionManager.getEntries()` | ReadonlySessionManager | 全文件 usage ledger |
| `ctx.model` / `pi.getThinkingLevel()` | 公共 API | Model 段 |
| `ctx.ui.setFooter(footerData)` | extension UI | 仅 `footerMode=replace` |
| `FooterDataProvider.getGitBranch/onBranchChange/getExtensionStatuses` | ReadonlyFooterDataProvider | replace bridge / Git fallback |
| `pi.exec("git", ...)` | ExtensionAPI | 异步 Git provider |

未使用：私有字段、Reflect、deep import、monkey patch、`setFooter(undefined)` 盲清、原生 editor 源码复制。

## 3. 静态契约（已核对）

1. 原生 `Editor.render` 顺序：top border → visible input rows → bottom border → autocomplete rows。
2. `handleMouse` 以 `renderedVisibleLineCount + 2` 作为 autocomplete 起始行，x 会再减去原生 padding。
3. `paddingX` 在宿主的 `setEditorComponent` 中从默认 editor 复制；运行中设置变更会调用 `setPaddingX`。
4. `CustomEditor` 默认 `embedWorkingStatus=false` 时，宿主把 working/compaction/retry 指示器放进独立 `statusContainer`，不占 band 行数。
5. 宿主 `resetExtensionUI()` 在 reload/switch 时先 `setExtensionFooter(undefined)`、`setCustomEditorComponent(undefined)`，再触发新 `session_start`。
6. `setCustomEditorComponent` 自动复制草稿、padding、autocomplete provider 与 app action handlers。

## 4. 动态 PTY 证据

| 场景 | 观察 |
|---|---|
| 启动 | 状态行 `φ > unknown ? ──…`、`╰─`、原生 footer 两行；无上下横线 |
| 输入 | 文本进入原生 editor，band 不改变提交内容 |
| 多行 | 首行 `╰─`，续行 3 列 gutter，末尾滚动行 `↑4 ↓0` |
| 30 列 | 状态行仍单行，不挤压输入 |
| 150 列 | gauge 弹性铺满，段不换行 |
| `/prompt-ui status` | owner=editor、footer=native、config default、已知缺失字段 |
| `/prompt-ui preset native` | 恢复原生上下边框；再切 band 恢复状态带 |
| `/prompt-ui preset borderless` | `❯` 输入行 + 下方状态行 |
| `/reload` | `session_start` 重新安装 editor，无重复/泄漏 |
| ASCII 配置 | `pi > unknown ? ---`、prefix `> ` |
| 非法 ASCII 配置 | 一次性 warning，回退安全默认 `φ`/`╰─ ` |
| footer A/B | 未安装扩展与 native 模式下 footer 两行逐字一致（空模型/空 session 状态） |
| replace 模式 | 输出两行实验 footer；启动时明确 warning，未通过 parity |
| hidden 模式 | 仅 band + 输入行，零 footer；启动 warning |
| compact 模式 | 单行 `cwd • context • model`，无原生 footer |
| inline 模式 | 3 行：status / input / `cwd > session`；无空白、无 footer |
| inline 多行/补全 | 滚动行后接 meta；补全在 meta 之后；40 列时 meta 降级不溢出 |
| custom → native | `/reload` 后恢复内置两行 footer（Pi 1.6.0） |

## 5. 未验证 / 风险

- 真实中文 IME 候选框、组合字符、鼠标拖选/补全点击；单元测试覆盖坐标映射，但未做手工 Ghostty 验证。
- 真实模型/上下文/usage 事件：本机无认证模型，G0-Data 只完成代码路径与 fixture 单测。
- TODO/Goal/Subagent/审批 modal 的并行高度与草稿恢复未做真实集成。
- 外部 Git 修改不会主动事件；仅下次刷新/命令可见。
- `footerMode=replace` 的逐字段 parity 未通过，默认关闭。

## 6. 失败策略

- 边界捕获失败、滚动提示超宽、任一行超宽、状态渲染异常：同帧回退 `super.render(fullWidth)`，不裁剪原生行。
- 状态行超宽：仅截断状态文本，不触碰输入与补全。
- 其他扩展占用 editor：拒绝接管并提示，不覆盖。
- 配置硬错误：忽略本次配置；有上一份有效配置则保留，否则使用安全默认并提示。
- Git 失败/非 repo：隐藏 Git 段，不弹窗、不阻塞编辑。
