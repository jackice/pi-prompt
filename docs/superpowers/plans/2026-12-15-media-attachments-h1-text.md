# 文本附件 H1 Implementation Plan

> **For OMP 原生执行层:** REQUIRED CONSUMER: OMP 原生执行层。按步骤执行；本计划细化已批准的媒体 v1.1 H1，不扩大到 H2/H4/H5。

**Goal:** 通过真实文件导入管理至多8个会话内附件，提供纯文本列表与命令，无图形、无模型发送。

**Architecture:** AttachmentStore 拥有 UUID、稳定 ordinal、generation、AbortController 和有界准备队列；本地输入只做普通文件/字节/格式/尺寸校验与一次读取，保存原始图片引用，不生成 PNG 预览或模型规范化副本。命令和文本 Widget 通过现有 Runtime/RenderScheduler 集成。H2 后续负责模型规范化与解码预算，H4 才消费提交快照。

**Tech Stack:** Node fs/promises、crypto，Pi 公开 Extension/UI API、Vitest、官方 Pi PTY。

## Global Constraints

- G0-S已签收；G0-V BLOCKED。禁止 ImageBudget、Kitty、直写图形，禁止修改 BandEditor。
- 不自动提交附件，不注册 send/discard-unconfirmed 的假实现；未实现的提交命令明确报不支持。
- 路径仅内存使用，日志/Widget/会话不包含绝对路径与payload；文件名清洗控制字符。
- remove/clear/dispose 取消任务，过期结果不能回写；树切换和 reload/退出清理；attachments.enabled=false 不创建Store/Widget。
- 不执行提交/发布；现有H0证据保持。

## 文件结构规划与契约

- `src/attachments/store.ts` — 类型、Store与队列；公开 AttachmentStore(config, prepare)、list/add/remove/clear/retry/snapshotReady/subscribe/dispose；UUID资源标识，ordinal仅显示。
- `src/attachments/input.ts` — 本地文件准备；prepareLocalAttachment(path,signal,maxBytes)，支持PNG/JPEG/WebP基本结构与宽高校验；不预览、不codec转码、不声称模型规范化。
- `src/attachments/commands.ts` — /prompt-attach 路径解析、管理命令、纯文本Widget；保存 Store，dispose/clear；不进入H4。
- `src/config.ts` — attachments.enabled/maxCount/maxImageBytes 安全默认与校验；H1不创建视频配置。
- `src/integration/pi.ts` — runtime创建、命令注册、session_tree/stop/preset重载时清理；不更改input提交。
- `tests/unit/attachments-{store,input,commands,integration,config}.test.ts` — 定向消费者行为与边界。
- `tests/host/media-h1-text.{ts,py}` — 官方宿主PTy命令、列表、生命周期、无图形验证。
- `docs/media-attachments.md` — H1现有命令、仅管理未发送、H2/H4未启用说明。

## Task 1: Store 与本地输入

OMP task 独占 store.ts/input.ts 及其单元测试；主会话给定精确接口并负责集成。
- [ ] 先增加失败测试：稳定编号、maxCount、并发2、remove/clear/dispose取消、retry/generation、过期完成、订阅、单in-flight reserved冻结、真实文件错误与文件名清洗。
- [ ] 运行对应 Vitest 验证RED。
- [ ] 最小实现，保留payload引用不随list复制；取消后等待任务结束前不超并发。
- [ ] 最终只跑本slice两个测试，主会话join后静态检查。

## Task 2: 配置、命令与运行时

主会话负责 config/pi/commands 与对应测试；与Task1共享明确接口，不共享文件编辑。
- [ ] 配置和命令失败测试，验证布尔/整数/范围、引号含空格中文路径、非文件、最多8个、只重试failed、unknown说明、无payload/绝对路径输出。
- [ ] 接线命令到当前session Store，Widget输出纯文本状态；现有scheduler统一刷新。
- [ ] 禁用不安装Widget；树变化清空，停止dispose并卸载Widget；迟到旧ctx命令不可变更新session。
- [ ] `npm exec vitest run tests/unit/attachments-*.test.ts tests/unit/config.test.ts` 定向验证。

## Task 3: 宿主验收与复审

Task1/2合并后主会话运行，无hub必需依赖；协议变更通过agent消息沟通。
- [ ] `npm run typecheck`，运行现有integration测试及新附件测试。
- [ ] 官方Pi独立PTY实际添加有效图片、失败项、重试、remove/clear、树/新会话与禁用路径，验证原生文本仍原样提交、无Kitty。
- [ ] 使用review-handoff准备证据，原生reviewer只读收口；核实反馈后修改并重跑相关检查。
- [ ] 更新用户文档与H1证据；G1仅按已跑检查签收，不宣称H2或H4完成。

**Stop If:** 需要codec/FFmpeg/模型提交或生产图形时不扩范围；保留明确阶段能力说明。G1要求Store、命令与资源取消可用、原编辑器无行为变更。不以成功占位结果代替真实文件准备。
