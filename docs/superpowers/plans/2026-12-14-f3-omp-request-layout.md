# OMP 预测请求布局对齐

> 历史实施计划：角色布局已实施；保留原授权边界与步骤，不用未勾选项表示当前状态。0.5.1 后已取消固定宿主／模型白名单；当前行为以源码和 CHANGELOG 为准，布局实现不等于模型质量通过。

> **For OMP 原生执行层:** REQUIRED CONSUMER: OMP 原生执行层。按任务执行。

**Goal:** 按用户批准，以真实角色的受限文本消息加末尾user预测指令替代一条JSON user输入。
**Architecture:** 保留现有来源验证/快照DTO和12条、128访问、12KiB预算。传输将该DTO映射成SDK消息，不读取原始会话/工具/thinking/文件；末尾追加预测指令。仅产品旁路请求布局改变，不迁移OMP会话运行时。
**Tech Stack:** TypeScript、Pi公开registry、Vitest。

## 约束与文件
- src/prediction/context.ts：简洁的用户语气预测指令，保留单行80列/160UTF16与约束边界；重新校验预算包含指令及序列化消息。
- src/prediction/provider.ts：映射user/assistant历史并追加user指令；无工具、独立ID、SSE、禁续接、256tokens、零重试、drain及usage不变。
- tests/unit/prediction-data.test.ts、prediction-provider.test.ts：真实角色顺序、无私有/工具数据、预算及错误路径。
- tests/pty/prediction-live-smoke.ts/.test.ts：更新实际序列化角色观察与冻结校验，不放宽门禁。
- 旧fixture/reference/结果不覆盖；正式allowlist仍为空；不真实请求/提交发布。

## 执行
- [ ] 核对SDK消息类型和当前构建调用方；不杜撰assistant字段。
- [ ] TDD：真实user/assistant顺序与尾部指令、12条快照外单独指令、序列化预算、非法DTO拒绝；确认旧实现失败。
- [ ] 实现最小映射，历史assistant必需SDK元数据只作协议封装，不计入任何主/副usage；不制造可信usage声明。
- [ ] 更新直接调用方与探针形状断言；不可用any掩盖类型差异。
- [ ] 运行typecheck与prediction数据/provider/controller/integration及探针相关测试。
- [ ] 独立reviewer核查角色/预算/隔离；修复后复验。

主会话拥有共享接口及整合；生产实现与探针适配两片可由task独占文件并行，真实依赖通过接口消息传递。审查不能代替后续真实质量评估。
