# 文本附件 H2 Implementation Plan

> **For OMP 原生执行层:** REQUIRED CONSUMER: OMP 原生执行层。细化已批准v1.1计划§6与§13文本版H2，主会话直接执行耦合修改，最终原生reviewer只读收口；无并行或hub依赖。

**Goal:** 将本地有效图片规范化为有界模型输入；G0-V仍阻断，无预览、无发送。

**Architecture:** 沿用有界读取与解码前8192边长/16MP限制，单次调用官方公开resizeImage，使用其默认2000×2000与4.5MiB Base64预算。小图保留原格式；超限图由官方codec规范化，返回后严格检查尺寸、MIME、规范Base64、编码字节和解码前后原尺寸对应；不能满足则failed，不自行重试降采样或实现codec。Store只保留规范化payload，不另存原始副本。

**Tech Stack:** Node、Pi公开resizeImage、Vitest、官方Pi1.9.1离线扩展宿主。

## 文件结构规划

- `src/attachments/input.ts`：一次性模型图片规范化和结果预算校验，不改变公开签名。
- `tests/unit/attachments-input.test.ts`：真实小图保留、大图缩放、编码大小超限、极端比例、损坏/像素炸弹/取消、1/2/8图准备与dispose。
- `tests/host/media-h2-text.ts`：官方宿主调用生产prepare/Store并独立解码输出/摘要，不发送消息。
- `tests/host/media-h2-text.py`：生成微型/超2000图片与隔离宿主，断言1/2/8图和预算输出。
- `docs/media-attachments.md`、`docs/evidence/media-gate-decision.md`：H2实际能力和G2签收；H1证据保持历史。

## 执行任务

- [ ] 先写真实大图/编码大小边界失败测试，运行RED。
- [ ] 最小修改单次公开resizeImage调用与严格输出校验；不增加配置、不改依赖、不ImageBudget、不BandEditor、不H4。
- [ ] 运行图片输入及Store/commands/integration调用方测试与项目typecheck。
- [ ] 官方发行包微型输入实测1/2/8图、保留原格式/缩放后单图payload、dispose；重复H1 PTY保证无图形和自动发送。
- [ ] review-handoff后原生reviewer核对安全预算与证据，处理真实反馈再验证；更新G2。

## 验收

输出边长≤2000，Base64字节<4718592（官方4.5MiB语义）；PNG/JPEG/WebP真实魔数与MIME一致、尺寸合法；输入字节/像素硬上限仍先于解码；取消不能返回ready且Store不提前释放实际worker槽。1/2/8图顺序正确可释放；无预览/Kitty；图像尚未进入模型。所有运行只覆盖此代码与调用方、秒级样本，不跑全套性能或测试。任何宿主不满足预算须failed，不伪造fallback。
