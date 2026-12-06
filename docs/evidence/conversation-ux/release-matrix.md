# Conversation & Execution UX v1.2 验收矩阵

依据：`dotfiles/docs/pi-conversation-execution-ux-implementation-plan-v1.2.md`。H0 与候选定向验收不等于全栈发布验收；未发布。F3 真实冒烟的有限授权已用完。

| 门禁 | 状态 | 环境与证据 |
|---|---|---|
| H0-00 | PASS | macOS arm64、Node 25.9.0、Pi 1.8.0；[宿主与包身份](baseline/host.md) |
| H0-F1 探针 | PASS | Pi 1.8.0 / tmux 3.8、本地 faux provider，七场景；[命令、退出码、事件和 ANSI 哈希](h0/timer-review.md) |
| H0-F1 独立评审 | PASS | [审查结论](h0/timer-review.md#独立评审)；独立复算宿主七组单调时钟序列 |
| F1 候选定向验证和独立评审 | PASS | [类型、99 例单测、Pi 1.7.0/1.8.0、打包、宽度、静置、规格与质量独立双审](review/timer-candidate.md) |
| F1 计时位置修订（0.4.2） | PASS | 运行中计时器替换品牌图标，结算后恢复品牌，不再保留冻结计时；148 例单测与 Pi 1.8.0 真实 PTY tools/retry 通过（计时行不含标题和品牌，结算帧无计时且品牌恢复）；生产已解析 0.4.2。 |
| F2 宿主探针和独立评审（修订后的 §5.2） | PASS | [统计实机证据](../../../../pi-message-metrics/docs/evidence/conversation-ux/h0/README.md)：正常草稿、分支、UI 与模型上下文通过；用户批准真实追加失败后缺失不补写，下一轮只写其自身 ID |
| F2 候选定向验证和独立评审 | PASS | [候选审查证据](../../../../pi-message-metrics/docs/evidence/conversation-ux/candidate-review.md)：11 例单测、打包、双顺序/窄屏/分支、压缩和 EISDIR、1000 条恢复、规格和质量双审 |
| H0-F3A | PASS（本机） | [预测实机证据](h0/prediction-report.md)：Pi 1.8.0 Registry，本地旁路与主模型转录、工具、模型、推理级别和 leaf 隔离 |
| H0-F3B / F3 候选 | BLOCKED | [离线 Ghost 实机补证](h0/prediction-report.md#离线-ghost-text-实机补证)：输入安全、缩窄、弹窗和粘贴已在真实 PTY 验证；生产上下文边界与生命周期未验 |
| H0-F3C | PASS（仅 Luna 冒烟） | [Luna 实测](h0/prediction-report.md#luna-独立授权冒烟)：`gpt-6-luna` 取消、恢复和主对话继续均通过；旧 `gpt-6-sol` 仍为部分通过 |
| H3-F3-QUALITY | FAIL | [Luna 评分](h0/prediction-quality-luna-score.json)：16/22 合理后续、3/8 正确跳过；2 条被安全检查拒绝，1 条连接重置 |
| F3-IME | NOT-RUN | 自动 PTY 不能替代 Ghostty + tmux 手动中文输入法证据 |
| A1 / H0-F4 | PASS（按用户决策采用已发布 A1） | 已发布 `pi-tool-ui@1.2.8` / `pi-ui@0.10.2` 哈希与 Plan A 清单一致；Plan A 历史评审状态不改写。双宿主证实角标缓存路径零正文、零视口提交。 |
| F4 最终候选 | PARTIAL | `pi-tool-ui@1.2.9` / `pi-ui@0.10.3`：双宿主 1/20 卡预算、A1 包回退、取消/重载/历史、`/tree`、审批、流式/resize/fallback/折叠、200 例几何逐卡等价、Ask/Task/LSP/DAP 联合矩阵及 Ghostty+tmux 角标通过。A07：Ghostty 直连出图，关闭 `showImages` 无图；tmux 无图与 A1 已接受的上游豁免一致。[最终证据](../../../../pi-tool-ui/docs/evidence/f4-final/)；待最终独立签署。 |
| F4 最终独立签署 | FAIL（尚未独立签署） | 1.2.10 已修复签署所列三项：页脚单行重绘、无角标不注册定时器、切断 `lastComponent` 旧组件引用。1000 次真实顺序 Bash 后定时器为 0，动画净持有差 127 KB，且 120→1000 次持平；60 秒静置 PASS。[千次证据](../../../../pi-tool-ui/docs/evidence/f4-sequential-heap-1.2.10.json)。仍须独立 Reviewer 签署，不由实现者自我批准。 |
| F1＋F2 本地候选同装与配置回滚 | PASS | Pi 1.8.0、120×42。两包同装时整轮冻结 3s，3 条按助手 ID 归属的统计，3 次本地请求；禁用并重载后两处表面消失，保留既有会话和合成草稿，无新增请求。以两包已安装的 npm 前缀运行 `python3 -B tests/pty/conversation-ux-rollback.py --install "$INSTALL" --output docs/evidence/conversation-ux/pty/f1-f2-rollback.json`；[原始帧](pty/f1-f2-rollback.json) SHA-256 `3be55856ac399c5eea98a668060a8eb8537589857ffe1a830868d7584e2ddef4` |
| H3 全生态联合、性能、打包与回滚 | NOT-RUN（四功能组合） | F4 已单独验证布局、生态加载、重绘与打包回退；F3 质量未放行，不宣称四功能累计门禁通过。 |
| H4 审查与 H5 发布 | PARTIAL（F1/F2/F4 已发布） | 用户明确授权后发布 `pi-prompt@0.4.2`、`pi-message-metrics@0.1.2`、`pi-tool-ui@1.2.10`，仓库分别推送 `92a380e` / `e44f979` / `89f5c7a`；生产 `~/.pi/agent` 已解析为 0.4.2 / 0.1.2 / 1.2.10 / pi-ui 0.10.3，`pi list` 可见。四功能联合门禁仍未运行；F3 未发布。 |
