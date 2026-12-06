# H0-F1：计时器宿主门禁评审交接

- 目标：批准或拒绝 F1 进入实现；核对最终结算、跨等待起点、原生状态和标题不重复。
- 依据：`dotfiles/docs/pi-conversation-execution-ux-implementation-plan-v1.2.md` §3、§4、§8。宿主、工作树与生产包身份见 [H0-00](../baseline/host.md)。
- 范围：`tests/pty/conversation-timer.py`、`tests/pty/conversation-timer-provider.ts`、同目录 `timer-<场景>.json` / `.ansi`。只有本地 faux provider 和测试扩展，未改生产代码、Plan A、自用 agent 配置；确认等待走公开 `ctx.ui.confirm()`，以隔离目录中的文件确认工具是否执行，不把卡片里的命令文本当执行证据。
- 复现：以 [H0-00](../baseline/host.md) 的干净 0.3.1 tarball 离线安装到临时目录：`npm install --prefix "$INSTALL" --offline --no-audit --no-fund --ignore-scripts "$BASELINE_TARBALL" @jackice/pi-ui@0.10.2 @earendil-works/pi-coding-agent@1.8.0 @earendil-works/pi-tui@1.8.0`。在工作区根执行 `python3 -u pi-prompt/tests/pty/conversation-timer.py --pi "$HOME/.local/share/pi-h0/pi-1.8.0/node_modules/.bin/pi" --prompt-entry "$INSTALL/node_modules/@jackice/pi-prompt/index.ts" --timer off --evidence pi-prompt/docs/evidence/conversation-ux/h0`。Pi 1.8.0、tmux 3.8、120×37，退出码 0。源码夹具多轮工具以 20、40、80、200 列复跑皆退出 0。Provider 探针定向 TypeScript 编译退出 0；脚本和最新证据哈希见 [timer-SHA256SUMS](timer-SHA256SUMS)，从 `pi-prompt` 执行 `shasum -a 256 -c docs/evidence/conversation-ux/h0/timer-SHA256SUMS` 验证。

| 场景 | `agent_start` | `agent_settled` | 首次 start 至最终 settled |
|---|---:|---:|---:|
| 多轮工具 | 1 | 1 | 3046 ms |
| 429 重试 | 2 | 1 | 1512 ms |
| 溢出压缩恢复 | 2 | 1 | 1159 ms |
| 排队续跑 | 2 | 1 | 1164 ms |
| 审批通过 | 1 | 1 | 2291 ms |
| 审批取消 | 1 | 1 | 1227 ms |
| Escape 中止 | 1 | 1 | 74 ms |

压缩先运行了一个独立的种子轮次；表格只统计待测轮次。事件时间来自真实宿主进程的 `performance.now()`。F1 须保留同一结算区间内**第一个** `agent_start`，不能像现有采样时钟那样被后续 start 重置。`Working` 不显示整轮时间；`Retrying` 自带的秒数是剩余等待。审批弹窗可暂时替换编辑器显示，结算仍记录完整墙钟时间。Composer 每帧至多一个标题，Pi 原生底栏另有原生标题，本功能不移除。F1-TIME/F1-STALE 的候选计时值、宽度矩阵、无额外 idle tick、打包以及最终回归属于后续验收；本门禁只证明宿主事件和表面可用。

## 独立评审

OMP `TimerGateReview`：**PASS**。复算七组事件时间；核对 16 项哈希、Pi 宿主结算循环、审批事件和 Working/Retrying 的默认文案。结论仅允许 F1 进入生产实现，不覆盖 Pi 1.7.0 实机、中文 IME 或 F1 候选。现有可选 `elapsed` 分段仍须保留原有采样口径。
