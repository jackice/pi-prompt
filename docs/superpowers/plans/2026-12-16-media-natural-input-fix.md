# 自然媒体输入与真实终端识别修复

依据：媒体 v1.1 设计，以及用户批准按实际粘贴/拖入工作流修复；不修改宿主、不使用私有接口、不扫描普通消息路径。

## 文件边界
- `src/attachments/terminal.ts`、对应测试：子任务修复实际 tmux client 被改写 termname 的可信识别；未知来源仍降级。
- `src/attachments/paste.ts`、对应测试：子任务实现有界 bracketed paste 来源解析与无损回退。
- `src/composer/native-editor.ts`、`src/integration/pi.ts`、附件命令及对应测试：主会话接入媒体导入，不覆盖提交/剪贴板回调。
- `docs/media-attachments.md`：明确实际支持入口和降级边界。

## 验收与执行
- [ ] 调查真实终端：tmux server TERM_PROGRAM=ghostty，但client_termname=xterm-256color；不能仅更改配置或仅信任继承变量。
- [ ] 失败测试覆盖 shell转义中文空格路径、分块paste、混合文字回退、上限与会话隔离。
- [ ] 将完整明确的本地媒体paste加入Store，保留已有草稿，不将媒体路径作为用户消息提交；普通文字仍原样由宿主处理。
- [ ] 终端子任务与paste子任务文件独占；主会话在接口明确后接线，不改BandEditor核心render。
- [ ] 最后统一运行typecheck、附件/编辑器/调用方定向测试、真实Pi+Ghostty bracketed paste图片/视频准备、发送与清理。
- [ ] 独立reviewer审查安全来源、输入无损和会话竞态；未实测的原生Ctrl+V图片bytes不得宣称支持。

当前不创建提交或自动发布。不得为自然粘贴而默默启用视频；视频关闭时保留原输入并提示。
