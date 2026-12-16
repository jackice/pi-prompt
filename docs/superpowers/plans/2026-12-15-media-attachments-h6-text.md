# 文本媒体 H6 Implementation Plan

> **For OMP 原生执行层:** REQUIRED CONSUMER: OMP 原生执行层。按已批准媒体v1.1§12–15执行最终文本版验收，不自动提交/发布，不豁免G0-V。

**Goal:** 对当前候选完成实际tarball安装/回滚、性能A/B、真实Ghostty文本与联合扩展回归、独立规格/code双评审，按证据决定G6。

**Architecture:** 测试只在隔离HOME/agent/prefix/session/tmux/Ghostty窗口运行，包候选冻结源码摘要与tarball integrity。官方Pi1.9.1配本地fixture provider，不使用真实凭据。文本版改验8图管理、无图形协议、图片/视频单PNG提交，不对图形失败重复实验。

## 文件结构与归属

- task A：`tests/host/media-h6-package.{ts,py}`、`docs/evidence/media-h6-package.json`，实际npm pack安装、pi install加载候选、回滚npm公开0.5.3、恢复同会话/配置，验证无附件widget/子进程/临时媒体残留、原消息不损坏。不更改源码/锁文件。
- task B：`tests/host/media-h6-performance.{ts,py}`、`docs/evidence/media-h6-performance.json`、`media-h6-visual.md/json/png`，禁用/启用启动A/B及1/2/4/8图RSS/ready/render p95/dispose；真实Ghostty独立窗口regular/fullscreen与pi-tool-ui联合，文本附件/状态带/原生草稿/提交清理。只秒级fixture/微基准，不跑全量benchmark。
- 主会话：README导航与兼容字段、CHANGELOG未发布说明、`docs/evidence/media-h6-release.md`、现有门禁文件与本计划签收。最终typecheck和全部仓库定义测试（先读取vitest配置确认边界），spec与code两位原生reviewer只读复审。

## 验收任务

- [ ] 冻结基线，独立task并行package/rollback与性能/真实视觉；文件边界如上，以agent消息沟通候选freeze。
- [ ] 用实际tarball跑生产提交/视频路径，回滚验证已安装包确实不含新附件功能。不得以目录-e代替pi install签收，不安装到用户agent。
- [ ] A/B先固定相对门槛：启动enabled p95不超过disabled的1.5倍+50ms；小图render p95≤disabled/空列表p95×5+0.5ms；准备规模只做1/2/4/8图真实小图样本，不声称大媒体峰值上限实测。采集RSS不将GC后下降当必需确定值，但检查Store payload释放与不重复decode。
- [ ] Ghostty文本界面实际截图，两个模式可读/无图形/删除reload清理，与pi-tool-ui同屏不破坏原生输入；没有可达能力项明确未验。
- [ ] 主会话最终 `npm run typecheck`、`npm test`（计划明确要求原有全套）；如manifest配置使长case，先分定向caller检查。仓库全套只join一次，不在子任务中重复。
- [ ] review-handoff交接包→独立spec Reviewer/code Reviewer同批并行；具体P0/P1核实修复再定向复验，不能隐藏失败。
- [ ] 按真实结果更新发布矩阵/兼容限制与G6。版本号不改，不推送npm/GitHub；发布是另一个用户操作。

## 安全边界

不修改用户tab/pane/config，不读auth，不复制原媒体/绝对路径/Base64到证据；图形G0-V仍BLOCKED。发布包必须不含tests/evidence/H0图形probe，但包含全部生产媒体源码及用户说明；对真实Pi与pi-ui版本树留证，不固定peer。失败与缺项不可转为PASS。
