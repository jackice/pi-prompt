# 文本附件 H5 Implementation Plan

> **For OMP 原生执行层:** REQUIRED CONSUMER: OMP 原生执行层。实施已批准媒体v1.1计划§9/§13，仅文本版H5，不发布、不豁免G0-V。

**Goal:** 用户主动开启后本地视频生成一张默认960×360 PNG Contact Sheet，复用现有提交并告知均匀采样遗漏边界。

**Architecture:** Node spawn参数数组调用ffprobe/ffmpeg；权限受限临时目录/有界输出/总超时/AbortSignal终止并等待退出，finally清理。Store按源扩展候选分类，最多2图像任务并发/1视频任务；结果metadata只内存安全摘要。未开启不启动ffmpeg。视频PNG仍通过H2准备规范化，H4只提交一个image，不隐式插入模型文字。

## 文件结构与契约

- `src/attachments/video.ts`：export interface VideoOptions {enabled:boolean;ffmpegPath:string;ffprobePath:string;frameCount:number;columns:number;cellWidth:number;cellHeight:number;maxDurationSeconds:number;maxFileBytes:number;timeoutMs:number}；export prepareVideoContactSheet(path,signal,options):Promise<PreparedAttachment>，结果kind:'video-contact-sheet'及video?:{durationSeconds:number;frameCount:number}，不把源路径注入模型。export isVideoPath(path):boolean只候选分流，ffprobe实际校验。
- `store.ts`：kind扩为image/video-contact-sheet，PreparedAttachment可选kind/video；add按isVideoPath候选分流排队，记录metadata；泵保持image2/video1，取消settle前不释放槽；错误白名单。
- `config.ts`：attachments.video默认false，6帧3列320×180、时长1800、大小1GiB、timeout60000，安全有限整数范围（帧1–12/列1–12/单格64–640/总体<=16MP、超时100–120000、duration1–1800/maxBytes1–1GiB），可执行路径非空无控制字符。
- `integration/pi.ts`：按视频候选调用新prepare，原图仍走prepareLocalAttachment；不触发启动探测。
- `commands.ts`：视频metadata文本、status启用信息/明确视频缺失失败，不改提交接口。
- `tests/unit/attachments-video.test.ts`：短MP4/MOV/WebM、损坏/无video/零时长/旋转/VFR/极端比例、缺ffmpeg、超时/取消/清理与注入路径。
- `tests/unit/attachments-store.test.ts`：video1/image2与取消后实际settle；config/commands调用方回归。
- `tests/host/media-h5-text.{ts,py}`：实际生产index.ts添加生成短视频并提交，provider/session一个PNG，图片缺ffmpeg不受影响；安全摘要归档。

## 执行归属与验收

- [ ] task A独占video.ts与视频unit测试，TDD和真实FFmpeg秒级小fixture；函数输出H2 prepare后的图片，不导入pi-ui/image，不重写codec。
- [ ] 主会话独占Store/config/pi/commands及对应tests，先失败用例；与A共享VideoOptions和PreparedAttachment元数据接口。
- [ ] task B独占H5 host驱动/证据，接线ready后运行生产路径，不替身提交。
- [ ] join后typecheck、视频与直接调用方tests、官方Pi H5/H4回归；read-only reviewer收口，核实反馈后再跑，记录G5。

无需hub隔离，原生消息传接口ready。所有FFmpeg用数组不shell，输出/日志无用户路径或payload；模型仅一张PNG，无音轨/完整视频承诺。remove/clear/dispose需杀进程并等待真实exit、临时目录清理；缺少FFmpeg仅视频失败。默认6帧960×360、短视频实际帧不足按真实降级/失败不造不同帧。配置几何若H2规范化不满足PNG输出则失败，禁止悄悄JPEG拼图。G0-V保持BLOCKED，H6另阶段。
