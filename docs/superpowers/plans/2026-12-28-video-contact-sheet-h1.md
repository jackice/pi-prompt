# H1 Video Contact Sheet Implementation Plan

> **For OMP 原生执行层:** REQUIRED CONSUMER: OMP 原生执行层。按任务逐项执行，使用checkbox记录。状态：待确认的候选开发计划；不是性能验收或发布许可。

**Goal:** 将顺序全视频抽帧/RGB中间链路替换为有界中点seek和小PNG拼接，保留既有接口及安全限制。

**Architecture:** 继续在attachments/video.ts内实现；复用既有probe、源身份校验、总超时和prepareLocalAttachment。最多3个worker产出按索引排列的小图，全局失败先取消、等待全部settled再清理。只对明确无帧/局部抽取失败降级。

**Tech Stack:** TypeScript、Node child_process、FFmpeg/ffprobe、Vitest、Pi官方图像API。

## Global Constraints

- 依据dotfiles中的v1.2、v1.3及D-P；H2按用户选择暂缓。
- 不修改Pi核心、Composer、Sources、图片入口或公共接口；不增加并发配置/新包。
- 保留一视频准备槽、输入/时长/像素/输出预算、源身份、0700/0600、总超时及有界stderr。
- 不移植Bun/原生依赖；保留固定OMP提交及MIT完整版权许可。
- 候选开发不依赖锁屏环境恢复；真实性能/可见/资源验收未通过则不宣布H1完成或发布。

## 文件结构规划

- `src/attachments/video.ts` — 替换抽帧/拼接算法及worker生命周期，保留prepareVideoContactSheet和VideoOptions。
- `tests/unit/attachments-video.test.ts` — 中点seek、部分帧、顺序、配置几何和失败取消回归。
- `THIRD_PARTY_NOTICES` — 固定OMP来源、完整MIT许可和本地改动说明；创建前检查仓库已有许可载体，存在则复用而非新增第二惯例。
- `docs/evidence/media-integration/h1.md` — 候选定向验证及尚缺最终验收，不保存用户图片/路径。

## 执行归属

强耦合video实现和定向测试由主会话完成，不拆共享文件。正式素材manifest与资源观测设计可在实现之后独立分派，不阻止候选正确性开发。无需hub处理本地单切片。准备收口先review-handoff，再只读reviewer；不自动提交或发布。

## Task 1：冻结行为变化并建立失败测试

**Files:** `tests/unit/attachments-video.test.ts`、只读`video.ts`。

**Acceptance:** 新测试在旧算法上因中点seek/部分帧语义不符而失败，不因工具缺失失败。

- [ ] 读取视频文件全部实现及当前测试全部相关case；使用LSP查prepareVideoContactSheet引用和调用方测试。
- [ ] 检查已有许可载体，确定唯一版权记录位置。
- [ ] 将VFR测试中旧duration/7描述改为中点采样；不声明每格内容唯一。
- [ ] 更新旧“帧不足一概失败”断言：至少一个真实成功帧允许完成，frameCount记录实际成功数；零帧明确失败；不复制缺失帧。
- [ ] 新增受控工具case：检查每帧`-ss`在`-i`前、显式`-map`、索引顺序、最多3个活动worker、无旧RGB输出。
- [ ] 运行 `npx vitest run tests/unit/attachments-video.test.ts`，记录新增行为断言的RED；不运行全套测试或用户慢媒体。

## Task 2：实现有界seek/小图拼接

**Files:** `src/attachments/video.ts`及既有许可载体。

**Interfaces:** 保留prepareVideoContactSheet签名、PreparedAttachment结构、VideoOptions配置；实际成功帧数进入已有video.frameCount。

- [ ] 保留probe与解码前准入，按duration*(i+0.5)/frameCount生成采样点。
- [ ] 每任务输入端seek、显式视频stream、单帧输出，按cellWidth/cellHeight等比缩放补边，保留SAR/旋转处理。
- [ ] 使用最多3个worker与显式有界解码/过滤/输出线程。PNG预创建0600，临时目录0700，输出大小及图像尺寸有界。
- [ ] 区分明确局部无帧/抽取失败与全局失败；取消、超时、源变更、预算超限不得吞掉。全局失败abort兄弟任务，等待allSettled，再清目录。
- [ ] 对有效小图按采样索引拼接为固定columns与配置rows，空格留空；至少一帧成功才继续。
- [ ] 删除旧select/RGB及旧二次全视频路径，保留最终PNG校验、源身份复核和prepareLocalAttachment。
- [ ] 记录固定上游提交、完整MIT许可及差异：配置几何、worker预算、严格失败分类和清理纪律。

## Task 3：验证候选及受影响调用方

**Acceptance:** 新行为和所有命名边界实际运行通过；失败时继续修复，不把未跑项写成PASS。

- [ ] 最后修改后运行 `npx vitest run tests/unit/attachments-video.test.ts`：短MP4、MOV/WebM/WMV、VFR、旋转、极端宽高比、部分/零帧、损坏/音频-only、超时/取消、源替换、预算及清理。
- [ ] 根据Task1的LSP调用方结果运行对应附件Store/提交测试文件，更新因frameCount语义变化受影响的旧断言；不按猜测选择全套。
- [ ] 运行 `npm run typecheck`。
- [ ] 将实际命令、结果、源码身份和未验收项写入`h1.md`，不重复解码用户慢例来确认用户报告。
- [ ] 整理review-handoff，调用只读reviewer；核实反馈后定向修正与复验。

## Task 4：最终性能与安装验收（独立门槛）

不在Task3通过时标记本任务完成。D-P正式样本manifest、旧基线执行方案、OMP等价口径、资源预算和真实可见方法批准后，才执行对应正式基准。最终必须满足v1.2性能阈值、输入延迟、RSS/线程、取消和候选包实机矩阵。锁屏或缺基线时保留NOT_RUN，不发布，不宣称优化百分比。

## 开工前静态核对记录

- 本机LSP不可用：typescript-language-server不在PATH；定向检索显示唯一生产调用位于`src/integration/pi.ts`，接口保持不变。
- 现有测试中oversized-png/invalid-png夹具按旧RGB及image2pipe分支模拟输出，算法替换时必须同步迁移到小PNG抽取/拼接协议，不能把夹具失配当生产失败。
- timeout/abort测试只记录一个PID，改为并发后必须收集所有已启动PID，并断言无后续排队任务启动、全部close后目录才删除。
- 原不足帧错误文本在`src/attachments/store.ts`仍有映射。只有新算法已无可到达该错误码时才清理对应死映射，并运行Store调用方测试；不保留过时“必须凑齐指定帧数”描述。
- 根目录未发现LICENSE/NOTICE/THIRD命名载体；新增THIRD_PARTY_NOTICES前仍核对package打包files，确保版权声明随发布包包含，不仅存在源码目录。

## Stop If

需要改变公共接口/配置、修改Pi核心、绕过终端探测、放宽安全预算，或不能区分局部与全局错误时，先提交具体设计问题；不扩张范围，不以宽泛catch吞错凑成功。
