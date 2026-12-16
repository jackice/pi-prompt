# 媒体附件图形版实施计划

> For OMP 原生执行层：按任务执行；依据最终 v1.1 计划及用户批准的退出清理例外。发布暂停，未经另行授权不提交、不推送、不发布。

## 目标与授权

2026-12-16 用户批准先解决图形版再发布，并批准此前提出的最小退出 best-effort cleanup：仅正常退出时经公开 terminal.write 发送本扩展拥有的 image ID 的定向 delete；不得发送图片、全局删除、修改宿主或清理其他扩展资源。活动帧仍经 Widget.render。best-effort 不等于终端回执。

## 文件结构与执行归属

- `tests/host/media-widget.ts`、`tests/host/media-widget.py`：G0-V 修复、字节与真实 Ghostty 验收；图形门禁任务独占。
- `docs/evidence/media-widget-*`、`docs/evidence/media-ghostty-visual.md`：门禁证据，同一任务维护；旧失败证据保留。
- `src/attachments/preview.ts`：G0-V 签收后实现受限缩略图、ImageBudget/稳定 view/同步帧缓存/删除生命周期。
- `src/attachments/store.ts`、`src/integration/pi.ts`、`src/config.ts`：主会话集成，不修改 BandEditor 核心。
- `tests/unit/attachments-preview.test.ts`：预算、异步 generation、重复 render、降级和资源所有权。
- `tests/host/media-graphics.py`：生产入口实机、共存、pane 隔离、退出及开关矩阵。
- `docs/media-attachments.md`、`docs/evidence/media-gate-decision.md`：主会话更新产品边界与最终签收。

## 执行任务

- [ ] G0-V：沿用已有失败证据；先修退出定向删除，区分正常退出与 reload。记录仅定向 delete 直写，重新验证 regular/fullscreen × on/all、退出残影、双 pane 和 pi-tool-ui 共存、安全降级。源码/字节/像素均通过才能签收；由独立 reviewer 核验。
- [ ] 图形 H2：通过公开 codec 创建独立小 PNG，不复用模型大图，按32MiB预算；验证1/2/8图、取消/旧epoch、释放及不重复准备。禁用不准备预览。
- [ ] H3：仅 aboveEditor Widget，公开 TUI renderNow 同步帧复用；高度≤10行、窄窗口文本、主题透明。showImages=false、非auto、不安全tmux/不可见/多客户端时零图形字节。
- [ ] 图形 H6：定向测试/typecheck、生产入口 Ghostty、性能小样本、tarball实际安装回滚；独立规格/代码 reviewer。最终修改后重新验证相关检查，未验项不得宣称通过。

## 协作与门禁

先并行执行独立 G0-V 探针修复和生产预览只读契约调查；不得在 G0-V 签收前改生产图形路径。主会话拥有集成文件，任务通过 agent 消息交接接口。评审前提供目标、文件范围、计划、实现和新鲜验证证据。若公开 terminal 无安全退出写入能力或 ID 所有权无法隔离，保持阻断，不扩大授权。
